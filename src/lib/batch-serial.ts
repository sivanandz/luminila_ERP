/**
 * Opt-in Lot / Plating-Batch (FEFO) & Per-Unit Serial / HUID Tracking Service
 */

import { accountScopeEmail, pb, sanitizeFilter } from './pocketbase';

function tenantScope(): string {
    const email = String(accountScopeEmail() || '').trim().toLowerCase();
    if (!email) throw new Error('No tenant selected.');
    return email;
}

// ===========================================
// TYPES
// ===========================================

export interface StockBatch {
    id?: string;
    account_email?: string;
    variant: string;
    product?: string;
    location?: string;
    batch_number: string;
    mfg_date?: string;
    expiry_date?: string;
    plating_lot?: string;
    unit_cost?: number;
    quantity_initial: number;
    quantity_remaining: number;
    source_ref?: string;
    is_active: boolean;
    created?: string;
}

export interface StockSerial {
    id?: string;
    account_email?: string;
    variant: string;
    product?: string;
    location?: string;
    serial_number: string;
    huid_code?: string;
    status: 'in_stock' | 'sold' | 'transferred' | 'returned' | 'damaged';
    purchase_ref?: string;
    sale_ref?: string;
    unit_cost?: number;
    notes?: string;
    created?: string;
}

// ===========================================
// PURE LOGIC (IO-FREE FOR TESTS)
// ===========================================

/**
 * FEFO (First Expired, First Out) batch selection.
 * Batches with an expiry_date come first (earliest expiry first);
 * non-expiring lots (e.g. plating batches) fall back to mfg_date/created FIFO.
 */
export function pickBatchesFEFO(
    batches: StockBatch[],
    qtyRequested: number
): {
    allocations: Array<{ batchId: string; batchNumber: string; quantity: number }>;
    shortfall: number;
} {
    const req = Math.max(0, Number(qtyRequested) || 0);
    if (req === 0) return { allocations: [], shortfall: 0 };

    const eligible = (batches || [])
        .filter((b) => b.is_active !== false && Number(b.quantity_remaining) > 0)
        .sort((a, b) => {
            const expA = String(a.expiry_date || '').trim();
            const expB = String(b.expiry_date || '').trim();
            if (expA && expB) return expA.localeCompare(expB);
            if (expA && !expB) return -1;
            if (!expA && expB) return 1;
            const mfgA = String(a.mfg_date || a.created || '');
            const mfgB = String(b.mfg_date || b.created || '');
            return mfgA.localeCompare(mfgB);
        });

    let left = req;
    const allocations: Array<{ batchId: string; batchNumber: string; quantity: number }> = [];
    for (const b of eligible) {
        if (left <= 0) break;
        const avail = Number(b.quantity_remaining) || 0;
        const take = Math.min(left, avail);
        if (take > 0) {
            allocations.push({
                batchId: b.id || b.batch_number,
                batchNumber: b.batch_number,
                quantity: take,
            });
            left = Math.round((left - take) * 1000) / 1000;
        }
    }
    return { allocations, shortfall: Math.max(0, left) };
}

export function validateSerialSelection(
    availableSerials: StockSerial[],
    selectedSerialNumbers: string[],
    requiredQty: number
): { valid: boolean; error?: string } {
    const req = Math.max(0, Math.trunc(Number(requiredQty) || 0));
    const cleaned = (selectedSerialNumbers || []).map((s) => String(s || '').trim()).filter(Boolean);
    const unique = new Set(cleaned);
    if (unique.size !== cleaned.length) {
        return { valid: false, error: 'Duplicate serial numbers selected.' };
    }
    if (cleaned.length !== req) {
        return { valid: false, error: `Expected ${req} serial number(s), got ${cleaned.length}.` };
    }
    const inStockSet = new Set(
        (availableSerials || []).filter((s) => s.status === 'in_stock').map((s) => s.serial_number.trim())
    );
    for (const sn of cleaned) {
        if (!inStockSet.has(sn)) {
            return { valid: false, error: `Serial "${sn}" is not available in stock.` };
        }
    }
    return { valid: true };
}

// ===========================================
// POCKETBASE CRUD
// ===========================================

export async function getBatchesForVariant(variantId: string): Promise<StockBatch[]> {
    try {
        const email = tenantScope();
        const rows = await pb.collection('stock_batches').getFullList<StockBatch>({
            filter: `variant = "${sanitizeFilter(variantId)}" && account_email = "${sanitizeFilter(email)}"`,
            sort: 'expiry_date,created',
        });
        return rows.filter((r) => !r.account_email || r.account_email.toLowerCase() === email);
    } catch {
        return [];
    }
}

export async function createStockBatch(input: Omit<StockBatch, 'id' | 'account_email' | 'created'>): Promise<StockBatch> {
    const email = tenantScope();
    return pb.collection('stock_batches').create<StockBatch>({
        account_email: email,
        variant: input.variant,
        product: input.product || '',
        location: input.location || '',
        batch_number: input.batch_number.trim(),
        mfg_date: input.mfg_date || '',
        expiry_date: input.expiry_date || '',
        plating_lot: input.plating_lot || '',
        unit_cost: Math.max(0, Number(input.unit_cost) || 0),
        quantity_initial: Math.max(0, Number(input.quantity_initial) || 0),
        quantity_remaining: Math.max(0, Number(input.quantity_remaining) || 0),
        source_ref: input.source_ref || '',
        is_active: input.is_active ?? true,
    });
}

export async function consumeBatchesFEFO(variantId: string, qtyRequested: number): Promise<{
    allocations: Array<{ batchId: string; batchNumber: string; quantity: number }>;
    shortfall: number;
}> {
    const batches = await getBatchesForVariant(variantId);
    const plan = pickBatchesFEFO(batches, qtyRequested);
    for (const alloc of plan.allocations) {
        const row = batches.find((b) => b.id === alloc.batchId);
        if (row?.id) {
            const nextRem = Math.max(0, (Number(row.quantity_remaining) || 0) - alloc.quantity);
            await pb.collection('stock_batches').update(row.id, { quantity_remaining: nextRem }).catch(() => {});
        }
    }
    return plan;
}

export async function getSerialsForVariant(
    variantId: string,
    status?: StockSerial['status']
): Promise<StockSerial[]> {
    try {
        const email = tenantScope();
        const parts = [`variant = "${sanitizeFilter(variantId)}"`, `account_email = "${sanitizeFilter(email)}"`];
        if (status) parts.push(`status = "${sanitizeFilter(status)}"`);
        const rows = await pb.collection('stock_serials').getFullList<StockSerial>({
            filter: parts.join(' && '),
            sort: '-created',
        });
        return rows.filter((r) => !r.account_email || r.account_email.toLowerCase() === email);
    } catch {
        return [];
    }
}

export async function registerStockSerials(params: {
    variant: string;
    product?: string;
    location?: string;
    serialNumbers: Array<{ serial_number: string; huid_code?: string }>;
    purchaseRef?: string;
    unitCost?: number;
}): Promise<StockSerial[]> {
    const email = tenantScope();
    const created: StockSerial[] = [];
    for (const s of params.serialNumbers) {
        const sn = String(s.serial_number || '').trim();
        if (!sn) continue;
        const rec = await pb.collection('stock_serials').create<StockSerial>({
            account_email: email,
            variant: params.variant,
            product: params.product || '',
            location: params.location || '',
            serial_number: sn,
            huid_code: s.huid_code || '',
            status: 'in_stock',
            purchase_ref: params.purchaseRef || '',
            sale_ref: '',
            unit_cost: Math.max(0, Number(params.unitCost) || 0),
        });
        created.push(rec);
    }
    return created;
}

export async function markSerialsSold(serialNumbers: string[], saleRef: string): Promise<void> {
    const email = tenantScope();
    for (const raw of serialNumbers) {
        const sn = String(raw || '').trim();
        if (!sn) continue;
        const row = await pb
            .collection('stock_serials')
            .getFirstListItem<StockSerial>(
                `serial_number = "${sanitizeFilter(sn)}" && account_email = "${sanitizeFilter(email)}"`
            )
            .catch(() => null);
        if (row?.id) {
            await pb.collection('stock_serials').update(row.id, { status: 'sold', sale_ref: saleRef });
        }
    }
}
