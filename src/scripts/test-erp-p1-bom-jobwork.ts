import assert from 'node:assert/strict';
import {
    computeBomRunPlan,
    computeKarigarWipSummary,
    type BomTemplate,
    type JobWorkOrder,
} from '../lib/bom-manufacturing';

let passed = 0;
function test(name: string, fn: () => void) {
    fn();
    console.log(`  PASS  ${name}`);
    passed++;
}

console.log('erp-p1-bom-jobwork');

test('computeBomRunPlan scales components, overhead, and unit cost accurately', () => {
    const bom: BomTemplate = {
        name: 'Kundan Necklace Set',
        finished_variant: 'var_fin_1',
        output_quantity: 2,
        overhead_cost: 100,
        is_active: true,
        components: [
            { variant_id: 'var_base', name: 'Brass Base', quantity_per_batch: 2, unit_cost: 150 },
            { variant_id: 'var_stone', name: 'Kundan Stones', quantity_per_batch: 10, unit_cost: 20 },
        ],
    };
    const plan = computeBomRunPlan(bom, 3, 50);
    assert.equal(plan.totalOutputQty, 6);
    assert.equal(plan.rawMaterialsCost, 1500);
    assert.equal(plan.overheadCost, 350);
    assert.equal(plan.totalProductionCost, 1850);
    assert.equal(plan.finishedUnitCost, 308.33);
});

test('computeKarigarWipSummary aggregates open job-work orders and ignores completed ones', () => {
    const orders: JobWorkOrder[] = [
        {
            karigar_name: 'Ramesh Karigar',
            issue_date: '2026-06-01',
            status: 'issued',
            issued_materials: [{ variant_id: 'v1', name: 'Chain', quantity: 10, unit_cost: 200 }],
            received_goods: [],
            job_charges: 0,
        },
        {
            karigar_name: 'Ramesh Karigar',
            issue_date: '2026-06-05',
            status: 'partial_received',
            issued_materials: [{ variant_id: 'v2', name: 'Clasp', quantity: 5, unit_cost: 100 }],
            received_goods: [{ variant_id: 'v3', name: 'Bracelet', quantity: 2, received_date: '2026-06-07' }],
            job_charges: 300,
        },
        {
            karigar_name: 'Ramesh Karigar',
            issue_date: '2026-05-01',
            status: 'completed',
            issued_materials: [{ variant_id: 'v1', name: 'Chain', quantity: 50, unit_cost: 200 }],
            received_goods: [],
            job_charges: 1000,
        },
    ];
    const wip = computeKarigarWipSummary(orders);
    assert.equal(wip.length, 1);
    assert.equal(wip[0].openOrdersCount, 2);
    assert.equal(wip[0].issuedUnits, 15);
    assert.equal(wip[0].issuedValue, 2500);
    assert.equal(wip[0].receivedUnits, 2);
    assert.equal(wip[0].jobCharges, 300);
});

console.log(`\nerp-p1-bom-jobwork: ${passed} passed, 0 failed`);
