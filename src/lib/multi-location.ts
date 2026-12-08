/**
 * Multi-Location Inventory & Stock Management Engine
 * Supports Multi-PoS Counters, Multi-Warehouses, Safe Vaults, and Inter-Location Stock Transfers.
 */

import { pb, ensureAuth, getCurrentTenantEmail, getTenantStorageKey, sanitizeFilter } from "./pocketbase";
import { generateId } from "./utils";

// ============================================
// TYPES
// ============================================

export type LocationType = 'warehouse' | 'pos_store' | 'vault' | 'transit';

export interface InventoryLocation {
    id: string;
    code: string;               // e.g. "POS-MAIN", "WH-01"
    name: string;               // e.g. "Main Counter 1"
    type: LocationType;
    address?: string;
    city?: string;
    state?: string;
    pincode?: string;
    contact_phone?: string;
    gstin?: string;
    is_active: boolean;
    is_default: boolean;        // Default source for initial inventory inward
    allow_pos_sales: boolean;   // Can POS cashiers sell directly from this location?
    parent_location_id?: string; // Optional parent godown/facility for nested hierarchy
    color?: string;             // UI badge styling accent
    account_email?: string;
    created?: string;
    updated?: string;
}

export interface LocationStock {
    location_id: string;
    location_name?: string;
    location_code?: string;
    location_type?: LocationType;
    quantity: number;
    reserved_quantity: number;
    available_quantity: number;
    min_threshold?: number;
    updated_at?: string;
}

export interface StockTransferItem {
    product_id: string;
    variant_id: string;
    sku: string;
    name: string;
    requested_quantity: number;
    dispatched_quantity: number;
    received_quantity: number;
    unit_cost?: number;
    barcode?: string;
}

export type TransferStatus = 'draft' | 'dispatched' | 'in_transit' | 'received' | 'cancelled';

export interface StockTransfer {
    id: string;
    transfer_number: string;     // e.g. "TRF-202610-001"
    source_location_id: string;
    source_location_name?: string;
    destination_location_id: string;
    destination_location_name?: string;
    status: TransferStatus;
    items: StockTransferItem[];
    challan_id?: string;         // Linked GST Delivery Challan
    challan_number?: string;
    eway_bill_number?: string;
    carrier?: string;            // e.g. "ST Courier", "Internal Van", "Staff Carry"
    tracking_awb?: string;
    notes?: string;
    dispatched_by?: string;
    dispatched_at?: string;
    received_by?: string;
    received_at?: string;
    account_email?: string;
    created: string;
    updated: string;
}

// ============================================
// DEFAULT ENTERPRISE LOCATIONS (CLEAN GENERIC DEFAULTS)
// ============================================

export function getDefaultLocations(): InventoryLocation[] {
    const userEmail = getCurrentTenantEmail();
    return [
        {
            id: "loc_pos_main",
            code: "POS-MAIN",
            name: "Main Counter",
            type: "pos_store",
            address: "",
            city: "",
            state: "",
            pincode: "",
            contact_phone: "",
            is_active: true,
            is_default: true,
            allow_pos_sales: true,
            color: "emerald",
            account_email: userEmail,
        },
    ];
}

export const DEFAULT_LOCATIONS: InventoryLocation[] = getDefaultLocations();

const getLocationsStorageKey = () => getTenantStorageKey("luminila_inventory_locations_v1");
const getTransfersStorageKey = () => getTenantStorageKey("luminila_stock_transfers_v1");
const getProductLocStockKey = () => getTenantStorageKey("luminila_product_location_stocks_v1");

/**
 * Tenant scope for every filter. Refuses to run without one rather than
 * matching shared/legacy rows cross-tenant with an empty predicate (BNK-11).
 */
function tenantScope(): string {
    const email = String(getCurrentTenantEmail() || "").trim().toLowerCase();
    if (!email) {
        throw new Error("No tenant is selected; refusing an unscoped inventory operation.");
    }
    return email;
}

/** True only when the collection itself is absent (older/local installs). */
function isMissingCollection(err: unknown): boolean {
    return (err as { status?: number })?.status === 404;
}

// ============================================
// LOCATION SERVICE APIS
// ============================================

/**
 * Get all active locations with local storage caching and PocketBase sync
 */
export async function getInventoryLocations(): Promise<InventoryLocation[]> {
    ensureAuth();
    const userEmail = tenantScope();
    const storageKey = getLocationsStorageKey();

    // 1. Try PocketBase
    try {
        const records = await pb.collection("inventory_locations").getFullList<InventoryLocation>({
            filter: `is_active = true && account_email = "${sanitizeFilter(userEmail)}"`,
            sort: "name",
        });
        if (records && records.length > 0) {
            if (typeof window !== "undefined") {
                localStorage.setItem(storageKey, JSON.stringify(records));
            }
            return records;
        }
    } catch {
        // Fallback to cache/defaults if collection doesn't exist yet
    }

    // 2. Read from local cache
    if (typeof window !== "undefined") {
        const cached = localStorage.getItem(storageKey);
        if (cached) {
            try {
                const parsed = JSON.parse(cached);
                if (Array.isArray(parsed) && parsed.length > 0) {
                    return parsed;
                }
            } catch {}
        }
        const fallback = getDefaultLocations();
        localStorage.setItem(storageKey, JSON.stringify(fallback));
        return fallback;
    }

    return getDefaultLocations();
}

/**
 * Raw registry read WITHOUT the POS-MAIN/default fallback: returns [] when
 * nothing has been configured, so callers (tray-location editors) can fall
 * back to the legacy preset list themselves.
 */
export async function getManagedLocations(opts?: { includeInactive?: boolean }): Promise<InventoryLocation[]> {
    ensureAuth();
    const userEmail = tenantScope();
    const activeOnly = !(opts?.includeInactive);
    const filter = `account_email = "${sanitizeFilter(userEmail)}"${activeOnly ? " && is_active = true" : ""}`;
    try {
        const records = await pb.collection("inventory_locations").getFullList<InventoryLocation>({
            filter,
            sort: "code",
        });
        return records ?? [];
    } catch (err) {
        if (isMissingCollection(err)) return [];
        throw err;
    }
}

/**
 * Hard-delete a location row and drop it from the tenant cache. Products
 * already storing its code keep the raw string (labels print it as-is).
 */
export async function deleteInventoryLocation(id: string): Promise<void> {
    ensureAuth();
    try {
        await pb.collection("inventory_locations").delete(id);
    } catch (err) {
        if (!isMissingCollection(err)) throw err;
    }
    if (typeof window !== "undefined") {
        const storageKey = getLocationsStorageKey();
        const cached = localStorage.getItem(storageKey);
        if (cached) {
            try {
                const parsed = JSON.parse(cached);
                if (Array.isArray(parsed)) {
                    localStorage.setItem(storageKey, JSON.stringify(parsed.filter((l) => (l as InventoryLocation).id !== id)));
                }
            } catch {}
        }
    }
}

/**
 * Get POS-eligible selling locations (Counters and Stores)
 */
export async function getPOSLocations(): Promise<InventoryLocation[]> {
    const all = await getInventoryLocations();
    return all.filter((l) => l.is_active && l.allow_pos_sales);
}

/**
 * Get Warehouses and Vaults
 */
export async function getWarehouseLocations(): Promise<InventoryLocation[]> {
    const all = await getInventoryLocations();
    return all.filter((l) => l.is_active && (l.type === "warehouse" || l.type === "vault"));
}

/**
 * Create or save a new location
 */
export async function saveInventoryLocation(loc: Partial<InventoryLocation>): Promise<InventoryLocation> {
    ensureAuth();
    const userEmail = tenantScope();
    const storageKey = getLocationsStorageKey();
    const id = loc.id || `loc_${generateId()}`;
    const fullLoc: InventoryLocation = {
        id,
        code: loc.code?.toUpperCase() || `LOC-${Date.now().toString(36).toUpperCase()}`,
        name: loc.name || "Unnamed Facility",
        type: loc.type || "warehouse",
        address: loc.address || "",
        city: loc.city || "",
        state: loc.state || "",
        pincode: loc.pincode || "",
        contact_phone: loc.contact_phone || "",
        gstin: loc.gstin || "",
        is_active: loc.is_active ?? true,
        is_default: loc.is_default ?? false,
        allow_pos_sales: loc.allow_pos_sales ?? (loc.type === "pos_store"),
        parent_location_id: loc.parent_location_id || "",
        color: loc.color || (loc.type === "pos_store" ? "emerald" : "blue"),
        account_email: userEmail,
        updated: new Date().toISOString(),
    };

    // Try PocketBase
    try {
        if (loc.id) {
            await pb.collection("inventory_locations").update(id, fullLoc);
        } else {
            // PB mints the id on create (15-char); a client-supplied
            // "loc_<uuid>" id is rejected with 400 "Failed to create record".
            const { id: _clientIgnored, ...createPayload } = fullLoc;
            const created = await pb.collection("inventory_locations").create(createPayload);
            fullLoc.id = created.id;
        }
    } catch (err) {
        // A failed write used to be swallowed and reported as success through
        // the local mirror. Only a missing collection may fall back to the
        // tenant cache; every other error surfaces to the caller (BNK-12).
        if (!isMissingCollection(err)) throw err;
        console.warn("inventory_locations is unavailable; keeping the location in the tenant cache only:", err);
    }

    if (typeof window !== "undefined") {
        const existing = await getInventoryLocations();
        const updated = existing.filter((l) => l.id !== fullLoc.id);
        updated.push(fullLoc);
        localStorage.setItem(storageKey, JSON.stringify(updated));
    }

    return fullLoc;
}

// ============================================
// PER-LOCATION STOCK MANAGEMENT
// ============================================

export type LocationStockMap = Record<string, Record<string, number>>; // { [variantOrProductId]: { [locationId]: quantity } }

interface LocationStockRecord {
    id: string;
    account_email?: string;
    location: string;
    variant: string;
    product?: string;
    quantity: number;
    reserved_quantity?: number;
    min_threshold?: number;
}

export interface LocationSplitInput {
    location_id: string;
    quantity: number;
}

export interface GodownSummaryRow {
    location: InventoryLocation;
    depth: number;
    parentName?: string;
    skuCount: number;
    totalUnits: number;
    lowStockCount: number;
    stockValue: number;
}

function getLocalStockMap(): LocationStockMap {
    if (typeof window !== "undefined") {
        const raw = localStorage.getItem(getProductLocStockKey());
        if (raw) {
            try {
                return JSON.parse(raw);
            } catch {}
        }
    }
    return {};
}

function saveLocalStockMap(map: LocationStockMap) {
    if (typeof window !== "undefined") {
        localStorage.setItem(getProductLocStockKey(), JSON.stringify(map));
    }
}

async function fetchLocationStocksForItem(itemId: string, userEmail: string): Promise<LocationStockRecord[] | null> {
    try {
        const rows = await pb.collection("location_stocks").getFullList<LocationStockRecord>({
            filter: `variant = "${sanitizeFilter(itemId)}" && account_email = "${sanitizeFilter(userEmail)}"`,
        });
        return rows.filter((r) => !r.account_email || r.account_email.toLowerCase() === userEmail);
    } catch (err) {
        if (isMissingCollection(err)) return null;
        throw err;
    }
}

async function upsertLocationStockPB(params: {
    userEmail: string;
    locationId: string;
    variantId: string;
    productId?: string;
    quantity: number;
    existingRow?: LocationStockRecord;
}): Promise<void> {
    const { userEmail, locationId, variantId, productId, quantity, existingRow } = params;
    if (existingRow) {
        if (existingRow.account_email && existingRow.account_email.toLowerCase() !== userEmail) {
            throw new Error("Location stock row does not belong to this store.");
        }
        await pb.collection("location_stocks").update(existingRow.id, { quantity });
    } else {
        await pb.collection("location_stocks").create({
            account_email: userEmail,
            location: locationId,
            variant: variantId,
            product: productId || "",
            quantity,
            reserved_quantity: 0,
            min_threshold: 0,
        });
    }
}

/**
 * Pure validation for GRN / inward split across multiple godowns.
 */
export function validateLocationSplits(
    totalQty: number,
    splits: LocationSplitInput[]
): { valid: boolean; error?: string; normalized: LocationSplitInput[] } {
    const expected = Number(totalQty);
    if (!Number.isFinite(expected) || expected <= 0) {
        return { valid: false, error: "Total quantity must be positive", normalized: [] };
    }
    const merged = new Map<string, number>();
    for (const s of splits || []) {
        const locId = String(s.location_id || "").trim();
        const qty = Number(s.quantity);
        if (!locId) return { valid: false, error: "Each split must specify a godown", normalized: [] };
        if (!Number.isFinite(qty) || qty < 0) {
            return { valid: false, error: "Split quantities cannot be negative", normalized: [] };
        }
        if (qty === 0) continue;
        merged.set(locId, (merged.get(locId) || 0) + qty);
    }
    const normalized = Array.from(merged.entries()).map(([location_id, quantity]) => ({ location_id, quantity }));
    const sum = normalized.reduce((acc, s) => acc + s.quantity, 0);
    if (Math.abs(sum - expected) > 1e-6) {
        return {
            valid: false,
            error: `Split total (${sum}) must equal received quantity (${expected})`,
            normalized,
        };
    }
    return { valid: true, normalized };
}

/**
 * Get breakdown of stock levels across all locations for a product or variant.
 * Reads PocketBase `location_stocks` first; if no breakdown has been logged yet,
 * attributes total globalStock to the default location so existing inventory is preserved.
 */
export async function getProductLocationStockBreakdown(
    itemId: string,
    globalStock: number = 0
): Promise<LocationStock[]> {
    const locations = await getInventoryLocations();
    let userEmail = "";
    try {
        userEmail = tenantScope();
    } catch {
        userEmail = "";
    }

    let itemStocks: Record<string, number> = {};
    if (userEmail) {
        const pbRows = await fetchLocationStocksForItem(itemId, userEmail).catch(() => null);
        if (pbRows && pbRows.length > 0) {
            for (const row of pbRows) {
                itemStocks[row.location] = Number(row.quantity || 0);
            }
            const cache = getLocalStockMap();
            cache[itemId] = itemStocks;
            saveLocalStockMap(cache);
        } else {
            itemStocks = getLocalStockMap()[itemId] || {};
        }
    } else {
        itemStocks = getLocalStockMap()[itemId] || {};
    }

    const hasAnyStockRecorded = Object.keys(itemStocks).length > 0;

    return locations.map((loc) => {
        let qty = 0;
        if (hasAnyStockRecorded) {
            qty = Number(itemStocks[loc.id] || 0);
        } else if (loc.is_default) {
            qty = globalStock;
        }

        return {
            location_id: loc.id,
            location_name: loc.name,
            location_code: loc.code,
            location_type: loc.type,
            quantity: qty,
            reserved_quantity: 0,
            available_quantity: qty,
        };
    });
}

/**
 * Get available stock at a specific location
 */
export async function getLocationStock(
    itemId: string,
    locationId: string,
    globalStock: number = 0
): Promise<number> {
    const breakdown = await getProductLocationStockBreakdown(itemId, globalStock);
    const match = breakdown.find((b) => b.location_id === locationId);
    return match ? match.quantity : 0;
}

/** Live stock for a variant/product id, used only to seed a first per-location entry. */
async function readGlobalStock(itemId: string): Promise<number> {
    try {
        const variant = await pb.collection("product_variants").getOne<{ stock_level?: number }>(itemId);
        return Math.max(0, Number(variant.stock_level) || 0);
    } catch {
        return 0;
    }
}

/**
 * Adjust stock at a specific location (e.g. after POS sale, GRN inward, or manual count).
 * Persists authoritatively to PocketBase `location_stocks`, keeping tenant-scoped localStorage as cache.
 */
export async function adjustLocationStock(
    itemId: string,
    locationId: string,
    delta: number,
    reason: string = "POS Sale",
    globalStock?: number,
    productId?: string
): Promise<{ newLocationStock: number; newTotalStock: number; shortfall: number }> {
    const userEmail = tenantScope();
    const pbRows = await fetchLocationStocksForItem(itemId, userEmail);
    const stockMap = getLocalStockMap();

    // Hydrate current balances from PocketBase when collection is available
    const rowByLoc = new Map<string, LocationStockRecord>();
    const currentBalances: Record<string, number> = {};
    if (pbRows !== null) {
        for (const row of pbRows) {
            rowByLoc.set(row.location, row);
            currentBalances[row.location] = Number(row.quantity || 0);
        }
    } else {
        Object.assign(currentBalances, stockMap[itemId] || {});
    }

    if (Object.keys(currentBalances).length === 0) {
        const locations = await getInventoryLocations();
        const defaultLoc = locations.find((l) => l.is_default) || locations[0];
        const seedTotal = globalStock !== undefined
            ? Math.max(0, Number(globalStock) || 0)
            : await readGlobalStock(itemId);

        if (defaultLoc) {
            currentBalances[defaultLoc.id] = seedTotal;
            if (delta < 0 && locationId !== defaultLoc.id) {
                const moved = Math.min(seedTotal, -delta);
                currentBalances[defaultLoc.id] = seedTotal - moved;
                currentBalances[locationId] = moved;
            }
            if (pbRows !== null) {
                for (const [locId, qty] of Object.entries(currentBalances)) {
                    await upsertLocationStockPB({
                        userEmail,
                        locationId: locId,
                        variantId: itemId,
                        productId,
                        quantity: qty,
                        existingRow: rowByLoc.get(locId),
                    });
                }
                const refreshed = await fetchLocationStocksForItem(itemId, userEmail);
                rowByLoc.clear();
                for (const r of refreshed || []) rowByLoc.set(r.location, r);
            }
        }
    }

    const currentLocQty = Number(currentBalances[locationId] || 0);
    const requestedQty = currentLocQty + delta;
    const updatedLocQty = Math.max(0, requestedQty);
    const shortfall = requestedQty < 0 ? Math.abs(requestedQty) : 0;
    currentBalances[locationId] = updatedLocQty;

    if (pbRows !== null) {
        await upsertLocationStockPB({
            userEmail,
            locationId,
            variantId: itemId,
            productId,
            quantity: updatedLocQty,
            existingRow: rowByLoc.get(locationId),
        });
    }

    stockMap[itemId] = currentBalances;
    saveLocalStockMap(stockMap);

    const newTotalStock = Object.values(currentBalances).reduce((sum, q) => sum + Number(q || 0), 0);

    try {
        await pb.collection("activity_logs").create({
            account_email: userEmail,
            action: delta < 0 ? "STOCK_DEDUCT_LOCATION" : "STOCK_ADD_LOCATION",
            entity_type: "inventory_location_stock",
            entity_id: itemId,
            description: `${reason}: ${delta > 0 ? "+" : ""}${delta} units at location ${locationId}. Balance: ${updatedLocQty}`,
            metadata: JSON.stringify({ itemId, locationId, delta, balance: updatedLocQty }),
        }).catch(() => {});
    } catch {}

    return {
        newLocationStock: updatedLocQty,
        newTotalStock,
        shortfall,
    };
}

/**
 * Allocate received stock across one or more godowns with rollback on partial failure.
 */
export async function allocateStockToLocations(params: {
    variantId: string;
    productId?: string;
    splits?: LocationSplitInput[];
    fallbackLocationId?: string;
    totalQty: number;
    reason: string;
    globalStockBefore?: number;
}): Promise<LocationSplitInput[]> {
    const locations = await getInventoryLocations();
    const defaultLoc = locations.find((l) => l.is_default) || locations[0];
    let targetSplits: LocationSplitInput[];

    if (params.splits && params.splits.length > 0) {
        const check = validateLocationSplits(params.totalQty, params.splits);
        if (!check.valid) throw new Error(check.error || "Invalid godown split");
        targetSplits = check.normalized;
    } else {
        const locId = params.fallbackLocationId || defaultLoc?.id;
        if (!locId) return [];
        targetSplits = [{ location_id: locId, quantity: params.totalQty }];
    }

    const applied: LocationSplitInput[] = [];
    try {
        for (const split of targetSplits) {
            await adjustLocationStock(
                params.variantId,
                split.location_id,
                split.quantity,
                params.reason,
                params.globalStockBefore,
                params.productId
            );
            applied.push(split);
        }
    } catch (err) {
        for (const done of applied.reverse()) {
            await adjustLocationStock(
                params.variantId,
                done.location_id,
                -done.quantity,
                `${params.reason} (Rollback)`,
                undefined,
                params.productId
            ).catch(() => {});
        }
        throw err;
    }
    return targetSplits;
}

/**
 * Pure hierarchy + rollup helper for Godown Stock Summary.
 */
export function buildGodownHierarchySummary(
    locations: InventoryLocation[],
    stockRows: Array<{ location: string; variant: string; quantity: number }>,
    variantCostMap: Map<string, { cost: number; lowThreshold: number }>
): GodownSummaryRow[] {
    const byId = new Map(locations.map((l) => [l.id, l]));
    const depthOf = (loc: InventoryLocation, seen = new Set<string>()): number => {
        if (!loc.parent_location_id || seen.has(loc.id)) return 0;
        const parent = byId.get(loc.parent_location_id);
        if (!parent) return 0;
        seen.add(loc.id);
        return 1 + depthOf(parent, seen);
    };

    const childrenByParent = new Map<string, InventoryLocation[]>();
    const roots: InventoryLocation[] = [];
    for (const loc of locations) {
        if (loc.parent_location_id && byId.has(loc.parent_location_id)) {
            const list = childrenByParent.get(loc.parent_location_id) || [];
            list.push(loc);
            childrenByParent.set(loc.parent_location_id, list);
        } else {
            roots.push(loc);
        }
    }

    const ordered: InventoryLocation[] = [];
    const visit = (loc: InventoryLocation) => {
        ordered.push(loc);
        const kids = (childrenByParent.get(loc.id) || []).sort((a, b) => a.name.localeCompare(b.name));
        for (const kid of kids) visit(kid);
    };
    roots.sort((a, b) => a.name.localeCompare(b.name)).forEach(visit);

    const rowsByLoc = new Map<string, Array<{ variant: string; quantity: number }>>();
    for (const row of stockRows) {
        const list = rowsByLoc.get(row.location) || [];
        list.push(row);
        rowsByLoc.set(row.location, list);
    }

    return ordered.map((loc) => {
        const rows = rowsByLoc.get(loc.id) || [];
        const skus = new Set<string>();
        let totalUnits = 0;
        let lowStockCount = 0;
        let stockValue = 0;
        for (const r of rows) {
            const qty = Math.max(0, Number(r.quantity) || 0);
            if (qty > 0) skus.add(r.variant);
            totalUnits += qty;
            const meta = variantCostMap.get(r.variant);
            const cost = meta?.cost || 0;
            const thresh = meta?.lowThreshold || 5;
            stockValue += qty * cost;
            if (qty > 0 && qty <= thresh) lowStockCount += 1;
        }
        return {
            location: loc,
            depth: depthOf(loc),
            parentName: loc.parent_location_id ? byId.get(loc.parent_location_id)?.name : undefined,
            skuCount: skus.size,
            totalUnits,
            lowStockCount,
            stockValue: Math.round(stockValue * 100) / 100,
        };
    });
}

/**
 * Aggregate per-godown SKU count, total units, low-stock count, and cost valuation.
 */
export async function getGodownStockSummary(): Promise<GodownSummaryRow[]> {
    ensureAuth();
    const userEmail = tenantScope();
    const locations = await getInventoryLocations();

    let pbStockRows: LocationStockRecord[] = [];
    try {
        const rows = await pb.collection("location_stocks").getFullList<LocationStockRecord>({
            filter: `account_email = "${sanitizeFilter(userEmail)}"`,
        });
        pbStockRows = rows.filter((r) => !r.account_email || r.account_email.toLowerCase() === userEmail);
    } catch (err) {
        if (!isMissingCollection(err)) throw err;
    }

    const variants = await pb.collection("product_variants").getFullList<{
        id: string;
        stock_level?: number;
        low_stock_threshold?: number;
        account_email?: string;
        expand?: { product?: { is_active?: boolean; cost_price?: number; base_price?: number } };
    }>({
        filter: `product.is_active = true && account_email = "${sanitizeFilter(userEmail)}"`,
        expand: "product",
    }).catch(() => []);

    const variantCostMap = new Map<string, { cost: number; lowThreshold: number }>();
    const defaultLoc = locations.find((l) => l.is_default) || locations[0];
    const variantsWithLocationRows = new Set(pbStockRows.map((r) => r.variant));

    const effectiveRows: Array<{ location: string; variant: string; quantity: number }> = pbStockRows.map((r) => ({
        location: r.location,
        variant: r.variant,
        quantity: Number(r.quantity || 0),
    }));

    for (const v of variants) {
        if (v.account_email && v.account_email.toLowerCase() !== userEmail) continue;
        if (!v.expand?.product || v.expand.product.is_active === false) continue;
        const cost = Number(v.expand.product.cost_price ?? 0) || 0;
        const lowThreshold = Number(v.low_stock_threshold ?? 5) || 5;
        variantCostMap.set(v.id, { cost, lowThreshold });

        if (!variantsWithLocationRows.has(v.id) && defaultLoc && Number(v.stock_level || 0) > 0) {
            effectiveRows.push({
                location: defaultLoc.id,
                variant: v.id,
                quantity: Number(v.stock_level || 0),
            });
        }
    }

    return buildGodownHierarchySummary(locations, effectiveRows, variantCostMap);
}

// ============================================
// INTER-LOCATION STOCK TRANSFERS
// ============================================

export async function getStockTransfers(): Promise<StockTransfer[]> {
    ensureAuth();
    const userEmail = tenantScope();
    const storageKey = getTransfersStorageKey();

    try {
        const records = await pb.collection("inventory_transfers").getFullList<StockTransfer>({
            filter: `account_email = "${sanitizeFilter(userEmail)}"`,
            sort: "-created",
        });
        if (records && records.length > 0) {
            if (typeof window !== "undefined") {
                localStorage.setItem(storageKey, JSON.stringify(records));
            }
            return records;
        }
    } catch {}

    if (typeof window !== "undefined") {
        const raw = localStorage.getItem(storageKey);
        if (raw) {
            try {
                return JSON.parse(raw);
            } catch {}
        }
    }
    return [];
}

/**
 * Create a new Inter-Location Stock Transfer Order
 */
export async function createStockTransfer(params: {
    sourceLocationId: string;
    destinationLocationId: string;
    items: {
        productId: string;
        variantId: string;
        sku: string;
        name: string;
        quantity: number;
        unitCost?: number;
        barcode?: string;
    }[];
    notes?: string;
    carrier?: string;
    trackingAwb?: string;
    generateChallan?: boolean;
}): Promise<StockTransfer> {
    const locations = await getInventoryLocations();
    const source = locations.find((l) => l.id === params.sourceLocationId);
    const dest = locations.find((l) => l.id === params.destinationLocationId);

    if (!source || !dest) {
        throw new Error("Invalid source or destination location");
    }
    if (params.sourceLocationId === params.destinationLocationId) {
        throw new Error("Source and destination locations cannot be the same");
    }
    if (!params.items || params.items.length === 0) {
        throw new Error("Transfer must include at least one item");
    }

    const now = new Date();
    const userEmail = tenantScope();
    const storageKey = getTransfersStorageKey();
    const transferSeq = `TRF-${now.getFullYear()}${(now.getMonth() + 1).toString().padStart(2, "0")}-${Math.floor(1000 + Math.random() * 9000)}`;

    const transferItems: StockTransferItem[] = params.items.map((it) => ({
        product_id: it.productId,
        variant_id: it.variantId,
        sku: it.sku,
        name: it.name,
        requested_quantity: it.quantity,
        dispatched_quantity: it.quantity,
        received_quantity: 0,
        unit_cost: it.unitCost || 0,
        barcode: it.barcode || "",
    }));

    const transfer: StockTransfer = {
        id: `trf_${generateId()}`,
        transfer_number: transferSeq,
        source_location_id: source.id,
        source_location_name: source.name,
        destination_location_id: dest.id,
        destination_location_name: dest.name,
        status: "dispatched",
        items: transferItems,
        carrier: params.carrier || "Internal Store Courier",
        tracking_awb: params.trackingAwb || "",
        notes: params.notes || `Replenishment from ${source.name} to ${dest.name}`,
        dispatched_by: pb.authStore.model?.email || "Store Admin",
        dispatched_at: now.toISOString(),
        account_email: userEmail,
        created: now.toISOString(),
        updated: now.toISOString(),
    };

    // 1. Persist the transfer before touching stock: the old order debited the
    //    source and then swallowed a failed create, losing the units with no
    //    transfer record (BNK-4/BNK-12).
    let pbPersisted = false;
    try {
        // INV-2: PocketBase generates the id and the timestamps. The client id
        // `trf_…` failed its id pattern, so every transfer was rejected.
        const persistable: Record<string, unknown> = { ...transfer };
        delete persistable.id;
        delete persistable.created;
        delete persistable.updated;
        const record = await pb.collection("inventory_transfers").create(persistable);
        if (record && record.id) {
            transfer.id = record.id;
        }
        pbPersisted = true;
    } catch (err) {
        if (!isMissingCollection(err)) throw err;
        console.warn("inventory_transfers is unavailable; keeping the transfer in the tenant cache only:", err);
    }

    // 2. Deduct source stock. A shortfall (or any error) reverses the
    //    deductions applied so far and removes the transfer, so the ledger and
    //    the register cannot disagree (BNK-4).
    const appliedDeductions: { itemId: string; quantity: number }[] = [];
    try {
        for (const item of transferItems) {
            const idToDeduct = item.variant_id || item.product_id;
            const result = await adjustLocationStock(
                idToDeduct,
                source.id,
                -item.dispatched_quantity,
                `Stock Transfer Out [${transferSeq}] to ${dest.name}`
            );
            appliedDeductions.push({
                itemId: idToDeduct,
                // Only the units actually deducted can be restored: a clamped
                // deduction applied less than the requested quantity.
                quantity: item.dispatched_quantity - result.shortfall,
            });
            if (result.shortfall > 0) {
                throw new Error(
                    `Insufficient stock for ${item.name || item.sku} at ${source.name}: ${result.shortfall} unit(s) short`
                );
            }
        }
    } catch (deductErr) {
        for (const applied of appliedDeductions.reverse()) {
            await adjustLocationStock(
                applied.itemId,
                source.id,
                applied.quantity,
                `Stock Transfer Rollback [${transferSeq}]`
            ).catch((rollbackErr) =>
                console.error("Stock transfer rollback failed:", rollbackErr)
            );
        }
        if (pbPersisted) {
            await pb.collection("inventory_transfers").delete(transfer.id).catch((deleteErr) =>
                console.error("Could not remove the rolled-back transfer:", deleteErr)
            );
        }
        throw deductErr;
    }

    if (typeof window !== "undefined") {
        const existing = await getStockTransfers();
        // The PB read already contains the row we just wrote; replace by id
        // rather than unshifting a second copy.
        const others = existing.filter((t) => t.id !== transfer.id);
        localStorage.setItem(storageKey, JSON.stringify([transfer, ...others]));
    }

    return transfer;
}

/**
 * Receive items at destination location and reconcile stock
 */
export async function receiveStockTransfer(
    transferId: string,
    receivedItems?: { variantId: string; quantity: number }[]
): Promise<StockTransfer> {
    const transfers = await getStockTransfers();
    const storageKey = getTransfersStorageKey();
    const transfer = transfers.find((t) => t.id === transferId);

    if (!transfer) {
        throw new Error("Transfer order not found");
    }
    if (transfer.status === "received") {
        throw new Error("Transfer has already been fully received");
    }
    // Only a dispatched/in-transit transfer can be received; accepting a
    // cancelled one minted destination stock for goods never dispatched (BNK-5).
    if (transfer.status !== "dispatched" && transfer.status !== "in_transit") {
        throw new Error(`A ${transfer.status} transfer cannot be received`);
    }

    const now = new Date().toISOString();

    // Clamp every received quantity to [0, dispatched] so a bad payload cannot
    // receive more than left the source (BNK-5).
    // Key by LINE INDEX, not variant id: a manifest can repeat the same SKU,
    // and a variant-keyed map collapsed the last write then applied it to every
    // line — receiving +3 +3 = +6 for a 5-unit dispatch (H-07).
    const receivedQuantities = new Map<number, number>();
    for (const [index, item] of transfer.items.entries()) {
        const dispatched = Math.max(0, Number(item.dispatched_quantity) || 0);
        // Index-first only when that entry belongs to this line; a partial
        // variant-keyed payload must not credit line A with line B's quantity.
        const byIndex = receivedItems?.[index];
        const requested =
            (byIndex && byIndex.variantId === item.variant_id ? byIndex.quantity : undefined) ??
            receivedItems?.find((r) => r.variantId === item.variant_id)?.quantity;
        const requestedNumber = requested === undefined ? dispatched : Number(requested);
        const receivedQty = Number.isFinite(requestedNumber)
            ? Math.min(dispatched, Math.max(0, requestedNumber))
            : dispatched;
        receivedQuantities.set(index, receivedQty);
    }

    // Persist the status change before stock moves: a failed write used to be
    // swallowed after destination stock was already minted (BNK-12).
    try {
        await pb.collection("inventory_transfers").update(transfer.id, {
            status: "received",
            received_by: pb.authStore.model?.email || "Store Manager",
            received_at: now,
            items: transfer.items.map((item, index) => ({
                ...item,
                received_quantity: receivedQuantities.get(index) ?? 0,
            })),
        });
    } catch (err) {
        if (!isMissingCollection(err)) throw err;
        console.warn("inventory_transfers is unavailable; receiving into the tenant cache only:", err);
    }

    // Reconcile and add stock to destination location
    for (const [index, item] of transfer.items.entries()) {
        const receivedQty = receivedQuantities.get(index) ?? 0;
        item.received_quantity = receivedQty;

        if (receivedQty <= 0) continue;
        const idToAdd = item.variant_id || item.product_id;
        await adjustLocationStock(
            idToAdd,
            transfer.destination_location_id,
            receivedQty,
            `Stock Transfer In [${transfer.transfer_number}] from ${transfer.source_location_name}`
        );
    }

    transfer.status = "received";
    transfer.received_by = pb.authStore.model?.email || "Store Manager";
    transfer.received_at = now;
    transfer.updated = now;

    if (typeof window !== "undefined") {
        localStorage.setItem(storageKey, JSON.stringify(transfers));
    }

    return transfer;
}
