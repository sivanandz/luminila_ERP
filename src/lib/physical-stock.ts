/**
 * Bulk Warehouse / Godown Physical Stock Voucher Service
 */

import { accountScopeEmail, pb, sanitizeFilter } from './pocketbase';
import { getNextSequenceNumber } from './sequence-generator';
import { toPaise, toRupees } from './invoice-math';
import { adjustLocationStock } from './multi-location';

function tenantScope(): string {
    const email = String(accountScopeEmail() || '').trim().toLowerCase();
    if (!email) throw new Error('No tenant selected.');
    return email;
}

export interface PhysicalStockLineInput {
    variantId: string;
    sku: string;
    name: string;
    bookQty: number;
    countedQty: number;
    unitCost: number;
}

export interface PhysicalStockVarianceLine extends PhysicalStockLineInput {
    varianceQty: number;
    varianceValue: number;
}

export interface PhysicalStockVoucher {
    id?: string;
    account_email?: string;
    voucher_number?: string;
    voucher_date: string;
    location_id?: string;
    status: 'draft' | 'posted' | 'cancelled';
    lines: PhysicalStockVarianceLine[];
    total_variance_units: number;
    total_variance_value: number;
    notes?: string;
    posted_by?: string;
    created?: string;
}

export function computePhysicalStockVariance(lines: PhysicalStockLineInput[]): {
    lines: PhysicalStockVarianceLine[];
    totalVarianceUnits: number;
    totalVarianceValue: number;
    shortageCount: number;
    surplusCount: number;
} {
    let totalUnits = 0;
    let totalValPaise = 0;
    let shortageCount = 0;
    let surplusCount = 0;

    const computed: PhysicalStockVarianceLine[] = (lines || []).map((l) => {
        const book = Math.max(0, Number(l.bookQty) || 0);
        const counted = Math.max(0, Number(l.countedQty) || 0);
        const varianceQty = Math.round((counted - book) * 1000) / 1000;
        const unitCost = Math.max(0, Number(l.unitCost) || 0);
        const valPaise = Math.round(varianceQty * toPaise(unitCost));

        totalUnits = Math.round((totalUnits + varianceQty) * 1000) / 1000;
        totalValPaise += valPaise;
        if (varianceQty < 0) shortageCount += 1;
        else if (varianceQty > 0) surplusCount += 1;

        return {
            ...l,
            bookQty: book,
            countedQty: counted,
            varianceQty,
            varianceValue: toRupees(valPaise),
        };
    });

    return {
        lines: computed,
        totalVarianceUnits: totalUnits,
        totalVarianceValue: toRupees(totalValPaise),
        shortageCount,
        surplusCount,
    };
}

export async function getPhysicalStockVouchers(): Promise<PhysicalStockVoucher[]> {
    try {
        const email = tenantScope();
        const rows = await pb.collection('physical_stock_vouchers').getFullList<PhysicalStockVoucher>({
            filter: `account_email = "${sanitizeFilter(email)}"`,
            sort: '-created',
        });
        return rows
            .filter((r) => !r.account_email || r.account_email.toLowerCase() === email)
            .map((r) => ({ ...r, lines: Array.isArray(r.lines) ? r.lines : [] }));
    } catch {
        return [];
    }
}

export async function createAndPostPhysicalStockVoucher(params: {
    voucherDate: string;
    locationId?: string;
    lines: PhysicalStockLineInput[];
    notes?: string;
    postedBy?: string;
}): Promise<PhysicalStockVoucher> {
    const email = tenantScope();
    const summary = computePhysicalStockVariance(params.lines);
    const nonZero = summary.lines.filter((l) => l.varianceQty !== 0);
    if (nonZero.length === 0) {
        throw new Error('No stock variances found to post.');
    }

    const today = new Date();
    const yymm = `${today.getFullYear().toString().slice(-2)}${(today.getMonth() + 1).toString().padStart(2, '0')}`;
    const voucherNumber = await getNextSequenceNumber({
        seqName: `psv_${yymm}`,
        prefix: 'PSV',
        padding: 5,
        formatFn: (n) => `PSV/${yymm}/${n.toString().padStart(5, '0')}`,
    });

    const voucher = await pb.collection('physical_stock_vouchers').create<PhysicalStockVoucher>({
        account_email: email,
        voucher_number: voucherNumber,
        voucher_date: params.voucherDate,
        location_id: params.locationId || '',
        status: 'posted',
        lines: summary.lines,
        total_variance_units: summary.totalVarianceUnits,
        total_variance_value: summary.totalVarianceValue,
        notes: params.notes || '',
        posted_by: params.postedBy || email,
    });

    const applied: Array<{ variantId: string; delta: number; movId?: string }> = [];
    try {
        for (const line of nonZero) {
            await pb.collection('product_variants').update(line.variantId, {
                'stock_level+': line.varianceQty,
            });
            const mov = await pb.collection('stock_movements').create({
                account_email: email,
                variant: line.variantId,
                movement_type: 'physical_stock_audit',
                quantity: line.varianceQty,
                unit_cost: line.unitCost,
                reference_id: voucher.id,
                source: 'physical_stock_voucher',
                notes: `Physical Stock ${voucherNumber}: book ${line.bookQty} -> counted ${line.countedQty}`,
            });
            if (params.locationId) {
                await adjustLocationStock(
                    line.variantId,
                    params.locationId,
                    line.varianceQty,
                    `Physical Stock ${voucherNumber}`
                );
            }
            applied.push({ variantId: line.variantId, delta: line.varianceQty, movId: mov.id });
        }
    } catch (err) {
        for (const a of applied.reverse()) {
            await pb.collection('product_variants').update(a.variantId, { 'stock_level+': -a.delta }).catch(() => {});
            if (a.movId) await pb.collection('stock_movements').delete(a.movId).catch(() => {});
            if (params.locationId) {
                await adjustLocationStock(a.variantId, params.locationId, -a.delta, `PSV Rollback`).catch(() => {});
            }
        }
        await pb.collection('physical_stock_vouchers').delete(voucher.id!).catch(() => {});
        throw err;
    }

    return voucher;
}
