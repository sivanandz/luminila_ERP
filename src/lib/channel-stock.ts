/**
 * Unified channel stock.
 *
 * POS, WhatsApp concierge orders and the web storefront all sell the same
 * variants, but each surface had its own stock logic. The web route decremented
 * the product's first variant and silently swallowed ledger failures, WhatsApp
 * orders never moved stock at all, and none of them checked availability before
 * accepting an order — so the last unit could be sold twice across channels.
 *
 * This service is the single implementation used by the channel order paths:
 *   1. resolve the real variant (explicit, the product's only variant, or the
 *      product-level fallback for legacy rows with no variants),
 *   2. check availability up front so callers can reject before writing,
 *   3. apply an atomic decrement (`stock_level-`) and a stock_movements ledger
 *      row per line, compensating earlier lines if a later one fails,
 *   4. restore stock and reverse the ledger entries for cancellations.
 *
 * PocketBase enforces the number field's minimum at the database level, so the
 * decrement itself is the authoritative last-unit guard; the pre-checked
 * availability is best-effort UX on top of it.
 */

import type PocketBase from 'pocketbase';

export type ChannelStockChannel = 'pos' | 'whatsapp' | 'storefront';

export interface ChannelStockLine {
    productId: string;
    /** Explicit variant; omit for single-variant or legacy product-level rows. */
    variantId?: string;
    quantity: number;
    name?: string;
}

export interface ChannelStockAccount {
    accountEmail: string;
}

export interface ChannelStockOptions extends ChannelStockAccount {
    channel: ChannelStockChannel;
    referenceId: string;
    notes?: string;
    /**
     * What to do when the atomic decrement crosses zero.
     * - "reject" (default): throw InsufficientStockError and roll the order back.
     * - "clamp": settle what is available, keep the ledger truthful and report
     *   the shortfall. Used by the paid webhook: a captured payment must fulfil.
     */
    oversell?: 'reject' | 'clamp';
}

export interface StockTarget {
    kind: 'variant' | 'product';
    id: string;
    productId: string;
    name: string;
    quantity: number;
    stockLevel: number;
}

export interface StockShortage {
    productId: string;
    variantId?: string;
    name: string;
    requested: number;
    available: number;
}

export type StockAvailability =
    | { ok: true; targets: StockTarget[] }
    | { ok: false; targets: StockTarget[]; shortages: StockShortage[] };

export interface StockRestoreResult {
    restored: number;
    alreadyRestored: boolean;
}

interface VariantRecord {
    id: string;
    product: string;
    stock_level?: number;
    account_email?: string;
}

interface ProductRecord {
    id: string;
    name?: string;
    stock_level?: number;
    account_email?: string;
}

interface MovementRecord {
    id: string;
    variant: string;
    quantity: number;
    movement_type: string;
    source?: string;
    notes?: string;
    account_email?: string;
}

interface StockCollection {
    getOne<T = Record<string, unknown>>(id: string): Promise<T>;
    update<T = Record<string, unknown>>(id: string, body: Record<string, unknown>): Promise<T>;
    create<T = Record<string, unknown>>(body: Record<string, unknown>): Promise<T>;
    getFullList<T = Record<string, unknown>>(options?: Record<string, unknown>): Promise<T[]>;
    delete(id: string): Promise<void>;
}

/** Minimal structural subset of the PocketBase client this service needs. */
export interface StockDb {
    collection(name: string): StockCollection;
}

export const PB_ID_PATTERN = /^[a-z0-9]{15}$/;

export class InsufficientStockError extends Error {
    readonly code = 'INSUFFICIENT_STOCK';
    constructor(
        readonly productId: string,
        readonly requested: number,
        readonly available: number,
        name?: string
    ) {
        super(`${name || productId} has only ${available} in stock (requested ${requested})`);
        this.name = 'InsufficientStockError';
    }
}

export class VariantRequiredError extends Error {
    readonly code = 'VARIANT_REQUIRED';
    constructor(readonly productId: string, name: string, readonly variantCount: number) {
        super(`${name} has ${variantCount} variants; select one before selling it`);
        this.name = 'VariantRequiredError';
    }
}

export class VariantMismatchError extends Error {
    readonly code = 'VARIANT_MISMATCH';
    constructor(readonly productId: string, readonly variantId: string) {
        super(`Variant ${variantId} does not belong to product ${productId}`);
        this.name = 'VariantMismatchError';
    }
}

export class StockTenantMismatchError extends Error {
    readonly code = 'STOCK_TENANT_MISMATCH';
    constructor(readonly productId: string) {
        super(`Product ${productId} belongs to a different tenant`);
        this.name = 'StockTenantMismatchError';
    }
}

function assertId(id: string, label: string): void {
    if (!PB_ID_PATTERN.test(id)) {
        throw new Error(`Invalid ${label} id: ${id}`);
    }
}

function normalizeQuantity(quantity: number): number {
    const value = Math.floor(Number(quantity));
    if (!Number.isFinite(value) || value < 1) {
        throw new Error(`Invalid stock quantity: ${quantity}`);
    }
    return value;
}

function escapeFilter(value: string): string {
    return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/** PocketBase rejects a decrement that would cross the field's min (0). */
export function isMinStockConstraint(error: unknown): boolean {
    const text = error instanceof Error ? error.message : String(error);
    if (text.includes('validation_min_number_constraint')) return true;
    const data = (error as { data?: { data?: { stock_level?: { code?: string } } } })?.data;
    return data?.data?.stock_level?.code === 'validation_min_number_constraint';
}

/**
 * Resolve each line to what will actually be decremented. Ambiguous products
 * (more than one variant, none chosen) are refused instead of guessing.
 */
export async function resolveStockTargets(
    db: StockDb,
    lines: ChannelStockLine[],
    account: ChannelStockAccount
): Promise<StockTarget[]> {
    const targets: StockTarget[] = [];

    for (const line of lines) {
        const quantity = normalizeQuantity(line.quantity);
        assertId(line.productId, 'product');

        const product = await db
            .collection('products')
            .getOne<ProductRecord>(line.productId)
            .catch(() => null);
        if (!product) throw new Error(`Product not found: ${line.productId}`);
        // An empty account email is the local desktop path (no tenant selected);
        // server-side callers always pass the resolved tenant.
        if (account.accountEmail && product.account_email && product.account_email !== account.accountEmail) {
            throw new StockTenantMismatchError(line.productId);
        }
        const name = line.name || product.name || line.productId;

        // Virtual Combo / Bridal Set Bundle support: explode into component variant targets
        const bundleProd = product as ProductRecord & {
            is_bundle?: boolean;
            bundle_items?: Array<{ variant_id?: string; product_id?: string; name?: string; quantity?: number }>;
        };
        if (bundleProd.is_bundle) {
            const invalidBundle = () => new Error(`Invalid bundle configuration for product ${product.id}`);
            if (!Array.isArray(bundleProd.bundle_items) || bundleProd.bundle_items.length === 0) {
                throw invalidBundle();
            }
            for (const comp of bundleProd.bundle_items) {
                if (!comp || typeof comp.quantity !== 'number' || !Number.isSafeInteger(comp.quantity) || comp.quantity < 1) {
                    throw invalidBundle();
                }
                const componentQuantity = quantity * comp.quantity;
                if (!Number.isSafeInteger(componentQuantity)) throw invalidBundle();

                let targetVariantId = comp.variant_id;
                if (comp.product_id) assertId(comp.product_id, 'component product');
                if (!targetVariantId && comp.product_id) {
                    const variants = await db.collection('product_variants').getFullList<VariantRecord>({
                        filter: `product="${escapeFilter(comp.product_id)}"`,
                        fields: 'id',
                    });
                    targetVariantId = variants[0]?.id;
                }
                if (!targetVariantId) throw invalidBundle();
                assertId(targetVariantId, 'component variant');
                const compVariant = await db.collection('product_variants')
                    .getOne<VariantRecord>(targetVariantId).catch(() => null);
                if (!compVariant?.product || (comp.product_id && compVariant.product !== comp.product_id)) {
                    throw new VariantMismatchError(comp.product_id || product.id, targetVariantId);
                }
                const componentProduct = await db.collection('products')
                    .getOne<ProductRecord>(compVariant.product).catch(() => null);
                if (!componentProduct) throw invalidBundle();
                if (account.accountEmail && (
                    componentProduct.account_email !== account.accountEmail ||
                    compVariant.account_email !== account.accountEmail
                )) {
                    throw new StockTenantMismatchError(componentProduct.id);
                }

                targets.push({
                    kind: 'variant',
                    id: compVariant.id,
                    productId: componentProduct.id,
                    name: comp.name || name,
                    quantity: componentQuantity,
                    stockLevel: Number(compVariant.stock_level ?? 0),
                });
            }
            continue;
        }

        if (line.variantId) {
            assertId(line.variantId, 'variant');
            const variant = await db
                .collection('product_variants')
                .getOne<VariantRecord>(line.variantId)
                .catch(() => null);
            if (!variant || variant.product !== line.productId) {
                throw new VariantMismatchError(line.productId, line.variantId);
            }
            targets.push({
                kind: 'variant',
                id: variant.id,
                productId: product.id,
                name,
                quantity,
                stockLevel: Number(variant.stock_level ?? 0),
            });
            continue;
        }

        const variants = await db.collection('product_variants').getFullList<VariantRecord>({
            filter: `product="${escapeFilter(line.productId)}"`,
            fields: 'id,product,stock_level',
        });

        if (variants.length > 1) {
            throw new VariantRequiredError(line.productId, name, variants.length);
        }
        if (variants.length === 1) {
            targets.push({
                kind: 'variant',
                id: variants[0].id,
                productId: product.id,
                name,
                quantity,
                stockLevel: Number(variants[0].stock_level ?? 0),
            });
            continue;
        }

        // Legacy product with no variant rows: track stock on the product itself.
        targets.push({
            kind: 'product',
            id: product.id,
            productId: product.id,
            name,
            quantity,
            stockLevel: Number(product.stock_level ?? 0),
        });
    }

    // SF-6: two lines for the same target must be checked and applied as one
    // quantity; checked separately each passed against the full stock.
    const merged = new Map<string, StockTarget>();
    for (const target of targets) {
        const key = `${target.kind}:${target.id}`;
        const existing = merged.get(key);
        if (existing) existing.quantity += target.quantity;
        else merged.set(key, { ...target });
    }
    const resolved = [...merged.values()];
    if (resolved.some((target) => !Number.isSafeInteger(target.quantity))) {
        throw new Error('Stock quantity exceeds the supported range');
    }
    return resolved;
}

/** Best-effort availability check callers run before writing any order rows. */
export async function assertStockAvailable(
    db: StockDb,
    lines: ChannelStockLine[],
    account: ChannelStockAccount
): Promise<StockAvailability> {
    const targets = await resolveStockTargets(db, lines, account);
    const shortages: StockShortage[] = targets
        .filter((target) => target.stockLevel < target.quantity)
        .map((target) => ({
            productId: target.productId,
            variantId: target.kind === 'variant' ? target.id : undefined,
            name: target.name,
            requested: target.quantity,
            available: target.stockLevel,
        }));
    if (shortages.length > 0) return { ok: false, targets, shortages };
    return { ok: true, targets };
}

/**
 * Decrement stock and write the ledger for a channel order. Compensates every
 * already-applied line if a later line or ledger write fails.
 */
export async function applyChannelStock(
    db: StockDb,
    lines: ChannelStockLine[],
    options: ChannelStockOptions
): Promise<{ targets: StockTarget[]; movementIds: string[]; shortages: StockShortage[] }> {
    const targets = await resolveStockTargets(db, lines, options);
    const applied: { target: StockTarget; quantity: number }[] = [];
    const movementIds: string[] = [];
    const shortages: StockShortage[] = [];
    const oversell = options.oversell ?? 'reject';
    // Legacy rows with no variant row are tracked on `products`, but
    // stock_movements.variant is a required relation to product_variants, so no
    // ledger row can represent them. Say so instead of pretending the decrement
    // is reversible (SYN-10).
    const unledgered: string[] = [];

    /**
     * Undo every line applied so far. Failures are collected instead of
     * swallowed: a half-compensated order must reach the caller, not vanish in
     * a bare `catch` (SYN-8).
     */
    const rollback = async (): Promise<string[]> => {
        const failures: string[] = [];
        const fail = (context: string, error: unknown) => {
            const message = error instanceof Error ? error.message : String(error);
            failures.push(`${context}: ${message}`);
        };

        for (const movementId of movementIds) {
            if (!movementId) continue;
            try {
                await db.collection('stock_movements').delete(movementId);
            } catch (error) {
                fail(`delete movement ${movementId}`, error);
            }
        }
        for (const entry of [...applied].reverse()) {
            const collection = entry.target.kind === 'variant' ? 'product_variants' : 'products';
            try {
                await db
                    .collection(collection)
                    .update(entry.target.id, { 'stock_level+': entry.quantity });
            } catch (error) {
                fail(`restock ${collection}/${entry.target.id} by ${entry.quantity}`, error);
                // Record what still has to be corrected by hand. Only variants
                // can carry a movement row.
                if (entry.target.kind === 'variant') {
                    try {
                        await db.collection('stock_movements').create({
                            variant: entry.target.id,
                            movement_type: 'adjustment',
                            quantity: entry.quantity,
                            reference_id: options.referenceId,
                            source: options.channel,
                            account_email: options.accountEmail || '',
                            notes: `[compensation-failed] ${options.channel} order ${options.referenceId}: ${entry.quantity} unit(s) could not be restored automatically — reconcile manually.`,
                        });
                    } catch (reconcileError) {
                        fail(`reconciliation movement for ${entry.target.id}`, reconcileError);
                    }
                }
            }
        }
        return failures;
    };

    try {
        for (const target of targets) {
            const collection = target.kind === 'variant' ? 'product_variants' : 'products';
            let quantity = target.quantity;

            try {
                await db.collection(collection).update(target.id, { 'stock_level-': quantity });
            } catch (error) {
                if (!isMinStockConstraint(error)) throw error;
                if (oversell !== 'clamp' || target.kind !== 'variant') {
                    // Re-read so the rejection reports what is actually on hand,
                    // not the pre-check snapshot another terminal may have spent.
                    const latest = await db
                        .collection(collection)
                        .getOne<{ stock_level?: number }>(target.id)
                        .catch(() => null);
                    const available = Math.max(0, Math.floor(Number(latest?.stock_level ?? target.stockLevel)));
                    throw new InsufficientStockError(
                        target.productId,
                        target.quantity,
                        available,
                        target.name
                    );
                }
                // Settle at the stock that actually exists and keep the ledger
                // truthful, exactly like the POS oversell reconciliation.
                // The write stays an atomic `stock_level-`: an absolute
                // `stock_level: 0` after a re-read erases whatever another
                // terminal sold or restocked in between (SYN-11).
                let settled = 0;
                for (let attempt = 0; attempt < 3; attempt += 1) {
                    const latest = await db
                        .collection(collection)
                        .getOne<{ stock_level?: number }>(target.id)
                        .catch(() => null);
                    const available = Math.max(0, Math.floor(Number(latest?.stock_level ?? 0)));
                    if (available === 0) break;
                    try {
                        await db.collection(collection).update(target.id, { 'stock_level-': available });
                        settled = available;
                        break;
                    } catch (retryError) {
                        // The stock moved again between the read and the write;
                        // re-read and settle at the new value.
                        if (!isMinStockConstraint(retryError)) throw retryError;
                    }
                }
                shortages.push({
                    productId: target.productId,
                    variantId: target.id,
                    name: target.name,
                    requested: target.quantity,
                    available: settled,
                });
                if (settled === 0) continue;
                quantity = settled;
            }

            applied.push({ target, quantity });

            if (target.kind === 'variant') {
                try {
                    const movement = await db.collection('stock_movements').create({
                        variant: target.id,
                        movement_type: 'sale',
                        quantity: -quantity,
                        reference_id: options.referenceId,
                        source: options.channel,
                        // Tenant stamp (CO-07): tenant rules on stock_movements
                        // filter by account_email, so an unstamped channel row is
                        // invisible in the ERP's stock history.
                        account_email: options.accountEmail || '',
                        notes:
                            quantity < target.quantity
                                ? `${options.notes || `${options.channel} order ${options.referenceId}`} [OVERSELL: requested ${target.quantity}, only ${quantity} in stock]`
                                : options.notes || `${options.channel} order ${options.referenceId}`,
                    });
                    movementIds.push(String((movement as { id?: string }).id || ''));
                } catch (error) {
                    // The ledger is required for reconciliation: keep this line
                    // in `applied` so the outer rollback restores its stock, and
                    // let the failure surface instead of swallowing it.
                    throw error;
                }
            } else {
                unledgered.push(target.productId);
            }
        }
    } catch (error) {
        const failures = await rollback();
        if (failures.length > 0) {
            console.error('[channel-stock] compensation incomplete:', failures);
            const message = error instanceof Error ? error.message : String(error);
            const detail = `compensation incomplete: ${failures.join('; ')}`;
            if (error instanceof Error) {
                (error as Error & { compensationFailures?: string[] }).compensationFailures = failures;
                error.message = `${message} (${detail})`;
            } else {
                throw new Error(`${message} (${detail})`, { cause: error });
            }
        }
        throw error;
    }

    if (unledgered.length > 0) {
        console.warn(
            `[channel-stock] ${options.channel} order ${options.referenceId}: ${unledgered.length} product-level line(s) ` +
                `(${unledgered.join(', ')}) carry no stock_movements ledger row (the variant relation is required), ` +
                `so a cancellation cannot restore them automatically.`
        );
    }

    return { targets, movementIds, shortages };
}

/**
 * Put stock back for an order that is being cancelled. Idempotent per movement:
 * a retry after a partial failure completes only the lines that were not yet
 * reversed (CO-18). Each reversal row names the original movement in its notes,
 * so the ledger itself is the source of truth for what remains.
 *
 * The tenant is required and every query is scoped by it: an unscoped
 * `reference_id` lookup let one store's cancellation restock another store's
 * variants (SYN-2). The reversal row is written BEFORE the stock moves, so a
 * crash mid-restore leaves a marker and a retry skips the line instead of
 * restocking it twice (SYN-9).
 */
const REVERSAL_MARKER = /\[reversal-of:([a-z0-9]+)\]/;

/**
 * H-05: units already restocked by an approved return of this order. Return
 * approval writes `movement_type="return"` rows keyed to the CREDIT NOTE id,
 * so a later cancellation saw no reversal on the sale movement and restored
 * the full quantity again.
 */
async function returnedQuantitiesForOrder(
    db: StockDb,
    tenant: string,
    reference: string
): Promise<Map<string, number>> {
    const byVariant = new Map<string, number>();
    const creditNotes = await db.collection('credit_notes').getFullList<{
        id: string;
        original_sale?: string;
        original_invoice?: string;
        status?: string;
    }>({
        filter: `account_email="${escapeFilter(tenant)}" && status!="cancelled" && status!="pending" && status!="draft"`,
    }).catch(() => [] as Array<{ id: string; original_sale?: string; original_invoice?: string; status?: string }>);

    const linkedIds: string[] = [];
    for (const cn of creditNotes) {
        if (cn.original_sale === reference) {
            linkedIds.push(cn.id);
            continue;
        }
        if (cn.original_invoice) {
            const invoice = await db.collection('invoices')
                .getOne<{ order?: string; sale?: string }>(cn.original_invoice)
                .catch(() => null);
            if (String(invoice?.order || invoice?.sale || '') === reference) linkedIds.push(cn.id);
        }
    }
    if (linkedIds.length === 0) return byVariant;

    const refFilter = linkedIds.map((id) => `reference_id="${escapeFilter(id)}"`).join(' || ');
    const returns = await db.collection('stock_movements').getFullList<MovementRecord>({
        filter: `(${refFilter}) && movement_type="return" && account_email="${escapeFilter(tenant)}"`,
    }).catch(() => [] as MovementRecord[]);
    for (const row of returns) {
        if (!row.variant) continue;
        byVariant.set(row.variant, (byVariant.get(row.variant) || 0) + Math.abs(Number(row.quantity) || 0));
    }
    return byVariant;
}

export async function restoreChannelStockForReference(
    db: StockDb,
    options: {
        referenceId: string;
        /** Tenant that owns the order and its movements. Required. */
        accountEmail: string;
        channel?: ChannelStockChannel;
        notes?: string;
    }
): Promise<StockRestoreResult> {
    const tenant = String(options.accountEmail || '').trim().toLowerCase();
    if (!tenant) {
        throw new Error('restoreChannelStockForReference requires the tenant account email');
    }
    const reference = escapeFilter(options.referenceId);
    const tenantFilter = ` && account_email="${escapeFilter(tenant)}"`;
    const sourceFilter = options.channel ? ` && source="${escapeFilter(options.channel)}"` : '';

    const movements = await db.collection('stock_movements').getFullList<MovementRecord>({
        filter: `reference_id="${reference}"${sourceFilter} && movement_type="sale"${tenantFilter}`,
    });
    if (movements.length === 0) return { restored: 0, alreadyRestored: false };

    const reversals = await db.collection('stock_movements').getFullList<MovementRecord>({
        filter: `reference_id="${reference}"${sourceFilter} && movement_type="return"${tenantFilter}`,
    });
    const reversedMovementIds = new Set<string>();
    for (const reversal of reversals) {
        const match = REVERSAL_MARKER.exec(String(reversal.notes || ''));
        if (match) reversedMovementIds.add(match[1]);
    }

    // H-05: units an approved return already put back must not be restored a
    // second time when the order is cancelled.
    const returnedByVariant = await returnedQuantitiesForOrder(db, tenant, options.referenceId);

    let restored = 0;
    for (const movement of movements) {
        if (reversedMovementIds.has(movement.id)) continue;
        const quantity = Math.abs(Number(movement.quantity) || 0);
        if (quantity === 0) continue;
        if (!movement.variant) {
            // Product-level (legacy) lines never produced a movement row, and
            // the variant relation is required, so there is nothing to restore
            // from here (SYN-10).
            console.warn(
                `[channel-stock] cannot restore movement ${movement.id} for ${options.referenceId}: it has no variant.`
            );
            continue;
        }

        // Net the units a prior return already restocked (H-05). A full return
        // leaves nothing to restore; a partial return only restores the rest.
        const alreadyReturned = returnedByVariant.get(movement.variant) || 0;
        const consumed = Math.min(alreadyReturned, quantity);
        returnedByVariant.set(movement.variant, alreadyReturned - consumed);
        const remaining = quantity - consumed;
        if (remaining === 0) continue;

        // The ledger row is tenant-scoped, but the variant is not: verify its
        // owner before moving any stock (SYN-2).
        const variant = await db
            .collection('product_variants')
            .getOne<VariantRecord>(movement.variant)
            .catch(() => null);
        if (!variant) {
            console.warn(
                `[channel-stock] cannot restore ${movement.variant} for ${options.referenceId}: the variant no longer exists.`
            );
            continue;
        }
        if (variant.account_email && variant.account_email.toLowerCase() !== tenant) {
            throw new StockTenantMismatchError(variant.product || movement.variant);
        }

        // Marker first (SYN-9): if the process dies before the restock, the
        // reversal row is already there and a retry will not double-restock.
        const marker = await db.collection('stock_movements').create({
            variant: movement.variant,
            movement_type: 'return',
            quantity: remaining,
            reference_id: options.referenceId,
            source: options.channel || movement.source || 'storefront',
            // Carry the tenant stamp across the reversal (CO-07).
            account_email: tenant,
            notes: `${options.notes || `Stock restored for cancelled ${options.channel || movement.source || 'channel'} order ${options.referenceId}`} [reversal-of:${movement.id}]`,
        });
        const markerId = String((marker as { id?: string }).id || '');

        try {
            await db
                .collection('product_variants')
                .update(movement.variant, { 'stock_level+': remaining });
        } catch (restockError) {
            // Nothing was restored, so release the marker: the line must stay
            // un-reversed for a retry. A failed cleanup is loud, not silent.
            if (markerId) {
                await db.collection('stock_movements').delete(markerId).catch((cleanupError) => {
                    console.error(
                        `[channel-stock] reversal marker ${markerId} for movement ${movement.id} could not be released; ` +
                            `the line will be treated as restored although the stock update failed.`,
                        cleanupError
                    );
                });
            }
            throw restockError;
        }
        restored += 1;
    }

    return { restored, alreadyRestored: restored === 0 };
}

/** Convenience cast so call sites can pass the PocketBase client directly. */
export function toStockDb(pb: PocketBase): StockDb {
    return pb as unknown as StockDb;
}
