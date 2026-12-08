/**
 * Stock-Linked BOM, Manufacturing Journal & Principal <-> Karigar Job-Work WIP Ledger
 */

import { accountScopeEmail, pb, sanitizeFilter } from './pocketbase';
import { getNextSequenceNumber } from './sequence-generator';
import { toPaise, toRupees } from './invoice-math';
import { adjustLocationStock, getInventoryLocations } from './multi-location';
import { recordCostLayerReceipt } from './cost-layers';

function tenantScope(): string {
    const email = String(accountScopeEmail() || '').trim().toLowerCase();
    if (!email) throw new Error('No tenant selected.');
    return email;
}

// ===========================================
// TYPES
// ===========================================

export interface BomComponent {
    variant_id: string;
    sku?: string;
    name: string;
    quantity_per_batch: number;
    unit?: string;
    unit_cost?: number;
}

export interface BomTemplate {
    id?: string;
    account_email?: string;
    name: string;
    finished_product?: string;
    finished_variant: string;
    output_quantity: number;
    components: BomComponent[];
    overhead_cost: number;
    is_active: boolean;
    notes?: string;
    created?: string;
    updated?: string;
}

export interface BomRunPlan {
    batchesToProduce: number;
    totalOutputQty: number;
    componentRequirements: Array<{
        variant_id: string;
        name: string;
        requiredQty: number;
        unitCost: number;
        lineCost: number;
    }>;
    rawMaterialsCost: number;
    overheadCost: number;
    totalProductionCost: number;
    finishedUnitCost: number;
}

export interface JobWorkMaterialLine {
    variant_id: string;
    sku?: string;
    name: string;
    quantity: number;
    unit?: string;
    unit_cost: number;
}

export interface JobWorkReceivedLine {
    variant_id: string;
    sku?: string;
    name: string;
    quantity: number;
    unit_cost?: number;
    received_date: string;
}

export interface JobWorkOrder {
    id?: string;
    account_email?: string;
    order_number?: string;
    karigar_name: string;
    vendor?: string;
    issue_date: string;
    expected_return_date?: string;
    status: 'issued' | 'partial_received' | 'completed' | 'cancelled';
    issued_materials: JobWorkMaterialLine[];
    received_goods: JobWorkReceivedLine[];
    job_charges: number;
    notes?: string;
    created?: string;
    updated?: string;
}

export interface KarigarWipRow {
    karigarName: string;
    openOrdersCount: number;
    issuedUnits: number;
    issuedValue: number;
    receivedUnits: number;
    jobCharges: number;
}

// ===========================================
// PURE HELPERS (IO-FREE FOR TESTS)
// ===========================================

export function computeBomRunPlan(
    bom: BomTemplate,
    batchesToProduce: number,
    extraOverhead: number = 0
): BomRunPlan {
    const batches = Math.max(0, Number(batchesToProduce) || 0);
    const outPerBatch = Math.max(1, Number(bom.output_quantity) || 1);
    const totalOutputQty = Math.round(batches * outPerBatch * 1000) / 1000;

    let rawPaise = 0;
    const componentRequirements = (bom.components || []).map((c) => {
        const reqQty = Math.round(Math.max(0, Number(c.quantity_per_batch) || 0) * batches * 1000) / 1000;
        const unitCost = Math.max(0, Number(c.unit_cost) || 0);
        const linePaise = Math.round(reqQty * toPaise(unitCost));
        rawPaise += linePaise;
        return {
            variant_id: c.variant_id,
            name: c.name,
            requiredQty: reqQty,
            unitCost,
            lineCost: toRupees(linePaise),
        };
    });

    const overheadPaise = Math.round(batches * toPaise(Math.max(0, Number(bom.overhead_cost) || 0))) +
        toPaise(Math.max(0, Number(extraOverhead) || 0));
    const totalPaise = rawPaise + overheadPaise;
    const finishedUnitCost = totalOutputQty > 0
        ? toRupees(Math.round(totalPaise / totalOutputQty))
        : 0;

    return {
        batchesToProduce: batches,
        totalOutputQty,
        componentRequirements,
        rawMaterialsCost: toRupees(rawPaise),
        overheadCost: toRupees(overheadPaise),
        totalProductionCost: toRupees(totalPaise),
        finishedUnitCost,
    };
}

export function computeKarigarWipSummary(orders: JobWorkOrder[]): KarigarWipRow[] {
    const map = new Map<string, KarigarWipRow>();
    for (const o of orders || []) {
        if (o.status !== 'issued' && o.status !== 'partial_received') continue;
        const key = (o.karigar_name || 'Unassigned').trim();
        const row = map.get(key) || {
            karigarName: key,
            openOrdersCount: 0,
            issuedUnits: 0,
            issuedValue: 0,
            receivedUnits: 0,
            jobCharges: 0,
        };
        row.openOrdersCount += 1;
        for (const m of o.issued_materials || []) {
            row.issuedUnits += Number(m.quantity) || 0;
            row.issuedValue += (Number(m.quantity) || 0) * (Number(m.unit_cost) || 0);
        }
        for (const r of o.received_goods || []) {
            row.receivedUnits += Number(r.quantity) || 0;
        }
        row.jobCharges += Number(o.job_charges) || 0;
        map.set(key, row);
    }
    return Array.from(map.values()).map((r) => ({
        ...r,
        issuedValue: Math.round(r.issuedValue * 100) / 100,
        jobCharges: Math.round(r.jobCharges * 100) / 100,
    }));
}

// ===========================================
// POCKETBASE CRUD & STOCK EXECUTION
// ===========================================

export async function getBomTemplates(): Promise<BomTemplate[]> {
    try {
        const email = tenantScope();
        const rows = await pb.collection('bom_templates').getFullList<BomTemplate>({
            filter: `account_email = "${sanitizeFilter(email)}"`,
            sort: 'name',
        });
        return rows
            .filter((r) => !r.account_email || r.account_email.toLowerCase() === email)
            .map((r) => ({ ...r, components: Array.isArray(r.components) ? r.components : [] }));
    } catch {
        return [];
    }
}

export async function saveBomTemplate(input: BomTemplate): Promise<BomTemplate> {
    const email = tenantScope();
    const payload = {
        account_email: email,
        name: input.name.trim(),
        finished_product: input.finished_product || '',
        finished_variant: input.finished_variant,
        output_quantity: Math.max(1, Number(input.output_quantity) || 1),
        components: input.components || [],
        overhead_cost: Math.max(0, Number(input.overhead_cost) || 0),
        is_active: input.is_active ?? true,
        notes: input.notes || '',
    };
    if (input.id) {
        const existing = await pb.collection('bom_templates').getOne<BomTemplate>(input.id);
        if (existing.account_email && existing.account_email.toLowerCase() !== email) {
            throw new Error('BOM template does not belong to this store.');
        }
        return pb.collection('bom_templates').update<BomTemplate>(input.id, payload);
    }
    return pb.collection('bom_templates').create<BomTemplate>(payload);
}

export async function deleteBomTemplate(id: string): Promise<void> {
    const email = tenantScope();
    const existing = await pb.collection('bom_templates').getOne<BomTemplate>(id);
    if (existing.account_email && existing.account_email.toLowerCase() !== email) {
        throw new Error('BOM template does not belong to this store.');
    }
    await pb.collection('bom_templates').delete(id);
}

export async function executeManufacturingRun(params: {
    bomId: string;
    batchesToProduce: number;
    extraOverhead?: number;
    scrapVariantId?: string;
    scrapQty?: number;
    locationId?: string;
    notes?: string;
}): Promise<{ plan: BomRunPlan; referenceId: string }> {
    const email = tenantScope();
    const bom = await pb.collection('bom_templates').getOne<BomTemplate>(params.bomId);
    if (bom.account_email && bom.account_email.toLowerCase() !== email) {
        throw new Error('BOM template does not belong to this store.');
    }
    const plan = computeBomRunPlan(bom, params.batchesToProduce, params.extraOverhead || 0);
    if (plan.batchesToProduce <= 0 || plan.totalOutputQty <= 0) {
        throw new Error('Batches to produce must be greater than zero.');
    }

    const locations = await getInventoryLocations().catch(() => []);
    const targetLocId = params.locationId || (locations.find((l) => l.is_default) || locations[0])?.id;

    // Pre-check component stock
    for (const req of plan.componentRequirements) {
        if (!req.variant_id || req.requiredQty <= 0) continue;
        const v = await pb.collection('product_variants').getOne<{ stock_level?: number; account_email?: string }>(req.variant_id);
        if (v.account_email && v.account_email.toLowerCase() !== email) {
            throw new Error(`Component ${req.name} does not belong to this store.`);
        }
        const avail = Math.max(0, Number(v.stock_level) || 0);
        if (avail < req.requiredQty) {
            throw new Error(`Insufficient stock for ${req.name}: need ${req.requiredQty}, available ${avail}.`);
        }
    }

    const refId = `MFG-${Date.now().toString(36).toUpperCase()}`;
    const applied: Array<{ variantId: string; delta: number; movementId?: string }> = [];

    try {
        for (const req of plan.componentRequirements) {
            if (!req.variant_id || req.requiredQty <= 0) continue;
            await pb.collection('product_variants').update(req.variant_id, {
                'stock_level+': -req.requiredQty,
            });
            const mov = await pb.collection('stock_movements').create({
                account_email: email,
                variant: req.variant_id,
                movement_type: 'manufacturing_consume',
                quantity: -req.requiredQty,
                unit_cost: req.unitCost,
                reference_id: refId,
                source: 'bom_run',
                notes: `BOM Run ${bom.name} (${refId})`,
            });
            if (targetLocId) {
                await adjustLocationStock(req.variant_id, targetLocId, -req.requiredQty, `BOM Consume ${refId}`);
            }
            applied.push({ variantId: req.variant_id, delta: -req.requiredQty, movementId: mov.id });
        }

        // Credit finished variant
        await pb.collection('product_variants').update(bom.finished_variant, {
            'stock_level+': plan.totalOutputQty,
        });
        const finMov = await pb.collection('stock_movements').create({
            account_email: email,
            variant: bom.finished_variant,
            movement_type: 'manufacturing_produce',
            quantity: plan.totalOutputQty,
            unit_cost: plan.finishedUnitCost,
            reference_id: refId,
            source: 'bom_run',
            notes: `Produced ${plan.totalOutputQty} via BOM ${bom.name}${params.notes ? ` — ${params.notes}` : ''}`,
        });
        if (targetLocId) {
            await adjustLocationStock(bom.finished_variant, targetLocId, plan.totalOutputQty, `BOM Produce ${refId}`);
        }
        applied.push({ variantId: bom.finished_variant, delta: plan.totalOutputQty, movementId: finMov.id });

        await recordCostLayerReceipt({
            variantId: bom.finished_variant,
            productId: bom.finished_product,
            receiptDate: new Date().toISOString().split('T')[0],
            sourceType: 'manufacturing',
            sourceRef: refId,
            quantity: plan.totalOutputQty,
            unitCost: plan.finishedUnitCost,
        });

        // Optional scrap credit
        if (params.scrapVariantId && (params.scrapQty || 0) > 0) {
            const sq = Number(params.scrapQty);
            await pb.collection('product_variants').update(params.scrapVariantId, { 'stock_level+': sq });
            const scrapMov = await pb.collection('stock_movements').create({
                account_email: email,
                variant: params.scrapVariantId,
                movement_type: 'manufacturing_scrap',
                quantity: sq,
                reference_id: refId,
                source: 'bom_run',
                notes: `Scrap recovery from ${bom.name} (${refId})`,
            });
            if (targetLocId) {
                await adjustLocationStock(params.scrapVariantId, targetLocId, sq, `BOM Scrap ${refId}`);
            }
            applied.push({ variantId: params.scrapVariantId, delta: sq, movementId: scrapMov.id });
        }

        return { plan, referenceId: refId };
    } catch (err) {
        for (const item of applied.reverse()) {
            await pb.collection('product_variants').update(item.variantId, { 'stock_level+': -item.delta }).catch(() => {});
            if (item.movementId) await pb.collection('stock_movements').delete(item.movementId).catch(() => {});
            if (targetLocId) {
                await adjustLocationStock(item.variantId, targetLocId, -item.delta, `BOM Rollback ${refId}`).catch(() => {});
            }
        }
        throw err;
    }
}

// ===========================================
// PRINCIPAL <-> KARIGAR JOB-WORK WIP
// ===========================================

export async function getJobWorkOrders(): Promise<JobWorkOrder[]> {
    try {
        const email = tenantScope();
        const rows = await pb.collection('job_work_orders').getFullList<JobWorkOrder>({
            filter: `account_email = "${sanitizeFilter(email)}"`,
            sort: '-created',
        });
        return rows
            .filter((r) => !r.account_email || r.account_email.toLowerCase() === email)
            .map((r) => ({
                ...r,
                issued_materials: Array.isArray(r.issued_materials) ? r.issued_materials : [],
                received_goods: Array.isArray(r.received_goods) ? r.received_goods : [],
            }));
    } catch {
        return [];
    }
}

export async function issueJobWorkOrder(params: {
    karigarName: string;
    vendorId?: string;
    issueDate: string;
    expectedReturnDate?: string;
    materials: JobWorkMaterialLine[];
    locationId?: string;
    notes?: string;
}): Promise<JobWorkOrder> {
    const email = tenantScope();
    if (!params.karigarName.trim()) throw new Error('Karigar name is required');
    if (!params.materials || params.materials.length === 0) throw new Error('Add at least one material line');

    const today = new Date();
    const yymm = `${today.getFullYear().toString().slice(-2)}${(today.getMonth() + 1).toString().padStart(2, '0')}`;
    const orderNumber = await getNextSequenceNumber({
        seqName: `jwo_${yymm}`,
        prefix: 'JWO',
        padding: 5,
        formatFn: (n) => `JWO/${yymm}/${n.toString().padStart(5, '0')}`,
    });

    const locations = await getInventoryLocations().catch(() => []);
    const targetLocId = params.locationId || (locations.find((l) => l.is_default) || locations[0])?.id;

    for (const m of params.materials) {
        const v = await pb.collection('product_variants').getOne<{ stock_level?: number }>(m.variant_id);
        if ((Number(v.stock_level) || 0) < m.quantity) {
            throw new Error(`Insufficient stock for ${m.name}`);
        }
    }

    const created = await pb.collection('job_work_orders').create<JobWorkOrder>({
        account_email: email,
        order_number: orderNumber,
        karigar_name: params.karigarName.trim(),
        vendor: params.vendorId || '',
        issue_date: params.issueDate,
        expected_return_date: params.expectedReturnDate || '',
        status: 'issued',
        issued_materials: params.materials,
        received_goods: [],
        job_charges: 0,
        notes: params.notes || '',
    });

    const deducted: Array<{ variantId: string; qty: number; movId?: string }> = [];
    try {
        for (const m of params.materials) {
            await pb.collection('product_variants').update(m.variant_id, { 'stock_level+': -m.quantity });
            const mov = await pb.collection('stock_movements').create({
                account_email: email,
                variant: m.variant_id,
                movement_type: 'job_work_out',
                quantity: -m.quantity,
                unit_cost: m.unit_cost,
                reference_id: created.id,
                source: 'job_work',
                notes: `Issued to Karigar ${params.karigarName} (${orderNumber})`,
            });
            if (targetLocId) {
                await adjustLocationStock(m.variant_id, targetLocId, -m.quantity, `Job Work Out ${orderNumber}`);
            }
            deducted.push({ variantId: m.variant_id, qty: m.quantity, movId: mov.id });
        }
    } catch (err) {
        for (const d of deducted.reverse()) {
            await pb.collection('product_variants').update(d.variantId, { 'stock_level+': d.qty }).catch(() => {});
            if (d.movId) await pb.collection('stock_movements').delete(d.movId).catch(() => {});
            if (targetLocId) await adjustLocationStock(d.variantId, targetLocId, d.qty, `JWO Rollback`).catch(() => {});
        }
        await pb.collection('job_work_orders').delete(created.id!).catch(() => {});
        throw err;
    }

    return created;
}

export async function receiveJobWorkGoods(params: {
    orderId: string;
    receivedGoods: JobWorkReceivedLine[];
    jobCharges?: number;
    locationId?: string;
    markComplete?: boolean;
}): Promise<JobWorkOrder> {
    const email = tenantScope();
    const order = await pb.collection('job_work_orders').getOne<JobWorkOrder>(params.orderId);
    if (order.account_email && order.account_email.toLowerCase() !== email) {
        throw new Error('Job-work order does not belong to this store.');
    }
    const locations = await getInventoryLocations().catch(() => []);
    const targetLocId = params.locationId || (locations.find((l) => l.is_default) || locations[0])?.id;

    for (const item of params.receivedGoods) {
        if (!item.variant_id || !(item.quantity > 0)) continue;
        await pb.collection('product_variants').update(item.variant_id, { 'stock_level+': item.quantity });
        await pb.collection('stock_movements').create({
            account_email: email,
            variant: item.variant_id,
            movement_type: 'job_work_in',
            quantity: item.quantity,
            unit_cost: item.unit_cost || 0,
            reference_id: order.id,
            source: 'job_work',
            notes: `Received from Karigar ${order.karigar_name} (${order.order_number})`,
        });
        if (targetLocId) {
            await adjustLocationStock(item.variant_id, targetLocId, item.quantity, `Job Work In ${order.order_number}`);
        }
        await recordCostLayerReceipt({
            variantId: item.variant_id,
            receiptDate: item.received_date || new Date().toISOString().split('T')[0],
            sourceType: 'job_work',
            sourceRef: order.order_number || order.id || '',
            quantity: item.quantity,
            unitCost: item.unit_cost || 0,
        });
    }

    const mergedReceived = [...(order.received_goods || []), ...params.receivedGoods];
    const totalCharges = (Number(order.job_charges) || 0) + (Number(params.jobCharges) || 0);
    const nextStatus: JobWorkOrder['status'] = params.markComplete ? 'completed' : 'partial_received';

    return pb.collection('job_work_orders').update<JobWorkOrder>(params.orderId, {
        received_goods: mergedReceived,
        job_charges: totalCharges,
        status: nextStatus,
    });
}
