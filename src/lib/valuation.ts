/**
 * Landed-cost allocation for inventory valuation.
 *
 * Stock was valued at the bare purchase price, so freight, duty and other
 * receipt overheads never reached the balance sheet. This module spreads a
 * receipt's overhead across its lines by value, in paise, with the rounding
 * remainder forced onto the last line so the allocated total always equals the
 * overhead exactly.
 */

export interface ValuationLine {
    /** Variant id or any stable key the caller wants back. */
    key: string;
    quantity: number;
    unitCost: number;
}

export interface LandedLine extends ValuationLine {
    allocatedOverhead: number;
    landedUnitCost: number;
}

function toPaise(value: number): number {
    return Math.round((Number(value) || 0) * 100);
}

function fromPaise(value: number): number {
    return Math.round(value) / 100;
}

/**
 * Allocate `overhead` across lines proportionally to line value.
 * Lines with no quantity receive nothing. A non-positive overhead returns the
 * unit costs unchanged, which is the correct behaviour for a discount that
 * fully offsets the charges.
 */
export function allocateLandedCosts(lines: ValuationLine[], overhead: number): LandedLine[] {
    const safeLines = lines.map((line) => ({
        key: line.key,
        quantity: Math.max(0, Number(line.quantity) || 0),
        unitCost: Math.max(0, Number(line.unitCost) || 0),
    }));

    const overheadPaise = Math.max(0, toPaise(overhead));
    if (overheadPaise === 0) {
        return safeLines.map((line) => ({
            ...line,
            allocatedOverhead: 0,
            landedUnitCost: line.unitCost,
        }));
    }

    const lineValuePaise = safeLines.map((line) => toPaise(line.unitCost) * line.quantity);
    const totalValuePaise = lineValuePaise.reduce((sum, value) => sum + value, 0);

    // With no monetary basis, spread by quantity; with neither, spread evenly
    // over the lines that have a quantity, and leave the rest untouched.
    const activeIndexes = safeLines
        .map((line, index) => ({ line, index }))
        .filter(({ line }) => line.quantity > 0)
        .map(({ index }) => index);

    const allocated = new Array<number>(safeLines.length).fill(0);

    if (activeIndexes.length === 0) {
        return safeLines.map((line) => ({ ...line, allocatedOverhead: 0, landedUnitCost: line.unitCost }));
    }

    if (totalValuePaise > 0) {
        let assigned = 0;
        activeIndexes.forEach((index, position) => {
            if (position === activeIndexes.length - 1) {
                allocated[index] = overheadPaise - assigned;
            } else {
                const share = Math.floor((overheadPaise * lineValuePaise[index]) / totalValuePaise);
                allocated[index] = share;
                assigned += share;
            }
        });
    } else {
        const base = Math.floor(overheadPaise / activeIndexes.length);
        let assigned = 0;
        activeIndexes.forEach((index, position) => {
            if (position === activeIndexes.length - 1) {
                allocated[index] = overheadPaise - assigned;
            } else {
                allocated[index] = base;
                assigned += base;
            }
        });
    }

    return safeLines.map((line, index) => {
        const overheadForLine = allocated[index] || 0;
        const landedUnitCost = line.quantity > 0
            ? fromPaise(toPaise(line.unitCost) + Math.round(overheadForLine / line.quantity))
            : line.unitCost;
        return {
            ...line,
            allocatedOverhead: fromPaise(overheadForLine),
            landedUnitCost,
        };
    });
}

export interface LandedSummary {
    totalUnits: number;
    goodsValue: number;
    landedValue: number;
    allocatedOverhead: number;
}

export function summariseLanded(lines: LandedLine[]): LandedSummary {
    // I15: accumulate in paise and derive landed value from the totals. Summing
    // `quantity * landedUnitCost` drifted from goodsValue + allocatedOverhead
    // whenever the per-unit landed cost rounded.
    let totalUnits = 0;
    let goodsPaise = 0;
    let overheadPaise = 0;

    for (const line of lines) {
        totalUnits += line.quantity;
        goodsPaise += Math.round(line.quantity * line.unitCost * 100);
        overheadPaise += Math.round(line.allocatedOverhead * 100);
    }

    return {
        totalUnits,
        goodsValue: goodsPaise / 100,
        allocatedOverhead: overheadPaise / 100,
        landedValue: (goodsPaise + overheadPaise) / 100,
    };
}

export interface CostReceipt {
    quantity: number;
    landedUnitCost: number;
}

/**
 * Weighted average landed cost across receipts, the standard basis for
 * inventory valuation. Returns zero when nothing was received, so callers can
 * tell "no history" from "free stock".
 */
export function weightedAverageCost(receipts: CostReceipt[]): number {
    let units = 0;
    let value = 0;

    for (const receipt of receipts) {
        const quantity = Math.max(0, Number(receipt.quantity) || 0);
        const cost = Math.max(0, Number(receipt.landedUnitCost) || 0);
        units += quantity;
        value += quantity * cost;
    }

    if (units <= 0) return 0;
    return Math.round((value / units) * 100) / 100;
}

export type ValuationMethod = 'weighted_avg' | 'fifo' | 'lifo' | 'last_purchase' | 'standard';

export interface CostLayer {
    id?: string;
    receiptDate: string;
    quantityRemaining: number;
    unitCost: number;
}

/**
 * Pure FIFO / LIFO cost-layer consumption in integer paise.
 */
export function consumeCostLayers(
    layers: CostLayer[],
    qtyToConsume: number,
    order: 'fifo' | 'lifo' = 'fifo'
): {
    cogs: number;
    consumedQty: number;
    shortfall: number;
    remainingLayers: CostLayer[];
} {
    const requested = Math.max(0, Number(qtyToConsume) || 0);
    if (requested === 0 || !Array.isArray(layers) || layers.length === 0) {
        return { cogs: 0, consumedQty: 0, shortfall: requested, remainingLayers: layers || [] };
    }

    const indexed = layers
        .map((l, idx) => ({ ...l, _idx: idx, quantityRemaining: Math.max(0, Number(l.quantityRemaining) || 0) }))
        .sort((a, b) => {
            const cmp = String(a.receiptDate || '').localeCompare(String(b.receiptDate || ''));
            return order === 'fifo' ? cmp || a._idx - b._idx : -cmp || b._idx - a._idx;
        });

    let left = requested;
    let cogsPaise = 0;
    let consumed = 0;

    for (const layer of indexed) {
        if (left <= 0) break;
        if (layer.quantityRemaining <= 0) continue;
        const take = Math.min(left, layer.quantityRemaining);
        layer.quantityRemaining = Math.round((layer.quantityRemaining - take) * 1000) / 1000;
        cogsPaise += Math.round(take * toPaise(layer.unitCost));
        consumed = Math.round((consumed + take) * 1000) / 1000;
        left = Math.round((left - take) * 1000) / 1000;
    }

    const remainingLayers = indexed
        .sort((a, b) => a._idx - b._idx)
        .map(({ _idx: _ignored, ...rest }) => rest);

    return {
        cogs: fromPaise(cogsPaise),
        consumedQty: consumed,
        shortfall: Math.max(0, left),
        remainingLayers,
    };
}

/**
 * Pure closing stock valuation by method (Weighted Avg, FIFO, LIFO, Last Purchase, Standard).
 */
export function computeStockValuationByMethod(params: {
    method: ValuationMethod;
    layers: CostLayer[];
    currentQty: number;
    weightedAvgCost: number;
    standardCost?: number;
    lastPurchaseCost?: number;
}): { unitCost: number; stockValue: number } {
    const qty = Math.max(0, Number(params.currentQty) || 0);
    if (qty === 0) return { unitCost: 0, stockValue: 0 };

    const layers = (params.layers || []).filter((l) => Number(l.quantityRemaining) > 0);
    if ((params.method === 'fifo' || params.method === 'lifo') && layers.length > 0) {
        // Closing layers represent remaining stock; if total layer qty < currentQty,
        // price the unlayered tail at weightedAvgCost.
        const sorted = [...layers].sort((a, b) =>
            params.method === 'fifo'
                ? String(a.receiptDate || '').localeCompare(String(b.receiptDate || ''))
                : String(b.receiptDate || '').localeCompare(String(a.receiptDate || ''))
        );
        let needed = qty;
        let totalPaise = 0;
        for (const l of sorted) {
            if (needed <= 0) break;
            const take = Math.min(needed, Number(l.quantityRemaining) || 0);
            totalPaise += Math.round(take * toPaise(l.unitCost));
            needed = Math.round((needed - take) * 1000) / 1000;
        }
        if (needed > 0) {
            totalPaise += Math.round(needed * toPaise(params.weightedAvgCost));
        }
        const stockValue = fromPaise(totalPaise);
        const unitCost = Math.round((stockValue / qty) * 100) / 100;
        return { unitCost, stockValue };
    }

    if (params.method === 'last_purchase') {
        const sortedDesc = [...layers].sort((a, b) =>
            String(b.receiptDate || '').localeCompare(String(a.receiptDate || ''))
        );
        const unit = Number(params.lastPurchaseCost ?? sortedDesc[0]?.unitCost ?? params.weightedAvgCost) || 0;
        return { unitCost: unit, stockValue: fromPaise(Math.round(qty * toPaise(unit))) };
    }

    if (params.method === 'standard') {
        const unit = Number(params.standardCost ?? params.weightedAvgCost) || 0;
        return { unitCost: unit, stockValue: fromPaise(Math.round(qty * toPaise(unit))) };
    }

    const wac = Math.max(0, Number(params.weightedAvgCost) || 0);
    return { unitCost: wac, stockValue: fromPaise(Math.round(qty * toPaise(wac))) };
}
