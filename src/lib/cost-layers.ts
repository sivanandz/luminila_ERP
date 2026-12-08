/**
 * PocketBase Cost Layer Service (`stock_cost_layers`)
 * Supports FIFO / LIFO inventory cost layer tracking with dual-layer tenant isolation.
 */

import { accountScopeEmail, pb, sanitizeFilter } from './pocketbase';
import { consumeCostLayers, type CostLayer } from './valuation';

function tenantScope(): string {
    const email = String(accountScopeEmail() || '').trim().toLowerCase();
    if (!email) throw new Error('No tenant selected.');
    return email;
}

export interface StockCostLayerRecord {
    id: string;
    account_email?: string;
    variant: string;
    product?: string;
    receipt_date: string;
    source_type: string;
    source_ref: string;
    quantity_in: number;
    quantity_remaining: number;
    unit_cost: number;
    created?: string;
}

export async function recordCostLayerReceipt(params: {
    variantId: string;
    productId?: string;
    receiptDate: string;
    sourceType: string;
    sourceRef: string;
    quantity: number;
    unitCost: number;
}): Promise<string | null> {
    if (!params.variantId || !(params.quantity > 0)) return null;
    try {
        const email = tenantScope();
        const rec = await pb.collection('stock_cost_layers').create({
            account_email: email,
            variant: params.variantId,
            product: params.productId || '',
            receipt_date: params.receiptDate,
            source_type: params.sourceType,
            source_ref: params.sourceRef,
            quantity_in: params.quantity,
            quantity_remaining: params.quantity,
            unit_cost: Math.max(0, Number(params.unitCost) || 0),
        });
        return rec.id;
    } catch {
        // Non-fatal if migration hasn't run yet
        return null;
    }
}

export async function getCostLayersForTenant(): Promise<Map<string, CostLayer[]>> {
    const map = new Map<string, CostLayer[]>();
    try {
        const email = tenantScope();
        const rows = await pb.collection('stock_cost_layers').getFullList<StockCostLayerRecord>({
            filter: `account_email = "${sanitizeFilter(email)}" && quantity_remaining > 0`,
            sort: 'receipt_date',
        });
        for (const r of rows) {
            if (r.account_email && r.account_email.toLowerCase() !== email) continue;
            const list = map.get(r.variant) || [];
            list.push({
                id: r.id,
                receiptDate: r.receipt_date || r.created || '',
                quantityRemaining: Number(r.quantity_remaining) || 0,
                unitCost: Number(r.unit_cost) || 0,
            });
            map.set(r.variant, list);
        }
    } catch {
        // Collection absent -> empty map
    }
    return map;
}

export async function consumeVariantCostLayers(
    variantId: string,
    qty: number,
    method: 'fifo' | 'lifo' = 'fifo'
): Promise<{ cogs: number; consumedQty: number }> {
    try {
        const email = tenantScope();
        const rows = await pb.collection('stock_cost_layers').getFullList<StockCostLayerRecord>({
            filter: `variant = "${sanitizeFilter(variantId)}" && account_email = "${sanitizeFilter(email)}" && quantity_remaining > 0`,
            sort: 'receipt_date',
        });
        const owned = rows.filter((r) => !r.account_email || r.account_email.toLowerCase() === email);
        if (owned.length === 0) return { cogs: 0, consumedQty: 0 };

        const layers: CostLayer[] = owned.map((r) => ({
            id: r.id,
            receiptDate: r.receipt_date || r.created || '',
            quantityRemaining: Number(r.quantity_remaining) || 0,
            unitCost: Number(r.unit_cost) || 0,
        }));

        const res = consumeCostLayers(layers, qty, method);
        for (const updated of res.remainingLayers) {
            if (!updated.id) continue;
            const orig = owned.find((o) => o.id === updated.id);
            if (orig && orig.quantity_remaining !== updated.quantityRemaining) {
                await pb.collection('stock_cost_layers').update(updated.id, {
                    quantity_remaining: updated.quantityRemaining,
                }).catch(() => {});
            }
        }
        return { cogs: res.cogs, consumedQty: res.consumedQty };
    } catch {
        return { cogs: 0, consumedQty: 0 };
    }
}
