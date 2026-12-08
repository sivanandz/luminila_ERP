/**
 * Compound / Alternate Units of Measure (UoM), Actual vs. Billed Qty,
 * and Customer Price Levels & Effective-Dated Quantity-Slab Price Lists.
 */

import { accountScopeEmail, pb, sanitizeFilter } from './pocketbase';
import { toPaise, toRupees } from './invoice-math';

// ===========================================
// 1. COMPOUND / ALTERNATE UoM ENGINE (PURE)
// ===========================================

export const STANDARD_UNITS = ['pcs', 'pair', 'set', 'doz', 'box', 'gross', 'g', 'kg'] as const;
export type StandardUnit = (typeof STANDARD_UNITS)[number];

export interface ProductUomConfig {
    base_unit?: string;
    alternate_unit?: string;
    unit_conversion_factor?: number;
}

const BUILTIN_FACTORS: Record<string, Record<string, number>> = {
    pcs: { doz: 12, gross: 144 },
    pair: { doz: 12, gross: 144 },
    set: { doz: 12 },
    g: { kg: 1000 },
};

export function convertToBaseUnits(
    qty: number,
    unit: string,
    productUom?: ProductUomConfig
): { baseQty: number; factor: number } {
    const safeQty = Number.isFinite(Number(qty)) ? Math.max(0, Number(qty)) : 0;
    const u = String(unit || '').trim().toLowerCase();
    const base = String(productUom?.base_unit || 'pcs').trim().toLowerCase() || 'pcs';
    const alt = String(productUom?.alternate_unit || '').trim().toLowerCase();
    const customFactor = Number(productUom?.unit_conversion_factor || 0);

    let factor = 1;
    if (u && alt && u === alt && customFactor > 0) {
        factor = customFactor;
    } else if (u && u !== base) {
        const builtin = BUILTIN_FACTORS[base]?.[u];
        if (builtin && builtin > 0) factor = builtin;
    }

    return {
        baseQty: Math.round(safeQty * factor * 1000) / 1000,
        factor,
    };
}

export function formatCompoundQuantity(
    baseQty: number,
    productUom?: ProductUomConfig
): string {
    const safe = Math.max(0, Number(baseQty) || 0);
    const base = String(productUom?.base_unit || 'pcs').trim() || 'pcs';
    const alt = String(productUom?.alternate_unit || '').trim();
    const factor = Number(productUom?.unit_conversion_factor || 0);

    if (!alt || !(factor > 1)) {
        return `${safe} ${base}`;
    }

    const wholeAlt = Math.floor(safe / factor);
    const rem = Math.round((safe - wholeAlt * factor) * 1000) / 1000;
    if (wholeAlt <= 0) return `${rem} ${base}`;
    if (rem <= 0) return `${wholeAlt} ${alt}`;
    return `${wholeAlt} ${alt} ${rem} ${base}`;
}

// ===========================================
// 2. ACTUAL VS BILLED QUANTITY ENGINE (PURE)
// ===========================================

export interface ResolvedLineQuantities {
    billedQty: number;
    actualQty: number;
    freeQty: number;
    unitFactor: number;
    baseStockDeductionQty: number;
}

export function resolveLineQuantities(params: {
    billedQty: number;
    actualQty?: number;
    unit?: string;
    productUom?: ProductUomConfig;
}): ResolvedLineQuantities {
    const b = Number(params.billedQty);
    if (!Number.isFinite(b) || b < 0) {
        throw new Error('Billed quantity must be a non-negative finite number');
    }
    const rawActual = params.actualQty === undefined ? b : Number(params.actualQty);
    if (!Number.isFinite(rawActual) || rawActual < 0) {
        throw new Error('Actual quantity must be a non-negative finite number');
    }
    const actualQty = Math.max(b, rawActual);
    const freeQty = Math.round((actualQty - b) * 1000) / 1000;
    const { baseQty, factor } = convertToBaseUnits(actualQty, params.unit || 'pcs', params.productUom);

    return {
        billedQty: b,
        actualQty,
        freeQty,
        unitFactor: factor,
        baseStockDeductionQty: baseQty,
    };
}

// ===========================================
// 3. CUSTOMER PRICE LEVELS & PRICE LISTS
// ===========================================

export type PriceRuleTargetType = 'variant' | 'product' | 'category' | 'all';

export interface PriceListRule {
    id?: string;
    target_type: PriceRuleTargetType;
    target_id?: string;
    min_qty: number;
    max_qty?: number;
    /** Explicit unit rate; if omitted, discount_percent is applied to fallbackPrice. */
    rate?: number;
    discount_percent?: number;
}

export interface PriceList {
    id?: string;
    account_email?: string;
    name: string;
    level_code: string;
    description?: string;
    effective_from?: string;
    effective_to?: string;
    is_active: boolean;
    default_discount_percent?: number;
    rules: PriceListRule[];
    created?: string;
    updated?: string;
}

export interface ResolvedPriceResult {
    unitPrice: number;
    appliedListName?: string;
    discountPercent: number;
    matched: boolean;
}

const TARGET_PRIORITY: Record<PriceRuleTargetType, number> = {
    variant: 4,
    product: 3,
    category: 2,
    all: 1,
};

export function resolveCustomerUnitPrice(params: {
    fallbackPrice: number;
    productId?: string;
    variantId?: string;
    categoryId?: string;
    quantity: number;
    priceLevel?: string;
    priceLists: PriceList[];
    asOfDate?: string;
}): ResolvedPriceResult {
    const basePrice = Math.max(0, Number(params.fallbackPrice) || 0);
    const level = String(params.priceLevel || '').trim().toUpperCase();
    if (!level || !Array.isArray(params.priceLists) || params.priceLists.length === 0) {
        return { unitPrice: basePrice, discountPercent: 0, matched: false };
    }

    const qty = Math.max(0, Number(params.quantity) || 0);
    const asOf = String(params.asOfDate || new Date().toISOString().split('T')[0]).slice(0, 10);

    const eligibleLists = params.priceLists.filter((pl) => {
        if (!pl.is_active) return false;
        if (String(pl.level_code || '').trim().toUpperCase() !== level) return false;
        const from = String(pl.effective_from || '').trim().slice(0, 10);
        const to = String(pl.effective_to || '').trim().slice(0, 10);
        if (from && asOf < from) return false;
        if (to && asOf > to) return false;
        return true;
    });

    if (eligibleLists.length === 0) {
        return { unitPrice: basePrice, discountPercent: 0, matched: false };
    }

    let bestMatch: {
        priority: number;
        minQty: number;
        list: PriceList;
        rule?: PriceListRule;
    } | null = null;

    for (const pl of eligibleLists) {
        for (const rule of pl.rules || []) {
            const minQ = Math.max(0, Number(rule.min_qty) || 0);
            const maxQ = rule.max_qty !== undefined && rule.max_qty !== null && Number(rule.max_qty) > 0
                ? Number(rule.max_qty)
                : Infinity;
            if (qty < minQ || qty > maxQ) continue;

            let matchesTarget = false;
            if (rule.target_type === 'variant' && params.variantId && rule.target_id === params.variantId) {
                matchesTarget = true;
            } else if (rule.target_type === 'product' && params.productId && rule.target_id === params.productId) {
                matchesTarget = true;
            } else if (rule.target_type === 'category' && params.categoryId && rule.target_id === params.categoryId) {
                matchesTarget = true;
            } else if (rule.target_type === 'all') {
                matchesTarget = true;
            }
            if (!matchesTarget) continue;

            const priority = TARGET_PRIORITY[rule.target_type] || 0;
            if (
                !bestMatch ||
                priority > bestMatch.priority ||
                (priority === bestMatch.priority && minQ > bestMatch.minQty)
            ) {
                bestMatch = { priority, minQty: minQ, list: pl, rule };
            }
        }
    }

    if (bestMatch && bestMatch.rule) {
        const r = bestMatch.rule;
        if (r.rate !== undefined && r.rate !== null && Number(r.rate) >= 0) {
            const explicitRate = toRupees(toPaise(Number(r.rate)));
            const effDisc = basePrice > 0 ? Math.round(((basePrice - explicitRate) / basePrice) * 10000) / 100 : 0;
            return {
                unitPrice: explicitRate,
                appliedListName: bestMatch.list.name,
                discountPercent: effDisc,
                matched: true,
            };
        }
        const pct = Number(r.discount_percent ?? bestMatch.list.default_discount_percent ?? 0);
        const unitPrice = toRupees(Math.round(toPaise(basePrice) * (1 - pct / 100)));
        return {
            unitPrice: Math.max(0, unitPrice),
            appliedListName: bestMatch.list.name,
            discountPercent: pct,
            matched: true,
        };
    }

    // Fallback to list-level default discount if no specific rule matched
    const firstList = eligibleLists[0];
    const defPct = Number(firstList.default_discount_percent || 0);
    if (defPct !== 0) {
        const unitPrice = toRupees(Math.round(toPaise(basePrice) * (1 - defPct / 100)));
        return {
            unitPrice: Math.max(0, unitPrice),
            appliedListName: firstList.name,
            discountPercent: defPct,
            matched: true,
        };
    }

    return { unitPrice: basePrice, discountPercent: 0, matched: false };
}

// ===========================================
// 4. POCKETBASE CRUD FOR PRICE LISTS
// ===========================================

function tenantScope(): string {
    const email = String(accountScopeEmail() || '').trim().toLowerCase();
    if (!email) throw new Error('No tenant selected.');
    return email;
}

export async function getPriceLists(): Promise<PriceList[]> {
    try {
        const email = tenantScope();
        const rows = await pb.collection('price_lists').getFullList<PriceList>({
            filter: `account_email = "${sanitizeFilter(email)}"`,
            sort: 'name',
        });
        return rows
            .filter((r) => !r.account_email || r.account_email.toLowerCase() === email)
            .map((r) => ({
                ...r,
                rules: Array.isArray(r.rules) ? r.rules : [],
            }));
    } catch {
        return [];
    }
}

export async function savePriceList(input: PriceList): Promise<PriceList> {
    const email = tenantScope();
    const payload = {
        account_email: email,
        name: input.name.trim(),
        level_code: input.level_code.trim().toUpperCase(),
        description: input.description || '',
        effective_from: input.effective_from || '',
        effective_to: input.effective_to || '',
        is_active: input.is_active ?? true,
        default_discount_percent: Number(input.default_discount_percent) || 0,
        rules: Array.isArray(input.rules) ? input.rules : [],
    };

    if (input.id) {
        const existing = await pb.collection('price_lists').getOne<PriceList>(input.id);
        if (existing.account_email && existing.account_email.toLowerCase() !== email) {
            throw new Error('Price list does not belong to this store.');
        }
        return pb.collection('price_lists').update<PriceList>(input.id, payload);
    }
    return pb.collection('price_lists').create<PriceList>(payload);
}

export async function deletePriceList(id: string): Promise<void> {
    const email = tenantScope();
    const existing = await pb.collection('price_lists').getOne<PriceList>(id);
    if (existing.account_email && existing.account_email.toLowerCase() !== email) {
        throw new Error('Price list does not belong to this store.');
    }
    await pb.collection('price_lists').delete(id);
}
