/**
 * Stock Discrepancies & Quarantine Management
 * Tracks items that are Damaged, Missing, or Returned to Vendor for Replacement.
 * Supports disabling the flag when replacements arrive to restore sellable inventory.
 */

import { accountScopeEmail, pb, sanitizeFilter } from './pocketbase';

export type DiscrepancyType = 'damaged' | 'missing' | 'vendor_replacement';
export type DiscrepancyStatus = 'active' | 'resolved';
export type ResolutionAction = 'replacement_received' | 'repaired' | 'written_off';

export interface StockDiscrepancy {
    id: string;
    product: string;
    variant: string;
    sku: string;
    product_name: string;
    discrepancy_type: DiscrepancyType;
    quantity: number;
    vendor_name?: string;
    reason?: string;
    notes?: string;
    status: DiscrepancyStatus;
    flagged_by?: string;
    resolved_by?: string;
    resolved_at?: string;
    resolution_action?: ResolutionAction;
    resolution_note?: string;
    created?: string;
    updated?: string;
}

export interface MarkDiscrepancyInput {
    product_id?: string;
    variant_id: string;
    sku: string;
    product_name: string;
    discrepancy_type: DiscrepancyType;
    quantity: number;
    vendor_name?: string;
    reason?: string;
    notes?: string;
    flagged_by?: string;
}

export interface ResolveDiscrepancyInput {
    action?: ResolutionAction;
    resolution_action?: ResolutionAction;
    received_quantity?: number;
    quantity_received?: number;
    resolution_note?: string;
    resolved_by?: string;
}

/** Raw `product_variants` record fields consumed here; `sku` may be absent (legacy field). */
interface ProductVariantRecord {
    id: string;
    product?: string;
    stock_level?: number;
    variant_name?: string;
    sku?: string;
}

/**
 * Mark a specific quantity of an available SKU as damaged, missing, or returned to vendor for replacement.
 * Deducts the quantity from available sellable stock and logs a stock movement.
 */
export async function markStockDiscrepancy(input: MarkDiscrepancyInput): Promise<StockDiscrepancy> {
    if (!input.quantity || input.quantity <= 0) {
        throw new Error('Quantity must be greater than zero');
    }

    // 1. Fetch variant and verify it belongs to the signed-in tenant before any
    // stock mutation — superuser clients bypass PB rules (BIZ-1).
    const accountEmail = accountScopeEmail();
    if (!accountEmail) {
        throw new Error('No tenant account resolved; refusing to flag stock.');
    }
    const variant = await pb.collection('product_variants').getOne<ProductVariantRecord>(input.variant_id);
    const owner = String((variant as { account_email?: string }).account_email || '').trim().toLowerCase();
    if (owner && owner !== accountEmail) {
        throw new Error('This variant does not belong to your store.');
    }
    const availableStock = variant.stock_level || 0;

    if (input.quantity > availableStock) {
        throw new Error(
            `Cannot flag ${input.quantity} units. Only ${availableStock} units available in current stock.`
        );
    }

    // 2. Create the discrepancy record FIRST. Deducting first meant a failed
    // create left stock gone with no quarantine record (BIZ-6).
    const derivedSku = input.sku || variant.variant_name || variant.sku || 'SKU-UNKNOWN';
    const derivedProductName = input.product_name || derivedSku;
    const record = await pb.collection('stock_discrepancies').create({
        account_email: accountEmail,
        product: input.product_id || variant.product || '',
        variant: input.variant_id,
        sku: derivedSku,
        product_name: derivedProductName,
        discrepancy_type: input.discrepancy_type,
        quantity: input.quantity,
        vendor_name: input.vendor_name || '',
        reason: input.reason || '',
        notes: input.notes || '',
        status: 'active',
        flagged_by: input.flagged_by || 'Staff',
    });

    // 3. Deduct from available sellable stock; roll the record back if the
    // decrement fails so the ledger and the stock never disagree.
    try {
        await pb.collection('product_variants').update(input.variant_id, {
            'stock_level-': input.quantity,
        });
        // PB's `-` operator is atomic but unconditional. Re-read to detect a
        // concurrent sale that consumed the units between the check above and
        // this write; undo our decrement instead of leaving negative stock
        // (BIZ-5). Adding the same quantity back preserves the other sale.
        const after = await pb.collection('product_variants').getOne<ProductVariantRecord>(input.variant_id);
        if ((after.stock_level || 0) < 0) {
            await pb
                .collection('product_variants')
                .update(input.variant_id, { 'stock_level+': input.quantity })
                .catch((restoreErr) => console.warn('Failed to restore stock after a rejected discrepancy:', restoreErr));
            throw new Error(
                `Cannot flag ${input.quantity} units: another sale used the remaining stock. Nothing was quarantined.`
            );
        }
    } catch (deductErr) {
        await pb.collection('stock_discrepancies').delete(record.id).catch(() => {});
        throw deductErr;
    }

    // 4. Log stock movement
    await pb.collection('stock_movements').create({
        account_email: accountEmail,
        variant: input.variant_id,
        movement_type: 'quarantine',
        quantity: -input.quantity,
        reference_id: record.id,
        source: 'stock_discrepancy',
        notes: `Flagged as ${input.discrepancy_type.toUpperCase()} (${input.quantity} units). Reason: ${input.reason || input.notes || 'Routine audit'}${input.vendor_name ? ` • Vendor: ${input.vendor_name}` : ''}`,
    }).catch(err => console.warn('Failed to log stock movement for discrepancy:', err));

    return record as unknown as StockDiscrepancy;
}

/**
 * Resolve a stock discrepancy. When replacement arrives from vendor, staff resolves the flag
 * and the quantity is automatically credited back to available inventory.
 *
 * Partial recovery keeps the flag active: the restored units are credited, the stored
 * `quantity` is decremented by the same amount, and only the units that are still
 * quarantined stay on the active list.
 */
export async function resolveStockDiscrepancy(
    discrepancyId: string,
    resolution: ResolveDiscrepancyInput
): Promise<StockDiscrepancy> {
    return pb.send<StockDiscrepancy>(
        `/api/luminila/discrepancies/${encodeURIComponent(discrepancyId)}/resolve`,
        {
            method: 'POST',
            requestKey: null,
            body: {
                action: resolution.action || resolution.resolution_action || 'replacement_received',
                quantity: resolution.received_quantity ?? resolution.quantity_received,
                note: resolution.resolution_note,
                account_email: accountScopeEmail(),
            },
        }
    );
}

/**
 * Fetch stock discrepancies with optional filter
 */
export async function getStockDiscrepancies(filterStatus?: DiscrepancyStatus | 'all'): Promise<StockDiscrepancy[]> {
    try {
        const tenant = accountScopeEmail();
        const clauses: string[] = [];
        if (tenant) {
            clauses.push(`account_email = "${sanitizeFilter(tenant)}"`);
        }
        if (filterStatus && filterStatus !== 'all') {
            clauses.push(`status = "${filterStatus}"`);
        }
        const filterStr = clauses.join(' && ');

        const records = await pb.collection('stock_discrepancies').getFullList({
            filter: filterStr,
            sort: '-created',
            requestKey: null,
        });

        return records as unknown as StockDiscrepancy[];
    } catch (err) {
        console.error('Failed to fetch stock discrepancies:', err);
        return [];
    }
}

/**
 * Aggregated discrepancy counts for inventory badges & quick-action drawers
 */
export async function getDiscrepancyStats(): Promise<{
    activeCount: number;
    damagedCount: number;
    missingCount: number;
    vendorReplacementCount: number;
    totalUnitsQuarantined: number;
}> {
    try {
        const tenant = accountScopeEmail();
        const filterStr = tenant
            ? `status = "active" && account_email = "${sanitizeFilter(tenant)}"`
            : 'status = "active"';
        const active = await pb.collection('stock_discrepancies').getFullList<StockDiscrepancy>({
            filter: filterStr,
            requestKey: null,
        });

        let damagedCount = 0;
        let missingCount = 0;
        let vendorReplacementCount = 0;
        let totalUnits = 0;

        for (const item of active) {
            const q = item.quantity || 0;
            totalUnits += q;
            if (item.discrepancy_type === 'damaged') damagedCount += q;
            else if (item.discrepancy_type === 'missing') missingCount += q;
            else if (item.discrepancy_type === 'vendor_replacement') vendorReplacementCount += q;
        }

        return {
            activeCount: active.length,
            damagedCount,
            missingCount,
            vendorReplacementCount,
            totalUnitsQuarantined: totalUnits,
        };
    } catch {
        return {
            activeCount: 0,
            damagedCount: 0,
            missingCount: 0,
            vendorReplacementCount: 0,
            totalUnitsQuarantined: 0,
        };
    }
}
