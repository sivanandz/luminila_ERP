import assert from 'node:assert/strict';
import {
    validateLocationSplits,
    buildGodownHierarchySummary,
    type InventoryLocation,
} from '../lib/multi-location';

let passed = 0;
function test(name: string, fn: () => void) {
    fn();
    console.log(`  PASS  ${name}`);
    passed++;
}

console.log('erp-p0-locations');

test('validateLocationSplits accepts exact sum and merges duplicate locations', () => {
    const res = validateLocationSplits(10, [
        { location_id: 'loc_a', quantity: 4 },
        { location_id: 'loc_b', quantity: 4 },
        { location_id: 'loc_a', quantity: 2 },
    ]);
    assert.equal(res.valid, true);
    assert.equal(res.normalized.length, 2);
    assert.equal(res.normalized.find((s) => s.location_id === 'loc_a')?.quantity, 6);
    assert.equal(res.normalized.find((s) => s.location_id === 'loc_b')?.quantity, 4);
});

test('validateLocationSplits rejects mismatching totals and negative quantities', () => {
    const mismatch = validateLocationSplits(10, [{ location_id: 'loc_a', quantity: 8 }]);
    assert.equal(mismatch.valid, false);
    const negative = validateLocationSplits(10, [
        { location_id: 'loc_a', quantity: 12 },
        { location_id: 'loc_b', quantity: -2 },
    ]);
    assert.equal(negative.valid, false);
});

test('buildGodownHierarchySummary orders parent before child and computes depth + valuation', () => {
    const locs: InventoryLocation[] = [
        {
            id: 'rack1',
            code: 'RACK-1',
            name: 'Rack 1',
            type: 'warehouse',
            parent_location_id: 'wh1',
            is_active: true,
            is_default: false,
            allow_pos_sales: false,
        },
        {
            id: 'wh1',
            code: 'WH-MAIN',
            name: 'Main Warehouse',
            type: 'warehouse',
            is_active: true,
            is_default: true,
            allow_pos_sales: false,
        },
    ];
    const rows = [
        { location: 'wh1', variant: 'v1', quantity: 10 },
        { location: 'rack1', variant: 'v2', quantity: 3 },
    ];
    const costs = new Map([
        ['v1', { cost: 200, lowThreshold: 5 }],
        ['v2', { cost: 500, lowThreshold: 5 }],
    ]);
    const summary = buildGodownHierarchySummary(locs, rows, costs);
    assert.equal(summary.length, 2);
    assert.equal(summary[0].location.id, 'wh1');
    assert.equal(summary[0].depth, 0);
    assert.equal(summary[0].stockValue, 2000);
    assert.equal(summary[1].location.id, 'rack1');
    assert.equal(summary[1].depth, 1);
    assert.equal(summary[1].parentName, 'Main Warehouse');
    assert.equal(summary[1].lowStockCount, 1);
    assert.equal(summary[1].stockValue, 1500);
});

console.log(`\nerp-p0-locations: ${passed} passed, 0 failed`);
