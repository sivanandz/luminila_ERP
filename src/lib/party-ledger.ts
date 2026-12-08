/**
 * Party Financial Ledger, Bill-Wise Ageing & WhatsApp Due Reminder Builder
 *
 * Derived dynamically from billing documents + opening balance:
 * - Customer: Regular Invoices (Dr) vs Credit Notes (Cr) + Invoice Payments (Cr)
 * - Vendor: Purchase Bills (Cr) vs Debit Notes (Dr) + Vendor Payments (Dr)
 */

import { accountScopeEmail, pb, sanitizeFilter } from './pocketbase';
import { toPaise, toRupees } from './invoice-math';
import type { StoreSettings } from './invoice';

export type LedgerPartyType = 'customer' | 'vendor';

export interface LedgerEntryInput {
    id: string;
    date: string;
    dueDate?: string;
    docType: 'invoice' | 'payment_in' | 'credit_note' | 'purchase_bill' | 'payment_out' | 'debit_note';
    docNumber: string;
    description: string;
    debit: number;
    credit: number;
    /** Unpaid portion of this bill (used for bill-wise ageing). */
    outstandingAmount?: number;
}

export interface LedgerRow extends LedgerEntryInput {
    runningBalance: number;
    balanceSide: 'Dr' | 'Cr' | 'Nil';
}

export interface AgeingBuckets {
    current: number;
    days_1_30: number;
    days_31_60: number;
    days_61_90: number;
    days_90_plus: number;
    total_outstanding: number;
}

export interface PartyLedgerSummary {
    partyType: LedgerPartyType;
    openingBalance: number;
    totalDebit: number;
    totalCredit: number;
    closingBalance: number;
    closingSide: 'Dr' | 'Cr' | 'Nil';
    overdueAmount: number;
    ageing: AgeingBuckets;
    rows: LedgerRow[];
}

/**
 * Pure, IO-free ledger & ageing engine.
 * For customers: positive balance = Receivable (Dr).
 * For vendors: positive balance = Payable (Cr).
 */
export function buildPartyLedger(params: {
    partyType: LedgerPartyType;
    openingBalance?: number;
    entries: LedgerEntryInput[];
    asOfDate?: string;
}): PartyLedgerSummary {
    const openingPaise = toPaise(params.openingBalance || 0);
    const asOfMs = Date.parse(params.asOfDate || new Date().toISOString().split('T')[0]);

    const sorted = [...(params.entries || [])].sort((a, b) => {
        const da = Date.parse(a.date || '') || 0;
        const db = Date.parse(b.date || '') || 0;
        return da - db || a.docNumber.localeCompare(b.docNumber);
    });

    // Track net balance in the party's natural direction:
    // Customer natural = Dr (+), Vendor natural = Cr (+)
    let runningPaise = openingPaise;
    let totalDebitPaise = 0;
    let totalCreditPaise = 0;

    const rows: LedgerRow[] = sorted.map((entry) => {
        const dr = Math.max(0, toPaise(entry.debit));
        const cr = Math.max(0, toPaise(entry.credit));
        totalDebitPaise += dr;
        totalCreditPaise += cr;

        if (params.partyType === 'customer') {
            runningPaise += dr - cr;
        } else {
            runningPaise += cr - dr;
        }

        const absVal = toRupees(Math.abs(runningPaise));
        const side: 'Dr' | 'Cr' | 'Nil' =
            runningPaise === 0
                ? 'Nil'
                : params.partyType === 'customer'
                ? runningPaise > 0 ? 'Dr' : 'Cr'
                : runningPaise > 0 ? 'Cr' : 'Dr';

        return {
            ...entry,
            debit: toRupees(dr),
            credit: toRupees(cr),
            runningBalance: absVal,
            balanceSide: side,
        };
    });

    // Bill-wise ageing
    const bucketsPaise = {
        current: 0,
        days_1_30: 0,
        days_31_60: 0,
        days_61_90: 0,
        days_90_plus: 0,
    };
    let overduePaise = 0;

    for (const entry of sorted) {
        const outPaise = Math.max(0, toPaise(entry.outstandingAmount || 0));
        if (outPaise <= 0) continue;

        const refDateStr = entry.dueDate || entry.date;
        const refMs = Date.parse(refDateStr || '');
        if (!Number.isFinite(refMs) || !Number.isFinite(asOfMs)) {
            bucketsPaise.current += outPaise;
            continue;
        }
        const daysPast = Math.floor((asOfMs - refMs) / 86400000);
        if (daysPast <= 0) {
            bucketsPaise.current += outPaise;
        } else if (daysPast <= 30) {
            bucketsPaise.days_1_30 += outPaise;
            overduePaise += outPaise;
        } else if (daysPast <= 60) {
            bucketsPaise.days_31_60 += outPaise;
            overduePaise += outPaise;
        } else if (daysPast <= 90) {
            bucketsPaise.days_61_90 += outPaise;
            overduePaise += outPaise;
        } else {
            bucketsPaise.days_90_plus += outPaise;
            overduePaise += outPaise;
        }
    }

    const totalOutPaise =
        bucketsPaise.current +
        bucketsPaise.days_1_30 +
        bucketsPaise.days_31_60 +
        bucketsPaise.days_61_90 +
        bucketsPaise.days_90_plus;

    const closingSide: 'Dr' | 'Cr' | 'Nil' =
        runningPaise === 0
            ? 'Nil'
            : params.partyType === 'customer'
            ? runningPaise > 0 ? 'Dr' : 'Cr'
            : runningPaise > 0 ? 'Cr' : 'Dr';

    return {
        partyType: params.partyType,
        openingBalance: toRupees(openingPaise),
        totalDebit: toRupees(totalDebitPaise),
        totalCredit: toRupees(totalCreditPaise),
        closingBalance: toRupees(Math.abs(runningPaise)),
        closingSide,
        overdueAmount: toRupees(overduePaise),
        ageing: {
            current: toRupees(bucketsPaise.current),
            days_1_30: toRupees(bucketsPaise.days_1_30),
            days_31_60: toRupees(bucketsPaise.days_31_60),
            days_61_90: toRupees(bucketsPaise.days_61_90),
            days_90_plus: toRupees(bucketsPaise.days_90_plus),
            total_outstanding: toRupees(totalOutPaise),
        },
        rows,
    };
}

/**
 * Editable WhatsApp payment reminder message (never auto-sent).
 */
export function buildWhatsAppDueReminderMessage(params: {
    partyName: string;
    storeName: string;
    closingBalance: number;
    overdueBills?: Array<{ docNumber: string; outstanding: number; dueDate?: string }>;
    upiId?: string;
}): string {
    const lines = [
        `Namaste ${params.partyName},`,
        `This is a gentle payment reminder from ${params.storeName}.`,
        ``,
        `Total Balance Due: ₹${params.closingBalance.toLocaleString('en-IN', { minimumFractionDigits: 2 })}`,
    ];
    if (params.overdueBills && params.overdueBills.length > 0) {
        lines.push(`Pending Bills:`);
        for (const b of params.overdueBills.slice(0, 5)) {
            lines.push(`• ${b.docNumber}: ₹${b.outstanding.toLocaleString('en-IN')}${b.dueDate ? ` (Due: ${b.dueDate})` : ''}`);
        }
    }
    if (params.upiId) {
        lines.push(``, `You can pay via UPI: ${params.upiId}`);
    }
    lines.push(``, `Please share the payment screenshot once settled. Thank you!`);
    return lines.join('\n');
}

function escapeHtml(str: string): string {
    return str
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

export function generatePartyStatementHtml(params: {
    partyName: string;
    partyPhone?: string;
    partyGstin?: string;
    storeSettings?: Partial<StoreSettings> | null;
    ledger: PartyLedgerSummary;
}): string {
    const { partyName, partyPhone, partyGstin, storeSettings, ledger } = params;
    const rowsHtml = ledger.rows
        .map(
            (r) => `
        <tr>
            <td>${escapeHtml(r.date || '')}</td>
            <td>${escapeHtml(r.docNumber)}</td>
            <td>${escapeHtml(r.description)}</td>
            <td class="num">${r.debit > 0 ? `₹${r.debit.toFixed(2)}` : '-'}</td>
            <td class="num">${r.credit > 0 ? `₹${r.credit.toFixed(2)}` : '-'}</td>
            <td class="num"><strong>₹${r.runningBalance.toFixed(2)} ${r.balanceSide}</strong></td>
        </tr>`
        )
        .join('');

    return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8" />
<title>Account Statement — ${escapeHtml(partyName)}</title>
<style>
  body { font-family: Arial, sans-serif; color: #111; padding: 28px; font-size: 12px; }
  h1 { margin: 0 0 4px; font-size: 18px; }
  .meta { color: #555; margin-bottom: 18px; }
  .summary { display: flex; gap: 16px; margin-bottom: 16px; }
  .box { border: 1px solid #ddd; border-radius: 6px; padding: 8px 12px; min-width: 120px; }
  .box small { display: block; color: #666; font-size: 10px; text-transform: uppercase; }
  table { width: 100%; border-collapse: collapse; margin-top: 12px; }
  th, td { border-bottom: 1px solid #e5e5e5; padding: 7px 8px; text-align: left; }
  th { background: #f8f8f8; font-size: 11px; text-transform: uppercase; }
  td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; }
</style>
</head>
<body>
  <h1>${escapeHtml(storeSettings?.store_name || 'Account Statement')}</h1>
  <div class="meta">
    Statement for <strong>${escapeHtml(partyName)}</strong>
    ${partyPhone ? ` • ${escapeHtml(partyPhone)}` : ''}
    ${partyGstin ? ` • GSTIN: ${escapeHtml(partyGstin)}` : ''}
  </div>
  <div class="summary">
    <div class="box"><small>Opening</small><strong>₹${ledger.openingBalance.toFixed(2)}</strong></div>
    <div class="box"><small>Total Debit</small><strong>₹${ledger.totalDebit.toFixed(2)}</strong></div>
    <div class="box"><small>Total Credit</small><strong>₹${ledger.totalCredit.toFixed(2)}</strong></div>
    <div class="box"><small>Closing Balance</small><strong>₹${ledger.closingBalance.toFixed(2)} ${ledger.closingSide}</strong></div>
  </div>
  <table>
    <thead>
      <tr>
        <th>Date</th><th>Document</th><th>Particulars</th>
        <th class="num">Debit</th><th class="num">Credit</th><th class="num">Balance</th>
      </tr>
    </thead>
    <tbody>
      ${rowsHtml || '<tr><td colspan="6" style="text-align:center;color:#777;">No transactions</td></tr>'}
    </tbody>
  </table>
</body>
</html>`;
}

// ===========================================
// POCKETBASE LOADERS (DUAL-LAYER TENANT SCOPED)
// ===========================================

function tenantScope(): string {
    const email = String(accountScopeEmail() || '').trim().toLowerCase();
    if (!email) throw new Error('No tenant selected.');
    return email;
}

export async function getCustomerFinancialLedger(customerId: string): Promise<PartyLedgerSummary> {
    const email = tenantScope();
    const clause = `account_email = "${sanitizeFilter(email)}"`;

    const customer = await pb.collection('customers').getOne<{
        id: string;
        name: string;
        opening_balance?: number;
        account_email?: string;
    }>(customerId);
    if (customer.account_email && customer.account_email.toLowerCase() !== email) {
        throw new Error('Customer does not belong to this store.');
    }

    const invoices = await pb.collection('invoices').getFullList<{
        id: string;
        invoice_number?: string;
        invoice_date?: string;
        due_date?: string;
        invoice_type?: string;
        status?: string;
        grand_total?: number;
        paid_amount?: number;
        account_email?: string;
        created?: string;
    }>({
        filter: `customer = "${sanitizeFilter(customerId)}" && ${clause}`,
        sort: 'invoice_date',
    }).catch(() => []);

    const ownedInvoices = invoices.filter(
        (inv) => (!inv.account_email || inv.account_email.toLowerCase() === email) && inv.status !== 'cancelled'
    );

    const invoiceIds = ownedInvoices.map((i) => i.id);
    const payments = invoiceIds.length > 0
        ? await pb.collection('invoice_payments').getFullList<{
            id: string;
            invoice?: string;
            amount: number;
            payment_date?: string;
            payment_method?: string;
            reference?: string;
            account_email?: string;
            created?: string;
        }>({
            filter: `${clause} && (${invoiceIds.map((id) => `invoice = "${sanitizeFilter(id)}"`).join(' || ')})`,
        }).catch(() => [])
        : [];

    const invoiceNoById = new Map(ownedInvoices.map((i) => [i.id, i.invoice_number || i.id]));
    const entries: LedgerEntryInput[] = [];

    for (const inv of ownedInvoices) {
        const total = Number(inv.grand_total || 0);
        const paid = Number(inv.paid_amount || 0);
        const isCreditNote = inv.invoice_type === 'credit_note';
        entries.push({
            id: inv.id,
            date: (inv.invoice_date || inv.created || '').slice(0, 10),
            dueDate: inv.due_date ? inv.due_date.slice(0, 10) : undefined,
            docType: isCreditNote ? 'credit_note' : 'invoice',
            docNumber: inv.invoice_number || inv.id,
            description: isCreditNote ? 'Credit Note / Sales Return' : 'Sales Invoice',
            debit: isCreditNote ? 0 : total,
            credit: isCreditNote ? total : 0,
            outstandingAmount: isCreditNote ? 0 : Math.max(0, total - paid),
        });
    }

    for (const p of payments) {
        if (p.account_email && p.account_email.toLowerCase() !== email) continue;
        entries.push({
            id: p.id,
            date: (p.payment_date || p.created || '').slice(0, 10),
            docType: 'payment_in',
            docNumber: p.reference || p.id.slice(0, 8),
            description: `Payment (${p.payment_method || 'cash'}) against ${invoiceNoById.get(p.invoice || '') || 'Invoice'}`,
            debit: 0,
            credit: Number(p.amount || 0),
        });
    }

    return buildPartyLedger({
        partyType: 'customer',
        openingBalance: Number(customer.opening_balance || 0),
        entries,
    });
}

export async function getVendorFinancialLedger(vendorId: string): Promise<PartyLedgerSummary> {
    const email = tenantScope();
    const clause = `account_email = "${sanitizeFilter(email)}"`;

    const vendor = await pb.collection('vendors').getOne<{
        id: string;
        name: string;
        opening_balance?: number;
        account_email?: string;
    }>(vendorId);
    if (vendor.account_email && vendor.account_email.toLowerCase() !== email) {
        throw new Error('Vendor does not belong to this store.');
    }

    const [bills, debitNotes, payments] = await Promise.all([
        pb.collection('purchase_bills').getFullList<{
            id: string;
            bill_number?: string;
            supplier_invoice_no?: string;
            bill_date?: string;
            due_date?: string;
            status?: string;
            grand_total?: number;
            paid_amount?: number;
            account_email?: string;
            created?: string;
        }>({ filter: `vendor = "${sanitizeFilter(vendorId)}" && ${clause}` }).catch(() => []),
        pb.collection('debit_notes').getFullList<{
            id: string;
            debit_note_number?: string;
            debit_note_date?: string;
            status?: string;
            grand_total?: number;
            reason?: string;
            account_email?: string;
            created?: string;
        }>({ filter: `vendor = "${sanitizeFilter(vendorId)}" && ${clause}` }).catch(() => []),
        pb.collection('vendor_payments').getFullList<{
            id: string;
            purchase_bill?: string;
            payment_date?: string;
            amount?: number;
            payment_method?: string;
            reference?: string;
            account_email?: string;
            created?: string;
        }>({ filter: `vendor = "${sanitizeFilter(vendorId)}" && ${clause}` }).catch(() => []),
    ]);

    const entries: LedgerEntryInput[] = [];

    for (const b of bills) {
        if (b.account_email && b.account_email.toLowerCase() !== email) continue;
        if (b.status === 'cancelled') continue;
        const total = Number(b.grand_total || 0);
        const paid = Number(b.paid_amount || 0);
        entries.push({
            id: b.id,
            date: (b.bill_date || b.created || '').slice(0, 10),
            dueDate: b.due_date ? b.due_date.slice(0, 10) : undefined,
            docType: 'purchase_bill',
            docNumber: b.bill_number || b.id,
            description: b.supplier_invoice_no ? `Purchase Bill (Sup Inv: ${b.supplier_invoice_no})` : 'Purchase Bill',
            debit: 0,
            credit: total,
            outstandingAmount: Math.max(0, total - paid),
        });
    }

    for (const dn of debitNotes) {
        if (dn.account_email && dn.account_email.toLowerCase() !== email) continue;
        if (dn.status === 'cancelled') continue;
        entries.push({
            id: dn.id,
            date: (dn.debit_note_date || dn.created || '').slice(0, 10),
            docType: 'debit_note',
            docNumber: dn.debit_note_number || dn.id,
            description: `Debit Note (${dn.reason || 'Purchase Return'})`,
            debit: Number(dn.grand_total || 0),
            credit: 0,
        });
    }

    for (const p of payments) {
        if (p.account_email && p.account_email.toLowerCase() !== email) continue;
        entries.push({
            id: p.id,
            date: (p.payment_date || p.created || '').slice(0, 10),
            docType: 'payment_out',
            docNumber: p.reference || p.id.slice(0, 8),
            description: `Payment Out (${p.payment_method || 'bank'})`,
            debit: Number(p.amount || 0),
            credit: 0,
        });
    }

    return buildPartyLedger({
        partyType: 'vendor',
        openingBalance: Number(vendor.opening_balance || 0),
        entries,
    });
}
