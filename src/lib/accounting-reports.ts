/**
 * Statutory & Financial Accounting Reports Engine:
 * - GSTR-3B (Table 3.1 Outward Supplies, Table 4 Eligible ITC, Net Tax Payable) & GSTR-2B Vendor ITC
 * - Daybook (Chronological combined ledger of all sales, purchases, notes, payments, expenses)
 * - Profit & Loss Statement (Net Sales, COGS, Gross Profit, Operating Expenses, Net Profit)
 * - TallyPrime XML Export (Vouchers & Stock Item Masters)
 */

import { accountScopeEmail, pb, sanitizeFilter } from './pocketbase';
import { toPaise, toRupees } from './invoice-math';
import { normalizeDateBounds } from './utils';
import { getStoreSettings } from './invoice';

// ===========================================
// TYPES
// ===========================================

export interface Gstr3bTaxBreakdown {
    taxable: number;
    igst: number;
    cgst: number;
    sgst: number;
    cess: number;
    totalTax: number;
}

export interface Gstr2bVendorRow {
    vendorName: string;
    vendorGstin: string;
    billCount: number;
    taxable: number;
    igst: number;
    cgst: number;
    sgst: number;
    totalItc: number;
}

export interface Gstr3bSummary {
    outwardSupplies: Gstr3bTaxBreakdown;
    eligibleItc: Gstr3bTaxBreakdown;
    netTaxPayable: {
        igst: number;
        cgst: number;
        sgst: number;
        cess: number;
        total: number;
    };
    gstr2bVendors: Gstr2bVendorRow[];
}

export interface DaybookRow {
    id: string;
    date: string;
    voucherType: 'Sales' | 'Credit Note' | 'Purchase' | 'Debit Note' | 'Receipt' | 'Payment' | 'Expense';
    voucherNumber: string;
    partyName: string;
    debit: number;
    credit: number;
    notes?: string;
}

export interface ProfitAndLossStatement {
    netSales: number;
    creditNoteReturns: number;
    cogs: number;
    purchaseTotal: number;
    grossProfit: number;
    grossMarginPct: number;
    expensesByCategory: Array<{ category: string; amount: number }>;
    totalOperatingExpenses: number;
    netProfit: number;
    netMarginPct: number;
}

// ===========================================
// PURE ENGINES (IO-FREE FOR TESTS)
// ===========================================

export interface Gstr3bDocInput {
    taxable_value?: number;
    igst_amount?: number;
    cgst_amount?: number;
    sgst_amount?: number;
    cess_amount?: number;
    itc_eligible?: boolean;
    vendor_name?: string;
    vendor_gstin?: string;
}

export function buildGstr3bSummary(params: {
    invoices: Gstr3bDocInput[];
    creditNotes: Gstr3bDocInput[];
    purchaseBills: Gstr3bDocInput[];
    debitNotes: Gstr3bDocInput[];
}): Gstr3bSummary {
    const out = { taxable: 0, igst: 0, cgst: 0, sgst: 0, cess: 0 };
    for (const inv of params.invoices || []) {
        out.taxable += toPaise(inv.taxable_value);
        out.igst += toPaise(inv.igst_amount);
        out.cgst += toPaise(inv.cgst_amount);
        out.sgst += toPaise(inv.sgst_amount);
        out.cess += toPaise(inv.cess_amount);
    }
    for (const cn of params.creditNotes || []) {
        out.taxable -= toPaise(cn.taxable_value);
        out.igst -= toPaise(cn.igst_amount);
        out.cgst -= toPaise(cn.cgst_amount);
        out.sgst -= toPaise(cn.sgst_amount);
        out.cess -= toPaise(cn.cess_amount);
    }

    const itc = { taxable: 0, igst: 0, cgst: 0, sgst: 0, cess: 0 };
    const vendorMap = new Map<string, {
        vendorName: string;
        vendorGstin: string;
        billCount: number;
        taxable: number;
        igst: number;
        cgst: number;
        sgst: number;
    }>();

    for (const pbRow of params.purchaseBills || []) {
        if (pbRow.itc_eligible === false) continue;
        const tx = toPaise(pbRow.taxable_value);
        const ig = toPaise(pbRow.igst_amount);
        const cg = toPaise(pbRow.cgst_amount);
        const sg = toPaise(pbRow.sgst_amount);
        const cs = toPaise(pbRow.cess_amount);
        itc.taxable += tx;
        itc.igst += ig;
        itc.cgst += cg;
        itc.sgst += sg;
        itc.cess += cs;

        const key = (pbRow.vendor_gstin || pbRow.vendor_name || 'Unregistered').trim();
        const existing = vendorMap.get(key) || {
            vendorName: pbRow.vendor_name || 'Vendor',
            vendorGstin: pbRow.vendor_gstin || 'URP',
            billCount: 0,
            taxable: 0,
            igst: 0,
            cgst: 0,
            sgst: 0,
        };
        existing.billCount += 1;
        existing.taxable += tx;
        existing.igst += ig;
        existing.cgst += cg;
        existing.sgst += sg;
        vendorMap.set(key, existing);
    }

    for (const dn of params.debitNotes || []) {
        itc.taxable -= toPaise(dn.taxable_value);
        itc.igst -= toPaise(dn.igst_amount);
        itc.cgst -= toPaise(dn.cgst_amount);
        itc.sgst -= toPaise(dn.sgst_amount);
        itc.cess -= toPaise(dn.cess_amount);
    }

    const netIgst = Math.max(0, out.igst - itc.igst);
    const netCgst = Math.max(0, out.cgst - itc.cgst);
    const netSgst = Math.max(0, out.sgst - itc.sgst);
    const netCess = Math.max(0, out.cess - itc.cess);

    return {
        outwardSupplies: {
            taxable: toRupees(out.taxable),
            igst: toRupees(out.igst),
            cgst: toRupees(out.cgst),
            sgst: toRupees(out.sgst),
            cess: toRupees(out.cess),
            totalTax: toRupees(out.igst + out.cgst + out.sgst + out.cess),
        },
        eligibleItc: {
            taxable: toRupees(itc.taxable),
            igst: toRupees(itc.igst),
            cgst: toRupees(itc.cgst),
            sgst: toRupees(itc.sgst),
            cess: toRupees(itc.cess),
            totalTax: toRupees(itc.igst + itc.cgst + itc.sgst + itc.cess),
        },
        netTaxPayable: {
            igst: toRupees(netIgst),
            cgst: toRupees(netCgst),
            sgst: toRupees(netSgst),
            cess: toRupees(netCess),
            total: toRupees(netIgst + netCgst + netSgst + netCess),
        },
        gstr2bVendors: Array.from(vendorMap.values()).map((v) => ({
            vendorName: v.vendorName,
            vendorGstin: v.vendorGstin,
            billCount: v.billCount,
            taxable: toRupees(v.taxable),
            igst: toRupees(v.igst),
            cgst: toRupees(v.cgst),
            sgst: toRupees(v.sgst),
            totalItc: toRupees(v.igst + v.cgst + v.sgst),
        })),
    };
}

export function buildProfitAndLossStatement(params: {
    salesRevenue: number;
    creditNoteReturns: number;
    cogs: number;
    purchaseTotal: number;
    expensesByCategory: Array<{ category: string; amount: number }>;
}): ProfitAndLossStatement {
    const netSalesPaise = Math.max(0, toPaise(params.salesRevenue) - toPaise(params.creditNoteReturns));
    const cogsPaise = Math.max(0, toPaise(params.cogs));
    const grossProfitPaise = netSalesPaise - cogsPaise;

    let expPaise = 0;
    const catList = (params.expensesByCategory || []).map((c) => {
        const p = Math.max(0, toPaise(c.amount));
        expPaise += p;
        return { category: c.category || 'General', amount: toRupees(p) };
    });

    const netProfitPaise = grossProfitPaise - expPaise;
    const netSales = toRupees(netSalesPaise);
    const grossProfit = toRupees(grossProfitPaise);
    const netProfit = toRupees(netProfitPaise);

    return {
        netSales,
        creditNoteReturns: toRupees(toPaise(params.creditNoteReturns)),
        cogs: toRupees(cogsPaise),
        purchaseTotal: toRupees(toPaise(params.purchaseTotal)),
        grossProfit,
        grossMarginPct: netSales > 0 ? Math.round((grossProfit / netSales) * 10000) / 100 : 0,
        expensesByCategory: catList,
        totalOperatingExpenses: toRupees(expPaise),
        netProfit,
        netMarginPct: netSales > 0 ? Math.round((netProfit / netSales) * 10000) / 100 : 0,
    };
}

export function escapeXml(value: string | number | null | undefined): string {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');
}

function tallyDate(iso: string): string {
    const clean = String(iso || '').slice(0, 10).replace(/-/g, '');
    return /^\d{8}$/.test(clean) ? clean : '20260101';
}

export function generateTallyVouchersXml(params: {
    companyName: string;
    vouchers: Array<{
        date: string;
        type: 'Sales' | 'Purchase' | 'Credit Note' | 'Debit Note' | 'Payment' | 'Receipt';
        number: string;
        partyName: string;
        ledgerName: string;
        amount: number;
        narration?: string;
    }>;
}): string {
    const company = escapeXml(params.companyName || 'Luminila Store');
    const messages = (params.vouchers || [])
        .map((v) => {
            const amt = Math.max(0, Number(v.amount) || 0).toFixed(2);
            const dt = tallyDate(v.date);
            const vType = escapeXml(v.type);
            const vNum = escapeXml(v.number);
            const party = escapeXml(v.partyName || 'Cash');
            const ledger = escapeXml(v.ledgerName || v.type);
            const narration = escapeXml(v.narration || `${v.type} ${v.number}`);
            const isOutwardOrReceipt = v.type === 'Sales' || v.type === 'Debit Note' || v.type === 'Receipt';

            return `      <TALLYMESSAGE xmlns:UDF="TallyUDF">
        <VOUCHER VCHTYPE="${vType}" ACTION="Create">
          <DATE>${dt}</DATE>
          <VOUCHERTYPENAME>${vType}</VOUCHERTYPENAME>
          <VOUCHERNUMBER>${vNum}</VOUCHERNUMBER>
          <PARTYLEDGERNAME>${party}</PARTYLEDGERNAME>
          <NARRATION>${narration}</NARRATION>
          <ALLLEDGERENTRIES.LIST>
            <LEDGERNAME>${party}</LEDGERNAME>
            <ISDEEMEDPOSITIVE>${isOutwardOrReceipt ? 'Yes' : 'No'}</ISDEEMEDPOSITIVE>
            <AMOUNT>${isOutwardOrReceipt ? `-${amt}` : amt}</AMOUNT>
          </ALLLEDGERENTRIES.LIST>
          <ALLLEDGERENTRIES.LIST>
            <LEDGERNAME>${ledger}</LEDGERNAME>
            <ISDEEMEDPOSITIVE>${isOutwardOrReceipt ? 'No' : 'Yes'}</ISDEEMEDPOSITIVE>
            <AMOUNT>${isOutwardOrReceipt ? amt : `-${amt}`}</AMOUNT>
          </ALLLEDGERENTRIES.LIST>
        </VOUCHER>
      </TALLYMESSAGE>`;
        })
        .join('\n');

    return `<?xml version="1.0" encoding="UTF-8"?>
<ENVELOPE>
  <HEADER>
    <TALLYREQUEST>Import Data</TALLYREQUEST>
  </HEADER>
  <BODY>
    <IMPORTDATA>
      <REQUESTDESC>
        <REPORTNAME>Vouchers</REPORTNAME>
        <STATICVARIABLES>
          <SVCURRENTCOMPANY>${company}</SVCURRENTCOMPANY>
        </STATICVARIABLES>
      </REQUESTDESC>
      <REQUESTDATA>
${messages}
      </REQUESTDATA>
    </IMPORTDATA>
  </BODY>
</ENVELOPE>`;
}

export function generateTallyStockMastersXml(params: {
    companyName: string;
    products: Array<{ name: string; sku: string; baseUnit?: string; openingBalance?: number; rate?: number }>;
}): string {
    const company = escapeXml(params.companyName || 'Luminila Store');
    const items = (params.products || [])
        .map((p) => {
            const name = escapeXml(`${p.name} (${p.sku})`);
            const unit = escapeXml(p.baseUnit || 'PCS');
            const qty = Math.max(0, Number(p.openingBalance) || 0);
            const rate = Math.max(0, Number(p.rate) || 0).toFixed(2);
            return `      <TALLYMESSAGE xmlns:UDF="TallyUDF">
        <STOCKITEM NAME="${name}" ACTION="Create">
          <NAME>${name}</NAME>
          <BASEUNITS>${unit}</BASEUNITS>
          <OPENINGBALANCE>${qty} ${unit}</OPENINGBALANCE>
          <OPENINGRATE>${rate}/${unit}</OPENINGRATE>
        </STOCKITEM>
      </TALLYMESSAGE>`;
        })
        .join('\n');

    return `<?xml version="1.0" encoding="UTF-8"?>
<ENVELOPE>
  <HEADER>
    <TALLYREQUEST>Import Data</TALLYREQUEST>
  </HEADER>
  <BODY>
    <IMPORTDATA>
      <REQUESTDESC>
        <REPORTNAME>All Masters</REPORTNAME>
        <STATICVARIABLES>
          <SVCURRENTCOMPANY>${company}</SVCURRENTCOMPANY>
        </STATICVARIABLES>
      </REQUESTDESC>
      <REQUESTDATA>
${items}
      </REQUESTDATA>
    </IMPORTDATA>
  </BODY>
</ENVELOPE>`;
}

// ===========================================
// POCKETBASE LOADERS (DUAL-LAYER TENANT SCOPED)
// ===========================================

function tenantScope(): string {
    const email = String(accountScopeEmail() || '').trim().toLowerCase();
    if (!email) throw new Error('No tenant selected.');
    return email;
}

export async function getGstr3bReport(startDate: string, endDate: string): Promise<Gstr3bSummary> {
    const email = tenantScope();
    const bounds = normalizeDateBounds(startDate, endDate);
    const start = bounds.start || startDate;
    const end = bounds.end || endDate;
    const clause = `account_email = "${sanitizeFilter(email)}"`;

    const [allInv, allBills, allDn] = await Promise.all([
        pb.collection('invoices').getFullList<{
            invoice_type?: string;
            invoice_date?: string;
            status?: string;
            taxable_value?: number;
            igst_amount?: number;
            cgst_amount?: number;
            sgst_amount?: number;
            cess_amount?: number;
            account_email?: string;
            created?: string;
        }>({ filter: `${clause} && invoice_date >= "${start}" && invoice_date <= "${end}"` }).catch(() => []),
        pb.collection('purchase_bills').getFullList<Gstr3bDocInput & { status?: string; bill_date?: string; account_email?: string }>({
            filter: `${clause} && bill_date >= "${start.slice(0, 10)}" && bill_date <= "${end.slice(0, 10)}"`,
        }).catch(() => []),
        pb.collection('debit_notes').getFullList<Gstr3bDocInput & { status?: string; debit_note_date?: string; account_email?: string }>({
            filter: `${clause} && debit_note_date >= "${start.slice(0, 10)}" && debit_note_date <= "${end.slice(0, 10)}"`,
        }).catch(() => []),
    ]);

    const ownedInv = allInv.filter((i) => (!i.account_email || i.account_email.toLowerCase() === email) && i.status !== 'cancelled');
    const invoices = ownedInv.filter((i) => i.invoice_type !== 'credit_note' && i.invoice_type !== 'debit_note');
    const creditNotes = ownedInv.filter((i) => i.invoice_type === 'credit_note');
    const purchaseBills = allBills.filter((b) => (!b.account_email || b.account_email.toLowerCase() === email) && b.status !== 'cancelled');
    const debitNotes = allDn.filter((d) => (!d.account_email || d.account_email.toLowerCase() === email) && d.status !== 'cancelled');

    return buildGstr3bSummary({ invoices, creditNotes, purchaseBills, debitNotes });
}

export async function getDaybookReport(startDate: string, endDate: string): Promise<DaybookRow[]> {
    const email = tenantScope();
    const bounds = normalizeDateBounds(startDate, endDate);
    const start = bounds.start || startDate;
    const end = bounds.end || endDate;
    const clause = `account_email = "${sanitizeFilter(email)}"`;
    const s10 = start.slice(0, 10);
    const e10 = end.slice(0, 10);

    const [invoices, bills, debitNotes, expenses] = await Promise.all([
        pb.collection('invoices').getFullList<{
            id: string;
            invoice_number?: string;
            invoice_date?: string;
            invoice_type?: string;
            buyer_name?: string;
            grand_total?: number;
            status?: string;
            account_email?: string;
        }>({ filter: `${clause} && invoice_date >= "${start}" && invoice_date <= "${end}"` }).catch(() => []),
        pb.collection('purchase_bills').getFullList<{
            id: string;
            bill_number?: string;
            bill_date?: string;
            vendor_name?: string;
            grand_total?: number;
            status?: string;
            account_email?: string;
        }>({ filter: `${clause} && bill_date >= "${s10}" && bill_date <= "${e10}"` }).catch(() => []),
        pb.collection('debit_notes').getFullList<{
            id: string;
            debit_note_number?: string;
            debit_note_date?: string;
            vendor_name?: string;
            grand_total?: number;
            status?: string;
            account_email?: string;
        }>({ filter: `${clause} && debit_note_date >= "${s10}" && debit_note_date <= "${e10}"` }).catch(() => []),
        pb.collection('expenses').getFullList<{
            id: string;
            expense_number?: string;
            expense_date?: string;
            description?: string;
            amount?: number;
            account_email?: string;
        }>({ filter: `${clause} && expense_date >= "${s10}" && expense_date <= "${e10}"` }).catch(() => []),
    ]);

    const rows: DaybookRow[] = [];

    for (const inv of invoices) {
        if (inv.account_email && inv.account_email.toLowerCase() !== email) continue;
        if (inv.status === 'cancelled') continue;
        const isCn = inv.invoice_type === 'credit_note';
        rows.push({
            id: inv.id,
            date: (inv.invoice_date || '').slice(0, 10),
            voucherType: isCn ? 'Credit Note' : 'Sales',
            voucherNumber: inv.invoice_number || inv.id,
            partyName: inv.buyer_name || 'Walk-in',
            debit: isCn ? 0 : Number(inv.grand_total || 0),
            credit: isCn ? Number(inv.grand_total || 0) : 0,
        });
    }

    for (const b of bills) {
        if (b.account_email && b.account_email.toLowerCase() !== email) continue;
        if (b.status === 'cancelled') continue;
        rows.push({
            id: b.id,
            date: (b.bill_date || '').slice(0, 10),
            voucherType: 'Purchase',
            voucherNumber: b.bill_number || b.id,
            partyName: b.vendor_name || 'Vendor',
            debit: 0,
            credit: Number(b.grand_total || 0),
        });
    }

    for (const dn of debitNotes) {
        if (dn.account_email && dn.account_email.toLowerCase() !== email) continue;
        if (dn.status === 'cancelled') continue;
        rows.push({
            id: dn.id,
            date: (dn.debit_note_date || '').slice(0, 10),
            voucherType: 'Debit Note',
            voucherNumber: dn.debit_note_number || dn.id,
            partyName: dn.vendor_name || 'Vendor',
            debit: Number(dn.grand_total || 0),
            credit: 0,
        });
    }

    for (const ex of expenses) {
        if (ex.account_email && ex.account_email.toLowerCase() !== email) continue;
        rows.push({
            id: ex.id,
            date: (ex.expense_date || '').slice(0, 10),
            voucherType: 'Expense',
            voucherNumber: ex.expense_number || ex.id.slice(0, 8),
            partyName: ex.description || 'Expense',
            debit: 0,
            credit: Number(ex.amount || 0),
        });
    }

    return rows.sort((a, b) => b.date.localeCompare(a.date) || a.voucherNumber.localeCompare(b.voucherNumber));
}

export async function getProfitAndLossReport(startDate: string, endDate: string): Promise<ProfitAndLossStatement> {
    const email = tenantScope();
    const bounds = normalizeDateBounds(startDate, endDate);
    const start = bounds.start || startDate;
    const end = bounds.end || endDate;
    const clause = `account_email = "${sanitizeFilter(email)}"`;
    const s10 = start.slice(0, 10);
    const e10 = end.slice(0, 10);

    const [invoices, saleItems, bills, expenses] = await Promise.all([
        pb.collection('invoices').getFullList<{
            invoice_type?: string;
            taxable_value?: number;
            status?: string;
            account_email?: string;
        }>({ filter: `${clause} && invoice_date >= "${start}" && invoice_date <= "${end}"` }).catch(() => []),
        pb.collection('sale_items').getFullList<{
            quantity: number;
            unit_cost?: number;
            account_email?: string;
            created?: string;
        }>({ filter: `${clause} && created >= "${start}" && created <= "${end}"` }).catch(() => []),
        pb.collection('purchase_bills').getFullList<{
            taxable_value?: number;
            status?: string;
            account_email?: string;
        }>({ filter: `${clause} && bill_date >= "${s10}" && bill_date <= "${e10}"` }).catch(() => []),
        pb.collection('expenses').getFullList<{
            amount?: number;
            category?: string;
            account_email?: string;
            expand?: { category?: { name?: string } };
        }>({ filter: `${clause} && expense_date >= "${s10}" && expense_date <= "${e10}"`, expand: 'category' }).catch(() => []),
    ]);

    let salesRevenue = 0;
    let creditNoteReturns = 0;
    for (const inv of invoices) {
        if (inv.account_email && inv.account_email.toLowerCase() !== email) continue;
        if (inv.status === 'cancelled') continue;
        if (inv.invoice_type === 'credit_note') {
            creditNoteReturns += Number(inv.taxable_value || 0);
        } else if (inv.invoice_type !== 'debit_note') {
            salesRevenue += Number(inv.taxable_value || 0);
        }
    }

    let cogs = 0;
    for (const si of saleItems) {
        if (si.account_email && si.account_email.toLowerCase() !== email) continue;
        cogs += (Number(si.quantity) || 0) * (Number(si.unit_cost) || 0);
    }

    let purchaseTotal = 0;
    for (const b of bills) {
        if (b.account_email && b.account_email.toLowerCase() !== email) continue;
        if (b.status === 'cancelled') continue;
        purchaseTotal += Number(b.taxable_value || 0);
    }

    const expMap = new Map<string, number>();
    for (const ex of expenses) {
        if (ex.account_email && ex.account_email.toLowerCase() !== email) continue;
        const cat = ex.expand?.category?.name || 'Operating Expense';
        expMap.set(cat, (expMap.get(cat) || 0) + Number(ex.amount || 0));
    }

    return buildProfitAndLossStatement({
        salesRevenue,
        creditNoteReturns,
        cogs,
        purchaseTotal,
        expensesByCategory: Array.from(expMap.entries()).map(([category, amount]) => ({ category, amount })),
    });
}

export async function exportTallyXmlBundle(
    startDate: string,
    endDate: string
): Promise<{ vouchersXml: string; stockMastersXml: string }> {
    const email = tenantScope();
    const [settings, daybook, variants] = await Promise.all([
        getStoreSettings().catch(() => null),
        getDaybookReport(startDate, endDate),
        pb.collection('product_variants').getFullList<{
            variant_name?: string;
            stock_level?: number;
            account_email?: string;
            expand?: { product?: { name?: string; sku?: string; base_unit?: string; cost_price?: number; is_active?: boolean } };
        }>({
            filter: `product.is_active = true && account_email = "${sanitizeFilter(email)}"`,
            expand: 'product',
        }).catch(() => []),
    ]);

    const companyName = settings?.store_name || 'Luminila Store';
    const vouchersXml = generateTallyVouchersXml({
        companyName,
        vouchers: daybook
            .filter((d) => d.voucherType !== 'Expense')
            .map((d) => ({
                date: d.date,
                type: d.voucherType as 'Sales' | 'Purchase' | 'Credit Note' | 'Debit Note',
                number: d.voucherNumber,
                partyName: d.partyName,
                ledgerName:
                    d.voucherType === 'Sales'
                        ? 'Sales Account'
                        : d.voucherType === 'Purchase'
                        ? 'Purchase Account'
                        : d.voucherType,
                amount: d.debit > 0 ? d.debit : d.credit,
            })),
    });

    const stockMastersXml = generateTallyStockMastersXml({
        companyName,
        products: variants
            .filter((v) => !v.account_email || v.account_email.toLowerCase() === email)
            .map((v) => ({
                name: v.expand?.product?.name ? `${v.expand.product.name} - ${v.variant_name}` : (v.variant_name || 'Item'),
                sku: v.expand?.product?.sku || '',
                baseUnit: v.expand?.product?.base_unit || 'PCS',
                openingBalance: Number(v.stock_level || 0),
                rate: Number(v.expand?.product?.cost_price || 0),
            })),
    });

    return { vouchersXml, stockMastersXml };
}
