import assert from 'node:assert/strict';
import {
    convertToBaseUnits,
    formatCompoundQuantity,
    resolveLineQuantities,
    resolveCustomerUnitPrice,
    type PriceList,
} from '../lib/uom-pricing';

let passed = 0;
function test(name: string, fn: () => void) {
    fn();
    console.log(`  PASS  ${name}`);
    passed++;
}

console.log('erp-p0-uom-pricing');

test('convertToBaseUnits and formatCompoundQuantity handle custom and standard UoMs', () => {
    const cfg = { base_unit: 'pcs', alternate_unit: 'box', unit_conversion_factor: 12 };
    const conv = convertToBaseUnits(3, 'box', cfg);
    assert.equal(conv.factor, 12);
    assert.equal(conv.baseQty, 36);
    assert.equal(formatCompoundQuantity(26, cfg), '2 box 2 pcs');
    assert.equal(formatCompoundQuantity(24, cfg), '2 box');
});

test('resolveLineQuantities enforces actual >= billed and scales free qty', () => {
    const res = resolveLineQuantities({
        billedQty: 10,
        actualQty: 12,
        unit: 'box',
        productUom: { base_unit: 'pcs', alternate_unit: 'box', unit_conversion_factor: 12 },
    });
    assert.equal(res.billedQty, 10);
    assert.equal(res.actualQty, 12);
    assert.equal(res.freeQty, 2);
    assert.equal(res.baseStockDeductionQty, 144);
});

test('resolveCustomerUnitPrice respects effective dates, specificity, and qty slabs', () => {
    const lists: PriceList[] = [
        {
            id: 'pl_expired',
            name: 'Old Wholesale',
            level_code: 'WHOLESALE',
            effective_from: '2025-01-01',
            effective_to: '2025-12-31',
            is_active: true,
            default_discount_percent: 50,
            rules: [],
        },
        {
            id: 'pl_curr',
            name: 'Festive Wholesale 2026',
            level_code: 'WHOLESALE',
            effective_from: '2026-01-01',
            effective_to: '2026-12-31',
            is_active: true,
            default_discount_percent: 10,
            rules: [
                { target_type: 'all', min_qty: 1, max_qty: 9, discount_percent: 10 },
                { target_type: 'all', min_qty: 10, discount_percent: 20 },
                { target_type: 'product', target_id: 'p1', min_qty: 10, discount_percent: 25 },
                { target_type: 'variant', target_id: 'v1', min_qty: 10, rate: 700 },
            ],
        },
    ];

    const variantMatch = resolveCustomerUnitPrice({
        fallbackPrice: 1000,
        productId: 'p1',
        variantId: 'v1',
        quantity: 12,
        priceLevel: 'wholesale',
        priceLists: lists,
        asOfDate: '2026-06-15',
    });
    assert.equal(variantMatch.matched, true);
    assert.equal(variantMatch.unitPrice, 700);
    assert.equal(variantMatch.appliedListName, 'Festive Wholesale 2026');

    const productMatch = resolveCustomerUnitPrice({
        fallbackPrice: 1000,
        productId: 'p1',
        variantId: 'v2',
        quantity: 12,
        priceLevel: 'WHOLESALE',
        priceLists: lists,
        asOfDate: '2026-06-15',
    });
    assert.equal(productMatch.unitPrice, 750);

    const noLevel = resolveCustomerUnitPrice({
        fallbackPrice: 1000,
        productId: 'p1',
        quantity: 12,
        priceLevel: '',
        priceLists: lists,
        asOfDate: '2026-06-15',
    });
    assert.equal(noLevel.matched, false);
    assert.equal(noLevel.unitPrice, 1000);
});

console.log(`\nerp-p0-uom-pricing: ${passed} passed, 0 failed`);
