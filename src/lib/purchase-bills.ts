/**
 * Supplier Purchase Bills, Vendor Payments & Debit Notes (Purchase Returns) Service
 *
 * Uses paise-exact GST arithmetic from invoice-math.ts and enforces dual-layer
 * tenant isolation (`account_email` filter + in-memory ownership check).
 */

import { accountScopeEmail, pb, sanitizeFilter } from './pocketbase';
import { getNextSequenceNumber, createWithUniqueRetry } from './sequence-generator';
import { splitExclusiveLine, toPaise, toRupees } from './invoice-math';
import { getStoreSettings } from './invoice';
import { getStateCode } from './gst';
import { adjustLocationStock, getInventoryLocations } from './multi-location';

function tenantScope(): string {
    const email = String(accountScopeEmail() || '').trim().toLowerCase();
    if (!email) throw new Error('No tenant is selected; refusing unscoped purchase-bill operation.');
    return email;
}

function tenantClause(email: string): string {
    return `account_email = "${sanitizeFilter(email)}"`;
}

function assertOwned(record: { account_email?: string; id?: string }, email: string, label: string): void {
    const owner = String(record.account_email || '').trim().toLowerCase();
    if (owner && owner !== email) {
        throw new Error(`${label} ${record.id || ''} does not belong to this store.`);
    }
}

// ===========================================
// TYPES
// ===========================================

export type PurchaseBillStatus = 'unpaid' | 'partially_paid' | 'paid' | 'cancelled';
export type DebitNoteStatus = 'draft' | 'issued' | 'settled' | 'cancelled';

export interface PurchaseBillItem {
    id?: string;
    purchase_bill?: string;
    variant_id?: string;
    po_item_id?: string;
    grn_item_id?: string;
    description: string;
    hsn_code?: string;
    actual_quantity?: number;
    billed_quantity: number;
    unit?: string;
    unit_factor?: number;
    unit_price: number;
    gst_rate: number;
    taxable_amount: number;
    cgst_amount: number;
    sgst_amount: number;
    igst_amount: number;
    total_amount: number;
}

export interface PurchaseBill {
    id?: string;
    bill_number?: string;
    supplier_invoice_no?: string;
    bill_date: string;
    due_date?: string;
    vendor: string;
    vendor_name?: string;
    vendor_gstin?: string;
    vendor_state_code?: string;
    po_id?: string;
    grn_id?: string;
    status: PurchaseBillStatus;
    taxable_value: number;
    cgst_amount: number;
    sgst_amount: number;
    igst_amount: number;
    cess_amount: number;
    total_tax: number;
    round_off?: number;
    grand_total: number;
    paid_amount: number;
    itc_eligible: boolean;
    notes?: string;
    items?: PurchaseBillItem[];
    created?: string;
    updated?: string;
}

export interface VendorPayment {
    id?: string;
    vendor: string;
    purchase_bill?: string;
    payment_date: string;
    amount: number;
    payment_method: string;
    reference?: string;
    notes?: string;
    recorded_by?: string;
    created?: string;
}

export interface DebitNoteItem {
    id?: string;
    debit_note?: string;
    variant_id?: string;
    description: string;
    hsn_code?: string;
    quantity: number;
    unit?: string;
    unit_price: number;
    gst_rate: number;
    taxable_amount: number;
    cgst_amount: number;
    sgst_amount: number;
    igst_amount: number;
    total_amount: number;
}

export interface DebitNote {
    id?: string;
    debit_note_number?: string;
    debit_note_date: string;
    vendor: string;
    vendor_name?: string;
    vendor_gstin?: string;
    vendor_state_code?: string;
    original_bill_id?: string;
    original_grn_id?: string;
    reason?: string;
    status: DebitNoteStatus;
    taxable_value: number;
    cgst_amount: number;
    sgst_amount: number;
    igst_amount: number;
    total_tax: number;
    grand_total: number;
    stock_deducted: boolean;
    notes?: string;
    items?: DebitNoteItem[];
    created?: string;
    updated?: string;
}

export interface UnbilledGRNSummary {
    id: string;
    grn_number: string;
    po_id: string;
    vendor_id: string;
    vendor_name: string;
    received_date: string;
    item_count: number;
    estimated_total: number;
}

// ===========================================
// PURE TAX CALCULATION (IO-FREE FOR TESTS)
// ===========================================

export interface BillLineInput {
    variant_id?: string;
    po_item_id?: string;
    grn_item_id?: string;
    description: string;
    hsn_code?: string;
    billed_quantity: number;
    actual_quantity?: number;
    unit?: string;
    unit_factor?: number;
    unit_price: number;
    gst_rate: number;
}

export function computePurchaseTaxTotals(
    lines: BillLineInput[],
    storeStateCode: string,
    vendorStateCode: string
): {
    items: PurchaseBillItem[];
    taxable_value: number;
    cgst_amount: number;
    sgst_amount: number;
    igst_amount: number;
    total_tax: number;
    grand_total: number;
} {
    const sellerCode = String(storeStateCode || '').trim();
    const buyerCode = String(vendorStateCode || '').trim() || sellerCode;

    let taxablePaise = 0;
    let cgstPaise = 0;
    let sgstPaise = 0;
    let igstPaise = 0;

    const computed: PurchaseBillItem[] = lines.map((line) => {
        const qty = Math.max(0, Number(line.billed_quantity) || 0);
        const actualQty = Math.max(qty, Number(line.actual_quantity ?? qty) || 0);
        const unitPrice = Math.max(0, Number(line.unit_price) || 0);
        const rate = Math.max(0, Number(line.gst_rate) || 0);
        const lineBasePaise = toPaise(qty * unitPrice);

        const split = splitExclusiveLine(lineBasePaise, rate, sellerCode, buyerCode, 0);
        taxablePaise += split.taxablePaise;
        cgstPaise += split.cgstPaise;
        sgstPaise += split.sgstPaise;
        igstPaise += split.igstPaise;

        return {
            variant_id: line.variant_id,
            po_item_id: line.po_item_id,
            grn_item_id: line.grn_item_id,
            description: line.description,
            hsn_code: line.hsn_code || '7113',
            actual_quantity: actualQty,
            billed_quantity: qty,
            unit: line.unit || 'pcs',
            unit_factor: line.unit_factor || 1,
            unit_price: unitPrice,
            gst_rate: rate,
            taxable_amount: toRupees(split.taxablePaise),
            cgst_amount: toRupees(split.cgstPaise),
            sgst_amount: toRupees(split.sgstPaise),
            igst_amount: toRupees(split.igstPaise),
            total_amount: toRupees(split.totalPaise),
        };
    });

    const totalTaxPaise = cgstPaise + sgstPaise + igstPaise;
    return {
        items: computed,
        taxable_value: toRupees(taxablePaise),
        cgst_amount: toRupees(cgstPaise),
        sgst_amount: toRupees(sgstPaise),
        igst_amount: toRupees(igstPaise),
        total_tax: toRupees(totalTaxPaise),
        grand_total: toRupees(taxablePaise + totalTaxPaise),
    };
}

// ===========================================
// SEQUENCE NUMBERS
// ===========================================

async function generatePurchaseBillNumber(): Promise<string> {
    const today = new Date();
    const yymm = `${today.getFullYear().toString().slice(-2)}${(today.getMonth() + 1).toString().padStart(2, '0')}`;
    return getNextSequenceNumber({
        seqName: `pb_${yymm}`,
        prefix: 'PB',
        padding: 5,
        formatFn: (n) => `PB/${yymm}/${n.toString().padStart(5, '0')}`,
    });
}

async function generateDebitNoteNumber(): Promise<string> {
    const today = new Date();
    const yymm = `${today.getFullYear().toString().slice(-2)}${(today.getMonth() + 1).toString().padStart(2, '0')}`;
    return getNextSequenceNumber({
        seqName: `dn_${yymm}`,
        prefix: 'DN',
        padding: 5,
        formatFn: (n) => `DN/${yymm}/${n.toString().padStart(5, '0')}`,
    });
}

// ===========================================
// PURCHASE BILLS CRUD & GRN CONVERSION
// ===========================================

export async function getPurchaseBills(filters?: { vendorId?: string; status?: PurchaseBillStatus }): Promise<PurchaseBill[]> {
    const email = tenantScope();
    const parts = [tenantClause(email)];
    if (filters?.vendorId) parts.push(`vendor = "${sanitizeFilter(filters.vendorId)}"`);
    if (filters?.status) parts.push(`status = "${sanitizeFilter(filters.status)}"`);
    try {
        const rows = await pb.collection('purchase_bills').getFullList<PurchaseBill & { account_email?: string }>({
            filter: parts.join(' && '),
            sort: '-created',
        });
        return rows.filter((r) => !r.account_email || r.account_email.toLowerCase() === email);
    } catch (err) {
        console.error('[getPurchaseBills]', err);
        return [];
    }
}

export async function getPurchaseBill(billId: string): Promise<PurchaseBill | null> {
    const email = tenantScope();
    try {
        const bill = await pb.collection('purchase_bills').getOne<PurchaseBill & { account_email?: string }>(billId);
        assertOwned(bill, email, 'Purchase bill');
        const items = await pb.collection('purchase_bill_items').getFullList<PurchaseBillItem & { account_email?: string; variant?: string }>({
            filter: `purchase_bill = "${sanitizeFilter(billId)}" && ${tenantClause(email)}`,
        });
        return {
            ...bill,
            items: items
                .filter((i) => !i.account_email || i.account_email.toLowerCase() === email)
                .map((i) => ({ ...i, variant_id: i.variant_id || i.variant })),
        };
    } catch {
        return null;
    }
}

export async function createPurchaseBill(input: {
    vendor: string;
    vendor_name?: string;
    vendor_gstin?: string;
    vendor_state_code?: string;
    supplier_invoice_no?: string;
    bill_date: string;
    due_date?: string;
    po_id?: string;
    grn_id?: string;
    itc_eligible?: boolean;
    notes?: string;
    items: BillLineInput[];
}): Promise<PurchaseBill> {
    const email = tenantScope();
    if (!input.vendor) throw new Error('Vendor is required');
    if (!input.items || input.items.length === 0) throw new Error('Add at least one line item');

    const settings = await getStoreSettings().catch(() => null);
    const storeState = String(settings?.store_state_code || getStateCode(settings?.store_gstin || '') || '27');
    const vendorState = String(input.vendor_state_code || getStateCode(input.vendor_gstin || '') || storeState);

    const calc = computePurchaseTaxTotals(input.items, storeState, vendorState);

    const createdHeader = await createWithUniqueRetry(generatePurchaseBillNumber, (billNumber) =>
        pb.collection('purchase_bills').create({
            account_email: email,
            bill_number: billNumber,
            supplier_invoice_no: input.supplier_invoice_no || '',
            bill_date: input.bill_date,
            due_date: input.due_date || '',
            vendor: input.vendor,
            vendor_name: input.vendor_name || '',
            vendor_gstin: input.vendor_gstin || '',
            vendor_state_code: vendorState,
            po_id: input.po_id || '',
            grn_id: input.grn_id || '',
            status: 'unpaid',
            taxable_value: calc.taxable_value,
            cgst_amount: calc.cgst_amount,
            sgst_amount: calc.sgst_amount,
            igst_amount: calc.igst_amount,
            cess_amount: 0,
            total_tax: calc.total_tax,
            round_off: 0,
            grand_total: calc.grand_total,
            paid_amount: 0,
            itc_eligible: input.itc_eligible ?? true,
            notes: input.notes || '',
        })
    );

    const createdItems: PurchaseBillItem[] = [];
    try {
        for (const item of calc.items) {
            const row = await pb.collection('purchase_bill_items').create({
                account_email: email,
                purchase_bill: createdHeader.id,
                variant: item.variant_id || '',
                po_item: item.po_item_id || '',
                grn_item: item.grn_item_id || '',
                description: item.description,
                hsn_code: item.hsn_code || '7113',
                actual_quantity: item.actual_quantity ?? item.billed_quantity,
                billed_quantity: item.billed_quantity,
                unit: item.unit || 'pcs',
                unit_factor: item.unit_factor || 1,
                unit_price: item.unit_price,
                gst_rate: item.gst_rate,
                taxable_amount: item.taxable_amount,
                cgst_amount: item.cgst_amount,
                sgst_amount: item.sgst_amount,
                igst_amount: item.igst_amount,
                total_amount: item.total_amount,
            });
            createdItems.push({ ...item, id: row.id, purchase_bill: createdHeader.id });
        }
    } catch (err) {
        await pb.collection('purchase_bills').delete(createdHeader.id).catch(() => {});
        throw err;
    }

    return {
        ...(createdHeader as unknown as PurchaseBill),
        items: createdItems,
    };
}

/**
 * List GRNs that do not yet have a non-cancelled Purchase Bill ("Goods Received Not Invoiced").
 */
export async function getUnbilledGRNs(): Promise<UnbilledGRNSummary[]> {
    const email = tenantScope();
    const [grns, bills, vendors] = await Promise.all([
        pb.collection('goods_received_notes').getFullList<{
            id: string;
            grn_number?: string;
            po?: string;
            purchase_order?: string;
            vendor?: string;
            received_date?: string;
            account_email?: string;
        }>({ filter: tenantClause(email), sort: '-created' }).catch(() => []),
        pb.collection('purchase_bills').getFullList<{
            id: string;
            grn_id?: string;
            status?: string;
            account_email?: string;
        }>({ filter: tenantClause(email) }).catch(() => []),
        pb.collection('vendors').getFullList<{ id: string; name: string; account_email?: string }>({
            filter: tenantClause(email),
        }).catch(() => []),
    ]);

    const billedGrnIds = new Set(
        bills
            .filter((b) => (!b.account_email || b.account_email.toLowerCase() === email) && b.status !== 'cancelled' && b.grn_id)
            .map((b) => b.grn_id!)
    );
    const vendorMap = new Map(vendors.map((v) => [v.id, v.name]));

    const unbilled = grns.filter(
        (g) => (!g.account_email || g.account_email.toLowerCase() === email) && !billedGrnIds.has(g.id)
    );

    const summaries: UnbilledGRNSummary[] = [];
    for (const g of unbilled) {
        const items = await pb.collection('grn_items').getFullList<{
            quantity_received: number;
            po_item?: string;
            expand?: { po_item?: { unit_price?: number; gst_rate?: number } };
        }>({
            filter: `grn = "${sanitizeFilter(g.id)}" && ${tenantClause(email)}`,
            expand: 'po_item',
        }).catch(() => []);

        const est = items.reduce((sum, it) => {
            const rate = Number(it.expand?.po_item?.unit_price || 0);
            const gst = Number(it.expand?.po_item?.gst_rate || 0);
            return sum + it.quantity_received * rate * (1 + gst / 100);
        }, 0);

        summaries.push({
            id: g.id,
            grn_number: g.grn_number || g.id,
            po_id: g.po || g.purchase_order || '',
            vendor_id: g.vendor || '',
            vendor_name: (g.vendor && vendorMap.get(g.vendor)) || 'Vendor',
            received_date: g.received_date || '',
            item_count: items.length,
            estimated_total: Math.round(est * 100) / 100,
        });
    }
    return summaries;
}

export async function createPurchaseBillFromGRN(
    grnId: string,
    opts: { supplierInvoiceNo?: string; billDate?: string; dueDate?: string; itcEligible?: boolean } = {}
): Promise<PurchaseBill> {
    const email = tenantScope();
    const grn = await pb.collection('goods_received_notes').getOne<{
        id: string;
        grn_number?: string;
        po?: string;
        purchase_order?: string;
        vendor?: string;
        account_email?: string;
    }>(grnId);
    assertOwned(grn, email, 'GRN');

    const existing = await pb.collection('purchase_bills').getFullList<{ id: string; status: string }>({
        filter: `grn_id = "${sanitizeFilter(grnId)}" && ${tenantClause(email)}`,
    }).catch(() => []);
    if (existing.some((b) => b.status !== 'cancelled')) {
        throw new Error(`GRN ${grn.grn_number || grnId} already has an active purchase bill.`);
    }

    const vendor = grn.vendor
        ? await pb.collection('vendors').getOne<{
            id: string;
            name: string;
            gstin?: string;
            state_code?: string;
            account_email?: string;
        }>(grn.vendor).catch(() => null)
        : null;

    const grnItems = await pb.collection('grn_items').getFullList<{
        id: string;
        variant?: string;
        po_item?: string;
        quantity_received: number;
        expand?: {
            po_item?: {
                description?: string;
                hsn_code?: string;
                unit?: string;
                unit_price?: number;
                gst_rate?: number;
            };
        };
    }>({
        filter: `grn = "${sanitizeFilter(grnId)}" && ${tenantClause(email)}`,
        expand: 'po_item',
    });

    const lines: BillLineInput[] = grnItems
        .filter((it) => Number(it.quantity_received) > 0)
        .map((it) => ({
            variant_id: it.variant,
            po_item_id: it.po_item,
            grn_item_id: it.id,
            description: it.expand?.po_item?.description || 'Received Item',
            hsn_code: it.expand?.po_item?.hsn_code || '7113',
            billed_quantity: Number(it.quantity_received),
            actual_quantity: Number(it.quantity_received),
            unit: it.expand?.po_item?.unit || 'pcs',
            unit_price: Number(it.expand?.po_item?.unit_price || 0),
            gst_rate: Number(it.expand?.po_item?.gst_rate ?? 3),
        }));

    if (lines.length === 0) throw new Error('GRN has no received quantities to bill.');

    return createPurchaseBill({
        vendor: grn.vendor || '',
        vendor_name: vendor?.name || '',
        vendor_gstin: vendor?.gstin || '',
        vendor_state_code: vendor?.state_code || '',
        supplier_invoice_no: opts.supplierInvoiceNo || '',
        bill_date: opts.billDate || new Date().toISOString().split('T')[0],
        due_date: opts.dueDate || '',
        po_id: grn.po || grn.purchase_order || '',
        grn_id: grnId,
        itc_eligible: opts.itcEligible ?? true,
        notes: `Generated from GRN ${grn.grn_number || grnId}`,
        items: lines,
    });
}

export async function recordVendorPayment(
    billId: string,
    payment: {
        amount: number;
        paymentDate: string;
        paymentMethod: string;
        reference?: string;
        notes?: string;
        recordedBy?: string;
    }
): Promise<PurchaseBill> {
    const email = tenantScope();
    const bill = await pb.collection('purchase_bills').getOne<PurchaseBill & { account_email?: string }>(billId);
    assertOwned(bill, email, 'Purchase bill');

    if (bill.status === 'cancelled') throw new Error('Cannot pay a cancelled purchase bill.');

    const amountPaise = toPaise(payment.amount);
    if (amountPaise <= 0) throw new Error('Payment amount must be greater than zero.');

    const grandPaise = toPaise(bill.grand_total);
    const paidBeforePaise = toPaise(bill.paid_amount || 0);
    const remainingPaise = Math.max(0, grandPaise - paidBeforePaise);
    if (amountPaise > remainingPaise) {
        throw new Error(`Payment exceeds remaining bill balance (₹${toRupees(remainingPaise).toFixed(2)}).`);
    }

    await pb.collection('vendor_payments').create({
        account_email: email,
        vendor: bill.vendor,
        purchase_bill: billId,
        payment_date: payment.paymentDate,
        amount: toRupees(amountPaise),
        payment_method: payment.paymentMethod,
        reference: payment.reference || '',
        notes: payment.notes || '',
        recorded_by: payment.recordedBy || '',
    });

    const newPaidPaise = paidBeforePaise + amountPaise;
    const newStatus: PurchaseBillStatus = newPaidPaise >= grandPaise ? 'paid' : 'partially_paid';

    const updated = await pb.collection('purchase_bills').update<PurchaseBill>(billId, {
        paid_amount: toRupees(newPaidPaise),
        status: newStatus,
    });
    return updated;
}

// ===========================================
// DEBIT NOTES (VENDOR RETURNS / REJECTIONS OUT)
// ===========================================

export async function getDebitNotes(vendorId?: string): Promise<DebitNote[]> {
    const email = tenantScope();
    const parts = [tenantClause(email)];
    if (vendorId) parts.push(`vendor = "${sanitizeFilter(vendorId)}"`);
    try {
        const rows = await pb.collection('debit_notes').getFullList<DebitNote & { account_email?: string }>({
            filter: parts.join(' && '),
            sort: '-created',
        });
        return rows.filter((r) => !r.account_email || r.account_email.toLowerCase() === email);
    } catch (err) {
        console.error('[getDebitNotes]', err);
        return [];
    }
}

export async function createDebitNote(
    input: {
        vendor: string;
        vendor_name?: string;
        vendor_gstin?: string;
        vendor_state_code?: string;
        debit_note_date: string;
        original_bill_id?: string;
        original_grn_id?: string;
        reason?: string;
        notes?: string;
        location_id?: string;
        items: Array<{
            variant_id?: string;
            description: string;
            hsn_code?: string;
            quantity: number;
            unit?: string;
            unit_price: number;
            gst_rate: number;
        }>;
    },
    opts: { deductStock?: boolean } = {}
): Promise<DebitNote> {
    const email = tenantScope();
    if (!input.vendor) throw new Error('Vendor is required');
    if (!input.items || input.items.length === 0) throw new Error('Add at least one return line');

    const settings = await getStoreSettings().catch(() => null);
    const storeState = String(settings?.store_state_code || getStateCode(settings?.store_gstin || '') || '27');
    const vendorState = String(input.vendor_state_code || getStateCode(input.vendor_gstin || '') || storeState);

    const calc = computePurchaseTaxTotals(
        input.items.map((it) => ({
            variant_id: it.variant_id,
            description: it.description,
            hsn_code: it.hsn_code,
            billed_quantity: it.quantity,
            unit: it.unit,
            unit_price: it.unit_price,
            gst_rate: it.gst_rate,
        })),
        storeState,
        vendorState
    );

    const deductStock = Boolean(opts.deductStock);
    const header = await createWithUniqueRetry(generateDebitNoteNumber, (dnNumber) =>
        pb.collection('debit_notes').create({
            account_email: email,
            debit_note_number: dnNumber,
            debit_note_date: input.debit_note_date,
            vendor: input.vendor,
            vendor_name: input.vendor_name || '',
            vendor_gstin: input.vendor_gstin || '',
            vendor_state_code: vendorState,
            original_bill_id: input.original_bill_id || '',
            original_grn_id: input.original_grn_id || '',
            reason: input.reason || 'Purchase Return',
            status: 'issued',
            taxable_value: calc.taxable_value,
            cgst_amount: calc.cgst_amount,
            sgst_amount: calc.sgst_amount,
            igst_amount: calc.igst_amount,
            total_tax: calc.total_tax,
            grand_total: calc.grand_total,
            stock_deducted: deductStock,
            notes: input.notes || '',
        })
    );

    const deductedVariants: Array<{ variantId: string; qty: number; locationId?: string; movementId?: string }> = [];
    try {
        const locations = deductStock ? await getInventoryLocations().catch(() => []) : [];
        const targetLocId = input.location_id || (locations.find((l) => l.is_default) || locations[0])?.id;

        for (const item of calc.items) {
            await pb.collection('debit_note_items').create({
                account_email: email,
                debit_note: header.id,
                variant: item.variant_id || '',
                description: item.description,
                hsn_code: item.hsn_code || '7113',
                quantity: item.billed_quantity,
                unit: item.unit || 'pcs',
                unit_price: item.unit_price,
                gst_rate: item.gst_rate,
                taxable_amount: item.taxable_amount,
                cgst_amount: item.cgst_amount,
                sgst_amount: item.sgst_amount,
                igst_amount: item.igst_amount,
                total_amount: item.total_amount,
            });

            if (deductStock && item.variant_id && item.billed_quantity > 0) {
                await pb.collection('product_variants').update(item.variant_id, {
                    'stock_level+': -item.billed_quantity,
                });
                const mov = await pb.collection('stock_movements').create({
                    account_email: email,
                    variant: item.variant_id,
                    movement_type: 'purchase_return',
                    quantity: -item.billed_quantity,
                    reference_id: header.id,
                    source: 'debit_note',
                    notes: `Debit Note ${(header as unknown as DebitNote).debit_note_number} | ${input.reason || 'Vendor Return'}`,
                });
                if (targetLocId) {
                    await adjustLocationStock(
                        item.variant_id,
                        targetLocId,
                        -item.billed_quantity,
                        `Debit Note ${(header as unknown as DebitNote).debit_note_number}`
                    );
                }
                deductedVariants.push({
                    variantId: item.variant_id,
                    qty: item.billed_quantity,
                    locationId: targetLocId,
                    movementId: mov.id,
                });
            }
        }
    } catch (err) {
        for (const d of deductedVariants.reverse()) {
            await pb.collection('product_variants').update(d.variantId, { 'stock_level+': d.qty }).catch(() => {});
            if (d.movementId) await pb.collection('stock_movements').delete(d.movementId).catch(() => {});
            if (d.locationId) {
                await adjustLocationStock(d.variantId, d.locationId, d.qty, 'Debit Note Rollback').catch(() => {});
            }
        }
        await pb.collection('debit_notes').delete(header.id).catch(() => {});
        throw err;
    }

    return header as unknown as DebitNote;
}
