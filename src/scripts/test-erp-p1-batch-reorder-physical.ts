import assert from 'node:assert/strict';
import { pickBatchesFEFO, validateSerialSelection, type StockBatch, type StockSerial } from '../lib/batch-serial';
import { computeReorderDecision } from '../lib/replenishment';
import { computePhysicalStockVariance } from '../lib/physical-stock';

let passed = 0;
function test(name: string, fn: () => void) {
    fn();
    console.log(`  PASS  ${name}`);
    passed++;
}

console.log('erp-p1-batch-reorder-physical');

test('pickBatchesFEFO picks earliest expiring batch first', () => {
    const batches: StockBatch[] = [
        { id: 'b2', variant: 'v1', batch_number: 'LOT-DEC', expiry_date: '2026-12-31', quantity_initial: 10, quantity_remaining: 10, is_active: true },
        { id: 'b1', variant: 'v1', batch_number: 'LOT-AUG', expiry_date: '2026-08-15', quantity_initial: 5, quantity_remaining: 4, is_active: true },
    ];
    const res = pickBatchesFEFO(batches, 6);
    assert.equal(res.shortfall, 0);
    assert.equal(res.allocations[0].batchNumber, 'LOT-AUG');
    assert.equal(res.allocations[0].quantity, 4);
    assert.equal(res.allocations[1].batchNumber, 'LOT-DEC');
    assert.equal(res.allocations[1].quantity, 2);
});

test('validateSerialSelection enforces uniqueness, count, and in-stock status', () => {
    const avail: StockSerial[] = [
        { variant: 'v1', serial_number: 'SN1', status: 'in_stock' },
        { variant: 'v1', serial_number: 'SN2', status: 'in_stock' },
        { variant: 'v1', serial_number: 'SN3', status: 'sold' },
    ];
    assert.equal(validateSerialSelection(avail, ['SN1', 'SN2'], 2).valid, true);
    assert.equal(validateSerialSelection(avail, ['SN1', 'SN1'], 2).valid, false);
    assert.equal(validateSerialSelection(avail, ['SN1', 'SN3'], 2).valid, false);
});

test('computeReorderDecision factors Pending SO, MOQ, and Lead Time', () => {
    const dec = computeReorderDecision({
        currentStock: 10,
        pendingPO: 5,
        pendingSO: 12, // netAvailable = 3
        threshold: 5,
        minOrderQty: 20,
        leadTimeDays: 7,
        dailyVelocity: 2, // leadTimeDemand = 14 -> reorderPoint = 14
    });
    assert.equal(dec.netAvailable, 3);
    assert.equal(dec.reorderPoint, 14);
    assert.equal(dec.needsReorder, true);
    assert.ok(dec.suggestedQuantity >= 20);
});

test('computePhysicalStockVariance calculates shortages, surpluses, and value', () => {
    const res = computePhysicalStockVariance([
        { variantId: 'v1', sku: 'S1', name: 'Item 1', bookQty: 10, countedQty: 8, unitCost: 250 },
        { variantId: 'v2', sku: 'S2', name: 'Item 2', bookQty: 5, countedQty: 7, unitCost: 100 },
    ]);
    assert.equal(res.shortageCount, 1);
    assert.equal(res.surplusCount, 1);
    assert.equal(res.totalVarianceUnits, 0);
    assert.equal(res.totalVarianceValue, -300); // -500 + 200
});

console.log(`\nerp-p1-batch-reorder-physical: ${passed} passed, 0 failed`);
