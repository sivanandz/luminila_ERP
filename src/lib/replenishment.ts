/**
 * Smart Replenishment & Reorder Service (Phase 5).
 *
 * Automatically detects low-stock pieces and fast-selling items with critical cover,
 * attributes them to primary vendors, groups them by supplier, and provides:
 * 1. 1-Click Create Draft Purchase Order.
 * 2. Editable WhatsApp Vendor Reorder Message with line items.
 */

import { pb, accountScopeEmail, sanitizeFilter } from "./pocketbase";
import { getVendors, type Vendor } from "./vendors";
import { getOpenPurchaseOrderItems } from "./purchase";
import { getProductDisplayImage } from "./products";

export interface RestockItem {
    productId: string;
    variantId: string;
    sku: string;
    name: string;
    currentStock: number;
    pendingPOQuantity: number;
    pendingSOQuantity?: number;
    netAvailable?: number;
    lowStockThreshold: number;
    minOrderQty?: number;
    leadTimeDays?: number;
    suggestedQuantity: number;
    unitCost: number;
    vendorId?: string;
    vendorName: string;
    vendorPhone?: string;
    image_url?: string | null;
}

export interface VendorRestockGroup {
    vendorId?: string;
    vendorName: string;
    vendorPhone?: string;
    items: RestockItem[];
    estimatedTotalCost: number;
}

// ===========================================
// PURE GROUPING (IO-FREE)
// ===========================================

export function computeReorderDecision(params: {
    currentStock: number;
    pendingPO: number;
    pendingSO: number;
    threshold: number;
    minOrderQty?: number;
    leadTimeDays?: number;
    dailyVelocity?: number;
}): {
    netAvailable: number;
    reorderPoint: number;
    needsReorder: boolean;
    suggestedQuantity: number;
} {
    const stock = Math.max(0, Number(params.currentStock) || 0);
    const po = Math.max(0, Number(params.pendingPO) || 0);
    const so = Math.max(0, Number(params.pendingSO) || 0);
    const thresh = Math.max(0, Number(params.threshold) || 0);
    const moq = Math.max(1, Number(params.minOrderQty) || 1);
    const leadDays = Math.max(0, Number(params.leadTimeDays) || 0);
    const velocity = Math.max(0, Number(params.dailyVelocity) || 0);

    const netAvailable = stock + po - so;
    const leadTimeDemand = Math.ceil(velocity * leadDays);
    const reorderPoint = Math.max(thresh, leadTimeDemand);
    const needsReorder = netAvailable <= reorderPoint;
    if (!needsReorder) {
        return { netAvailable, reorderPoint, needsReorder: false, suggestedQuantity: 0 };
    }
    const target = Math.max(15, thresh * 3, reorderPoint + leadTimeDemand);
    const deficit = Math.max(5, target - netAvailable);
    const suggestedQuantity = Math.max(moq, deficit);
    return { netAvailable, reorderPoint, needsReorder: true, suggestedQuantity };
}

export function groupRestockItemsByVendor(items: RestockItem[]): VendorRestockGroup[] {
    const map = new Map<string, VendorRestockGroup>();

    for (const item of items) {
        const key = item.vendorId || "unassigned";
        const existing = map.get(key);
        const lineCost = item.suggestedQuantity * item.unitCost;

        if (existing) {
            existing.items.push(item);
            existing.estimatedTotalCost += lineCost;
        } else {
            map.set(key, {
                vendorId: item.vendorId,
                vendorName: item.vendorName || "Unassigned Supplier",
                vendorPhone: item.vendorPhone,
                items: [item],
                estimatedTotalCost: lineCost,
            });
        }
    }

    return Array.from(map.values()).sort((a, b) => b.estimatedTotalCost - a.estimatedTotalCost);
}

/** Formats an editable WhatsApp order message for the vendor */
export function formatVendorWhatsAppMessage(group: VendorRestockGroup, storeName: string = "Luminila Jewellery"): string {
    const lines = group.items.map(
        (it, idx) => `${idx + 1}. SKU: ${it.sku} — ${it.name} | Qty: ${it.suggestedQuantity} pcs (Est: ₹${it.unitCost}/pc)`
    );

    return `Hello ${group.vendorName}, this is ${storeName}. We would like to place a restock order for the following jewellery items:

${lines.join("\n")}

Total Pieces: ${group.items.reduce((sum, it) => sum + it.suggestedQuantity, 0)} pcs
Estimated Total: ₹${group.estimatedTotalCost.toLocaleString("en-IN")}

Please confirm availability, current batch rates, and estimated dispatch date. Thank you!`;
}

// ===========================================
// IO SERVICE
// ===========================================

/**
 * Scan all inventory to detect items needing replenishment.
 */
export async function loadReplenishmentQueue(): Promise<VendorRestockGroup[]> {
    try {
        const tenant = accountScopeEmail();
        const tenantFilter = tenant ? `account_email = "${sanitizeFilter(tenant)}"` : "";

        // 1. Fetch vendors
        const vendors = await getVendors();
        const vendorMap = new Map<string, Vendor>();
        for (const v of vendors) vendorMap.set(v.id, v);

        // 2. Fetch open PO incoming quantities
        const openPOItems = await getOpenPurchaseOrderItems();
        const pendingQtyByVariant = new Map<string, number>();
        for (const poItem of openPOItems) {
            const variantId = poItem.variant;
            if (variantId) {
                const ordered = poItem.quantity_ordered ?? poItem.quantity ?? 0;
                const rec = poItem.quantity_received || 0;
                const pending = Math.max(0, ordered - rec);
                pendingQtyByVariant.set(
                    variantId,
                    (pendingQtyByVariant.get(variantId) || 0) + pending
                );
            }
        }

        // 2b. Fetch open Sales Orders outbound demand (Pending SO)
        const pendingSOByVariant = new Map<string, number>();
        const openSOs = await pb.collection("sales_orders").getFullList<{ id: string; status: string; order_type: string }>({
            filter: `${tenantFilter ? `${tenantFilter} && ` : ""}(order_type = "sales_order") && (status = "draft" || status = "confirmed" || status = "sent")`,
        }).catch(() => []);
        if (openSOs.length > 0) {
            const openOrderIds = new Set(openSOs.map((o) => o.id));
            const soItems = await pb.collection("sales_order_items").getFullList<{
                order: string;
                variant?: string;
                quantity: number;
            }>({ filter: tenantFilter || undefined }).catch(() => []);
            for (const si of soItems) {
                if (!si.variant || !openOrderIds.has(si.order)) continue;
                pendingSOByVariant.set(si.variant, (pendingSOByVariant.get(si.variant) || 0) + (Number(si.quantity) || 0));
            }
        }

        // 3. Fetch vendor_products mapping
        const vendorProducts = await pb.collection("vendor_products").getFullList<{
            vendor: string;
            variant: string;
            vendor_price?: number;
            lead_time_days?: number;
            min_order_qty?: number;
        }>({
            filter: tenantFilter ? tenantFilter : undefined,
        }).catch(() => []);

        const variantToVendorMap = new Map<string, { vendorId: string; vendorPrice?: number; leadTimeDays?: number; minOrderQty?: number }>();
        for (const vp of vendorProducts) {
            if (vp.variant && vp.vendor) {
                variantToVendorMap.set(vp.variant, {
                    vendorId: vp.vendor,
                    vendorPrice: vp.vendor_price ? Number(vp.vendor_price) : undefined,
                    leadTimeDays: vp.lead_time_days ? Number(vp.lead_time_days) : undefined,
                    minOrderQty: vp.min_order_qty ? Number(vp.min_order_qty) : undefined,
                });
            }
        }

        // 4. Fetch variants and parent products
        const variants = await pb.collection("product_variants").getFullList<{
            id: string;
            product: string;
            variant_name: string;
            sku_suffix?: string;
            stock_level?: number;
            low_stock_threshold?: number;
            expand?: {
                product?: {
                    id: string;
                    sku: string;
                    name: string;
                    cost_price?: number;
                    image_url?: string;
                    image_data?: string;
                    is_active?: boolean;
                };
            };
        }>({
            filter: tenantFilter ? `product.is_active = true && ${tenantFilter}` : "product.is_active = true",
            expand: "product",
        });

        const restockItems: RestockItem[] = [];

        for (const v of variants) {
            const prod = v.expand?.product;
            if (!prod) continue;

            const stock = Number(v.stock_level) || 0;
            const pendingPO = pendingQtyByVariant.get(v.id) || 0;
            const pendingSO = pendingSOByVariant.get(v.id) || 0;
            const threshold = Number(v.low_stock_threshold) || 5;
            const vpInfo = variantToVendorMap.get(v.id);

            const decision = computeReorderDecision({
                currentStock: stock,
                pendingPO,
                pendingSO,
                threshold,
                minOrderQty: vpInfo?.minOrderQty,
                leadTimeDays: vpInfo?.leadTimeDays,
            });

            if (decision.needsReorder) {
                const sku = prod.sku && v.sku_suffix ? `${prod.sku}-${v.sku_suffix}` : prod.sku || v.id;
                const vendor = vpInfo ? vendorMap.get(vpInfo.vendorId) : undefined;
                const unitCost = vpInfo?.vendorPrice || Number(prod.cost_price) || 0;

                restockItems.push({
                    productId: prod.id,
                    variantId: v.id,
                    sku,
                    name: prod.name || v.variant_name || "Jewellery Piece",
                    currentStock: stock,
                    pendingPOQuantity: pendingPO,
                    pendingSOQuantity: pendingSO,
                    netAvailable: decision.netAvailable,
                    lowStockThreshold: threshold,
                    minOrderQty: vpInfo?.minOrderQty,
                    leadTimeDays: vpInfo?.leadTimeDays,
                    suggestedQuantity: decision.suggestedQuantity,
                    unitCost,
                    vendorId: vendor?.id,
                    vendorName: vendor?.name || "Unassigned Supplier",
                    vendorPhone: vendor?.phone || undefined,
                    image_url: getProductDisplayImage(prod),
                });
            }
        }

        return groupRestockItemsByVendor(restockItems);
    } catch (err) {
        console.error("Failed to load replenishment queue:", err);
        return [];
    }
}
