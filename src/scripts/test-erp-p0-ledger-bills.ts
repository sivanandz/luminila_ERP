import assert from 'node:assert/strict';
import { buildPartyLedger } from '../lib/party-ledger';
import { computePurchaseTaxTotals } from '../lib/purchase-bills';

let passed = 0;
function test(name: string, fn: () => void) {
    fn();
    console.log(`  PASS  ${name}`);
    passed++;
}

console.log('erp-p0-ledger-bills');

test('buildPartyLedger computes customer running Dr/Cr balance and ageing buckets', () => {
    const ledger = buildPartyLedger({
        partyType: 'customer',
        openingBalance: 1000,
        asOfDate: '2026-06-30',
        entries: [
            {
                id: 'inv1',
                date: '2026-03-01',
                dueDate: '2026-03-15',
                docType: 'invoice',
                docNumber: 'INV-001',
                description: 'Sales Invoice',
                debit: 5000,
                credit: 0,
                outstandingAmount: 2000, // 107 days overdue -> 90+
            },
            {
                id: 'pay1',
                date: '2026-04-01',
                docType: 'payment_in',
                docNumber: 'UTR-1',
                description: 'Part Payment',
                debit: 0,
                credit: 3000,
            },
            {
                id: 'inv2',
                date: '2026-06-10',
                dueDate: '2026-06-20',
                docType: 'invoice',
                docNumber: 'INV-002',
                description: 'Sales Invoice',
                debit: 1500,
                credit: 0,
                outstandingAmount: 1500, // 10 days overdue -> 1-30
            },
        ],
    });
    assert.equal(ledger.openingBalance, 1000);
    assert.equal(ledger.totalDebit, 6500);
    assert.equal(ledger.totalCredit, 3000);
    assert.equal(ledger.closingBalance, 4500);
    assert.equal(ledger.closingSide, 'Dr');
    assert.equal(ledger.ageing.days_90_plus, 2000);
    assert.equal(ledger.ageing.days_1_30, 1500);
    assert.equal(ledger.ageing.total_outstanding, 3500);
});

test('buildPartyLedger computes vendor Cr payable balance with debit note & payment', () => {
    const ledger = buildPartyLedger({
        partyType: 'vendor',
        openingBalance: 0,
        asOfDate: '2026-06-30',
        entries: [
            {
                id: 'pb1',
                date: '2026-06-01',
                dueDate: '2026-06-15',
                docType: 'purchase_bill',
                docNumber: 'PB-001',
                description: 'Purchase Bill',
                debit: 0,
                credit: 10000,
                outstandingAmount: 4000,
            },
            {
                id: 'dn1',
                date: '2026-06-05',
                docType: 'debit_note',
                docNumber: 'DN-001',
                description: 'Return',
                debit: 2000,
                credit: 0,
            },
            {
                id: 'vp1',
                date: '2026-06-10',
                docType: 'payment_out',
                docNumber: 'NEFT-1',
                description: 'Payment',
                debit: 4000,
                credit: 0,
            },
        ],
    });
    assert.equal(ledger.closingBalance, 4000);
    assert.equal(ledger.closingSide, 'Cr');
    assert.equal(ledger.ageing.days_1_30, 4000);
});

test('computePurchaseTaxTotals splits CGST+SGST intra-state and IGST inter-state in paise', () => {
    const intra = computePurchaseTaxTotals(
        [{ description: 'Necklace', billed_quantity: 2, unit_price: 500, gst_rate: 3 }],
        '27',
        '27'
    );
    assert.equal(intra.taxable_value, 1000);
    assert.equal(intra.cgst_amount, 15);
    assert.equal(intra.sgst_amount, 15);
    assert.equal(intra.igst_amount, 0);
    assert.equal(intra.grand_total, 1030);

    const inter = computePurchaseTaxTotals(
        [{ description: 'Necklace', billed_quantity: 2, unit_price: 500, gst_rate: 3 }],
        '27',
        '29'
    );
    assert.equal(inter.cgst_amount, 0);
    assert.equal(inter.sgst_amount, 0);
    assert.equal(inter.igst_amount, 30);
    assert.equal(inter.grand_total, 1030);
});

console.log(`\nerp-p0-ledger-bills: ${passed} passed, 0 failed`);
