/**
 * Official GSTN GSTR-1 payload builder.
 *
 * The app already had a complete GSTN v3.0.4 compiler (`gstr1-engine.ts`) and a
 * simplified report that ignored it, so credit notes and the HSN summary never
 * reached filing. This module loads the period's invoices and credit notes and
 * runs them through the real compiler.
 */

import { accountScopeEmail, pb, sanitizeFilter } from './pocketbase';
import { localDayRange } from './analytics-v2/range';
import { getStoreSettings } from './invoice';
import {
    compileGstr1Payload,
    exportGstr1JsonString,
    isValidGstin,
    validateGstr1Payload,
    type Gstr1OfficialPayload,
    type SourceInvoice,
} from './gstr1-engine';

interface InvoiceRow {
    id: string;
    invoice_number?: string;
    invoice_date?: string;
    invoice_type?: string;
    buyer_name?: string;
    buyer_gstin?: string;
    buyer_state_code?: string;
    place_of_supply?: string;
    is_reverse_charge?: boolean;
    grand_total?: number;
    total?: number;
    taxable_value?: number;
    subtotal?: number;
    cgst_amount?: number;
    sgst_amount?: number;
    igst_amount?: number;
    status?: string;
}

interface InvoiceItemRow {
    id: string;
    invoice?: string;
    description?: string;
    hsn_code?: string;
    quantity?: number;
    unit?: string;
    taxable_amount?: number;
    gst_rate?: number;
    cgst_amount?: number;
    sgst_amount?: number;
    igst_amount?: number;
    total_amount?: number;
    total?: number;
}

interface CreditNoteRow {
    id: string;
    credit_note_number?: string;
    created?: string;
    /** Document/issue date, when the row records one (RPT-9). */
    note_date?: string;
    credit_note_date?: string;
    issue_date?: string;
    document_date?: string;
    date?: string;
    original_invoice?: string;
    buyer_name?: string;
    buyer_gstin?: string;
    buyer_state_code?: string;
    grand_total?: number;
    taxable_value?: number;
    cgst_amount?: number;
    sgst_amount?: number;
    igst_amount?: number;
    status?: string;
}

interface CreditNoteItemRow {
    id: string;
    credit_note?: string;
    description?: string;
    hsn_code?: string;
    quantity?: number;
    unit?: string;
    taxable_amount?: number;
    gst_rate?: number;
    cgst_amount?: number;
    sgst_amount?: number;
    igst_amount?: number;
    total_amount?: number;
    total?: number;
}

export interface Gstr1BuildResult {
    payload: Gstr1OfficialPayload;
    json: string;
    validation: { valid: boolean; errors: string[]; warnings: string[] };
    meta: {
        gstin: string;
        financialPeriod: string;
        invoices: number;
        creditNotes: number;
    };
}

/** `account_email="…"` filter for the signed-in tenant (FIN-01). */
function tenantFilter(): string {
    return `account_email="${sanitizeFilter(accountScopeEmail())}"`;
}

/** GST filing period is MMYYYY. */
export function toFinancialPeriod(date: Date): string {
    const month = String(date.getMonth() + 1).padStart(2, '0');
    return `${month}${date.getFullYear()}`;
}

/** Indian financial year starts on 1 April. */
export function financialYearStart(date: Date): Date {
    const year = date.getMonth() >= 3 ? date.getFullYear() : date.getFullYear() - 1;
    return new Date(year, 3, 1, 0, 0, 0, 0);
}

function parseDate(value?: string): Date | null {
    if (!value) return null;
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function inRange(value: string | undefined, start: Date, end: Date): boolean {
    const parsed = parseDate(value);
    return Boolean(parsed && parsed >= start && parsed <= end);
}

/**
 * Filing date for a credit note: the document/issue date when recorded, else
 * the row's created timestamp. Keying only off `created` filed notes into the
 * wrong month when they were entered late (RPT-9).
 */
function creditNoteDate(note: CreditNoteRow): string {
    return note.note_date || note.credit_note_date || note.issue_date || note.document_date
        || note.date || note.created || '';
}

function chunk<T>(items: T[], size: number): T[][] {
    const out: T[][] = [];
    for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
    return out;
}

async function loadItemsByParent(
    collection: 'invoice_items' | 'credit_note_items',
    parentField: 'invoice' | 'credit_note',
    parentIds: string[]
): Promise<Map<string, InvoiceItemRow[] | CreditNoteItemRow[]>> {
    const map = new Map<string, InvoiceItemRow[] | CreditNoteItemRow[]>();
    if (parentIds.length === 0) return map;

    for (const ids of chunk(parentIds, 40)) {
        const parentFilter = ids.map((id) => `${parentField}="${sanitizeFilter(id)}"`).join(' || ');
        const rows = await pb.collection(collection).getFullList<InvoiceItemRow & CreditNoteItemRow>({
            filter: `${tenantFilter()} && (${parentFilter})`,
        });
        for (const row of rows) {
            const parent = (row as InvoiceItemRow).invoice || (row as CreditNoteItemRow).credit_note || '';
            const list = (map.get(parent) || []) as Array<InvoiceItemRow & CreditNoteItemRow>;
            list.push(row);
            map.set(parent, list);
        }
    }

    return map;
}

/**
 * Build the official GSTN payload for a date range.
 * Throws with a readable message when the store GSTIN is missing or invalid,
 * because filing without it is not possible.
 */
export async function buildGstr1OfficialPayload(
    startDate: string,
    endDate: string
): Promise<Gstr1BuildResult> {
    const store = await getStoreSettings();
    const gstin = String(store.store_gstin || '').trim().toUpperCase();

    if (!isValidGstin(gstin)) {
        throw new Error('Set a valid 15-character store GSTIN before generating the GSTN file.');
    }

    // H-22: filing periods are local calendar days, matching the printed date
    // and the date the invoice was created, not UTC day boundaries. A cleared
    // picker passes "" and localDayRange would yield Invalid-Date bounds and a
    // silently empty filing — refuse it loudly instead.
    if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
        throw new Error('Select a valid GSTR-1 filing period (YYYY-MM-DD) for both bounds.');
    }
    const { start, end } = localDayRange(startDate, endDate);

    // A showroom database is small enough to filter in memory, which avoids
    // string-comparison surprises between "2026-10-01" and ISO timestamps.
    // H-03: note-type rows raised in Invoices > New are stored in `invoices`
    // with an INV/ number. They must reach the compiler too — it already splits
    // credit_note/debit_note into the C/D tables and out of the B2B/HSN tables.
    const allRegular = await pb.collection('invoices').getFullList<InvoiceRow>({
        filter: tenantFilter(),
        sort: 'invoice_date',
    });

    // Drafts are not filed, cancelled invoices stay in the set so Table 13 can
    // count them, and a TRASHED invoice is not a supply at all — it used to be
    // filed (FIN-08, FIN-18 / INV-GST-3).
    const periodInvoices = allRegular.filter(
        (invoice) => invoice.status !== 'draft'
            && (invoice as { is_deleted?: boolean }).is_deleted !== true
            && inRange(invoice.invoice_date, start, end)
    );

    const invoiceItems = await loadItemsByParent(
        'invoice_items',
        'invoice',
        periodInvoices.map((invoice) => invoice.id)
    );

    const allNotes = await pb.collection('credit_notes').getFullList<CreditNoteRow>({
        filter: tenantFilter(),
        sort: 'created',
    });

    // File notes in the period of their issue date. A note approved in a later
    // month must not be dropped here: approval writes no date, so it would be
    // absent from every GSTR-1 (M-07). Cancelled notes remain for Table 13;
    // INV-GST-3: a note that is still PENDING (not approved) is not a filed
    // reduction yet, so only settled statuses enter the return.
    const FILED_NOTE_STATUSES = new Set(['approved', 'refunded', 'exchanged', 'cancelled']);
    const periodNotes = allNotes.filter(
        (note) => FILED_NOTE_STATUSES.has(String(note.status || '')) && inRange(creditNoteDate(note), start, end)
    );

    const noteItems = await loadItemsByParent(
        'credit_note_items',
        'credit_note',
        periodNotes.map((note) => note.id)
    );

    const invoiceById = new Map(allRegular.map((invoice) => [invoice.id, invoice]));

    const sourceInvoices: SourceInvoice[] = [
        ...periodInvoices.map((invoice) => ({
            id: invoice.id,
            invoice_number: invoice.invoice_number || invoice.id,
            invoice_date: invoice.invoice_date || '',
            invoice_type: (invoice.invoice_type === 'credit_note' || invoice.invoice_type === 'debit_note'
                ? invoice.invoice_type
                : 'regular') as SourceInvoice['invoice_type'],
            buyer_name: invoice.buyer_name || 'Walk-in Customer',
            buyer_gstin: invoice.buyer_gstin || '',
            buyer_state_code: invoice.buyer_state_code || '',
            place_of_supply: invoice.place_of_supply || invoice.buyer_state_code || '',
            is_reverse_charge: Boolean(invoice.is_reverse_charge),
            grand_total: invoice.grand_total ?? invoice.total ?? 0,
            taxable_value: invoice.taxable_value ?? invoice.subtotal ?? 0,
            cgst_amount: invoice.cgst_amount || 0,
            sgst_amount: invoice.sgst_amount || 0,
            igst_amount: invoice.igst_amount || 0,
            status: invoice.status === 'cancelled'
                ? ('cancelled' as const)
                : invoice.status === 'draft'
                    ? ('draft' as const)
                    : ('paid' as const),
            items: ((invoiceItems.get(invoice.id) || []) as InvoiceItemRow[]).map((item) => ({
                description: item.description,
                hsn_code: item.hsn_code,
                quantity: item.quantity || 0,
                unit: item.unit,
                taxable_amount: item.taxable_amount || 0,
                gst_rate: item.gst_rate || 0,
                cgst_amount: item.cgst_amount || 0,
                sgst_amount: item.sgst_amount || 0,
                igst_amount: item.igst_amount || 0,
                total: item.total_amount ?? item.total ?? 0,
            })),
        })),
        ...periodNotes.map((note) => {
            const original = note.original_invoice ? invoiceById.get(note.original_invoice) : undefined;
            return {
                id: note.id,
                invoice_number: note.credit_note_number || note.id,
                invoice_date: creditNoteDate(note),
                invoice_type: 'credit_note' as const,
                buyer_name: note.buyer_name || 'Walk-in Customer',
                buyer_gstin: note.buyer_gstin || '',
                buyer_state_code: note.buyer_state_code || '',
                place_of_supply: note.buyer_state_code || '',
                is_reverse_charge: false,
                grand_total: note.grand_total || 0,
                taxable_value: note.taxable_value || 0,
                cgst_amount: note.cgst_amount || 0,
                sgst_amount: note.sgst_amount || 0,
                igst_amount: note.igst_amount || 0,
                original_invoice_number: original?.invoice_number,
                original_invoice_date: original?.invoice_date,
                status: note.status === 'cancelled' ? ('cancelled' as const) : ('paid' as const),
                items: ((noteItems.get(note.id) || []) as CreditNoteItemRow[]).map((item) => ({
                    description: item.description,
                    hsn_code: item.hsn_code,
                    quantity: item.quantity || 0,
                    unit: item.unit,
                    taxable_amount: item.taxable_amount || 0,
                    gst_rate: item.gst_rate || 0,
                    cgst_amount: item.cgst_amount || 0,
                    sgst_amount: item.sgst_amount || 0,
                    igst_amount: item.igst_amount || 0,
                    total: item.total_amount ?? item.total ?? 0,
                })),
            };
        }),
    ];

    // Turnover context the GSTN schema expects.
    const fyStart = financialYearStart(end);
    const prevFyStart = new Date(fyStart.getFullYear() - 1, 3, 1);
    const prevFyEnd = new Date(fyStart.getTime() - 1);

    const sumTurnover = (from: Date, to: Date) =>
        allRegular.reduce((sum, invoice) => {
            // Drafts are not filed sales; cancelled invoices are excluded from
            // turnover too (FIN-08). Note-type rows (H-03) are adjustments
            // carried in the C/D tables with positive totals — counting them
            // here inflated the gt/cur_gt turnover context.
            if (invoice.status === 'cancelled' || invoice.status === 'draft') return sum;
            if (invoice.invoice_type === 'credit_note' || invoice.invoice_type === 'debit_note') return sum;
            const date = parseDate(invoice.invoice_date);
            if (!date || date < from || date > to) return sum;
            return sum + (invoice.grand_total ?? invoice.total ?? 0);
        }, 0);

    const payload = compileGstr1Payload(sourceInvoices, {
        supplierGstin: gstin,
        financialPeriod: toFinancialPeriod(end),
        supplierStateCode: store.store_state_code || gstin.substring(0, 2),
        grossTurnoverPrecedingFy: Math.round(sumTurnover(prevFyStart, prevFyEnd) * 100) / 100,
        currentTurnover: Math.round(sumTurnover(fyStart, end) * 100) / 100,
    });

    return {
        payload,
        json: exportGstr1JsonString(payload),
        validation: validateGstr1Payload(payload),
        meta: {
            gstin,
            financialPeriod: toFinancialPeriod(end),
            invoices: periodInvoices.filter((invoice) => invoice.status !== 'cancelled').length,
            creditNotes: periodNotes.filter((note) => note.status !== 'cancelled').length,
        },
    };
}
