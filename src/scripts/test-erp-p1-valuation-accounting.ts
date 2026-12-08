import assert from 'node:assert/strict';
import { consumeCostLayers, computeStockValuationByMethod, type CostLayer } from '../lib/valuation';
import {
    buildGstr3bSummary,
    buildProfitAndLossStatement,
    generateTallyVouchersXml,
} from '../lib/accounting-reports';

let passed = 0;
function test(name: string, fn: () => void) {
    fn();
    console.log(`  PASS  ${name}`);
    passed++;
}

console.log('erp-p1-valuation-accounting');

test('consumeCostLayers handles FIFO and LIFO ordering in paise', () => {
    const layers: CostLayer[] = [
        { id: 'l1', receiptDate: '2026-01-01', quantityRemaining: 5, unitCost: 100 },
        { id: 'l2', receiptDate: '2026-02-01', quantityRemaining: 5, unitCost: 200 },
    ];
    const fifo = consumeCostLayers(layers, 7, 'fifo');
    assert.equal(fifo.consumedQty, 7);
    assert.equal(fifo.cogs, 900); // 5*100 + 2*200

    const lifo = consumeCostLayers(layers, 7, 'lifo');
    assert.equal(lifo.consumedQty, 7);
    assert.equal(lifo.cogs, 1200); // 5*200 + 2*100

    const val = computeStockValuationByMethod({
        method: 'fifo',
        layers: fifo.remainingLayers,
        currentQty: 3,
        weightedAvgCost: 150,
    });
    assert.equal(val.stockValue, 600);
    assert.equal(val.unitCost, 200);
});

test('buildGstr3bSummary nets credit/debit notes and computes net payable + 2B vendors', () => {
    const summary = buildGstr3bSummary({
        invoices: [{ taxable_value: 10000, cgst_amount: 150, sgst_amount: 150, igst_amount: 0 }],
        creditNotes: [{ taxable_value: 2000, cgst_amount: 30, sgst_amount: 30, igst_amount: 0 }],
        purchaseBills: [
            {
                taxable_value: 4000,
                cgst_amount: 60,
                sgst_amount: 60,
                igst_amount: 0,
                itc_eligible: true,
                vendor_name: 'ABC Jewels',
                vendor_gstin: '27ABCDE1234F1Z5',
            },
            {
                taxable_value: 1000,
                cgst_amount: 15,
                sgst_amount: 15,
                igst_amount: 0,
                itc_eligible: false,
                vendor_name: 'Ineligible Vendor',
            },
        ],
        debitNotes: [{ taxable_value: 1000, cgst_amount: 15, sgst_amount: 15, igst_amount: 0 }],
    });
    assert.equal(summary.outwardSupplies.taxable, 8000);
    assert.equal(summary.outwardSupplies.totalTax, 240);
    assert.equal(summary.eligibleItc.totalTax, 90); // (60+60) - (15+15)
    assert.equal(summary.netTaxPayable.total, 150);
    assert.equal(summary.gstr2bVendors.length, 1);
    assert.equal(summary.gstr2bVendors[0].vendorName, 'ABC Jewels');
});

test('buildProfitAndLossStatement and generateTallyVouchersXml produce valid outputs', () => {
    const pnl = buildProfitAndLossStatement({
        salesRevenue: 50000,
        creditNoteReturns: 5000,
        cogs: 20000,
        purchaseTotal: 25000,
        expensesByCategory: [{ category: 'Rent', amount: 10000 }],
    });
    assert.equal(pnl.netSales, 45000);
    assert.equal(pnl.grossProfit, 25000);
    assert.equal(pnl.netProfit, 15000);

    const xml = generateTallyVouchersXml({
        companyName: 'Luminila & Sons',
        vouchers: [
            {
                date: '2026-06-15',
                type: 'Sales',
                number: 'INV/2627/00001',
                partyName: 'A & B Jewellers',
                ledgerName: 'Sales Account',
                amount: 1030,
            },
        ],
    });
    assert.ok(xml.includes('<ENVELOPE>'));
    assert.ok(xml.includes('Luminila &amp; Sons'));
    assert.ok(xml.includes('A &amp; B Jewellers'));
    assert.ok(xml.includes('<DATE>20260615</DATE>'));
});

console.log(`\nerp-p1-valuation-accounting: ${passed} passed, 0 failed`);
