/**
 * Product Service Layer
 * CRUD operations for products and variants using PocketBase
 */

import { accountScopeEmail, pb, getCurrentTenantEmail, sanitizeFilter } from './pocketbase';

/** `&& account_email = "…"` for queries under a superuser client, or '' when unauthenticated. */
function tenantClause(): string {
    const tenant = accountScopeEmail();
    return tenant ? ` && account_email = "${sanitizeFilter(tenant)}"` : '';
}

// ===========================================
// TYPES
// ===========================================

export const STORAGE_LOCATIONS = [
    'Showcase Tray A',
    'Showcase Tray B',
    'Counter 1',
    'Counter 2',
    'Safe Vault 1',
    'Safe Vault 2',
    'Wholesale Warehouse',
    'Backroom Locker',
] as const;

export type StorageLocation = typeof STORAGE_LOCATIONS[number];

export type ProductAngleSlot = 'HERO' | 'MACR' | 'REVR' | 'SCAL';
export type ProductGalleryAngles = Partial<Record<ProductAngleSlot, string>>;

export interface Product {
    id: string;
    sku: string;
    name: string;
    description?: string;
    base_price: number;
    cost_price?: number;
    channel_prices?: Record<string, number>;
    category?: string;
    image_url?: string;
    image_data?: string;
    gallery_angles?: ProductGalleryAngles;
    barcode?: string;
    hsn_code?: string;
    /** Imitation / fashion craft attributes (Vasy-aligned; live columns craft/plating/occasion/base_metal). */
    craft?: string;
    plating?: string;
    occasion?: string;
    base_metal?: string;
    /** GST percentage; 0/absent means "use the category default". */
    gst_rate?: number;
    /** DB-persisted product GST rate (products.tax_rate); preferred over gst_rate. */
    tax_rate?: number;
    /** Explicit 0% GST (exempt), distinct from an unset gst_rate. */
    gst_exempt?: boolean;
    base_unit?: string;
    alternate_unit?: string;
    unit_conversion_factor?: number;
    track_batches?: boolean;
    track_serials?: boolean;
    valuation_method?: 'weighted_avg' | 'fifo' | 'lifo' | 'last_purchase' | 'standard';
    location?: string;
    account_email?: string;
    is_active: boolean;
    is_bundle?: boolean;
    bundle_items?: Array<{
        product_id: string;
        sku: string;
        name: string;
        quantity: number;
        image?: string;
        default_price?: number;
    }>;
    created: string;
    updated: string;
}

/**
 * Resilient image resolver: prioritizes base64 image_data or clean web URLs,
 * gracefully filtering out broken WhatsApp encrypted MMS3 CDN tokens.
 */
export function getProductDisplayImage(p?: { image_data?: string | null; image_url?: string | null } | null): string | null {
    if (!p) return null;
    if (p.image_data && p.image_data.length > 20) return p.image_data;
    if (p.image_url && !p.image_url.includes('whatsapp.net')) return p.image_url;
    return null;
}

export interface ProductVariant {
    id: string;
    product: string; // Relation
    account_email?: string;
    variant_name: string;
    sku_suffix?: string;
    price_adjustment?: number;
    channel_prices?: Record<string, number>;
    stock_level: number;
    low_stock_threshold?: number;
    size?: string;
    color?: string;
    material?: string;
    created: string;
    updated: string;
    // Expanded
    expand?: {
        product?: Product;
    };
}

// Flat structure often used in UI
export interface ProductWithVariant extends Product {
    variant_id: string;
    variant_name: string;
    full_sku: string;
    price: number;
    price_adjustment?: number;
    stock: number;
    channel_prices?: Record<string, number>;
}

// ===========================================
// PRODUCT CRUD
// ===========================================

export async function getProducts(filters?: {
    category?: string;
    search?: string;
    activeOnly?: boolean;
    location?: string;
}): Promise<Product[]> {
    try {
        const filterParts: string[] = [];
        if (filters?.activeOnly !== false) { // Default to true
            filterParts.push('is_active=true');
        }
        // INV-4: scope by the account, not the login address — a staff member's
        // personal email owns no rows, which showed them an empty inventory.
        const scope = accountScopeEmail();
        if (scope) {
            filterParts.push(`account_email="${sanitizeFilter(scope)}"`);
        }
        if (filters?.category && filters.category !== 'All') {
            filterParts.push(`category="${sanitizeFilter(filters.category)}"`);
        }
        if (filters?.location && filters.location !== 'All') {
            filterParts.push(`location="${sanitizeFilter(filters.location)}"`);
        }
        if (filters?.search) {
            const s = sanitizeFilter(filters.search);
            filterParts.push(`(name~"${s}" || sku~"${s}" || barcode~"${s}")`);
        }

        const records = await pb.collection('products').getFullList<Product>({
            filter: filterParts.join(' && '),
            sort: 'name',
            expand: 'category'
        });
        return records;
    } catch (error) {
        console.error('Error fetching products:', error);
        return [];
    }
}

export async function getProduct(id: string): Promise<Product | null> {
    try {
        const record = await pb.collection('products').getOne<Product>(id);
        return record;
    } catch {
        return null;
    }
}

export async function createProduct(product: Omit<Product, 'id' | 'created' | 'updated'>): Promise<Product> {
    try {
        // Stamp ownership explicitly: `pb.beforeSend` only covers the browser
        // client, and an unstamped product would never appear in the tenant's
        // own `getProducts()` list (INV-01).
        const record = await pb.collection('products').create({
            ...product,
            account_email: getCurrentTenantEmail(),
        });
        return record as unknown as Product;
    } catch (error) {
        throw error;
    }
}

export async function updateProduct(id: string, updates: Partial<Product>): Promise<Product> {
    try {
        const record = await pb.collection('products').update(id, updates);
        return record as unknown as Product;
    } catch (error) {
        throw error;
    }
}

export async function deleteProduct(id: string): Promise<void> {
    try {
        await pb.collection('products').update(id, { is_active: false }); // Soft delete preferred
    } catch (error) {
        throw error;
    }
}

// ===========================================
// PERMANENT DELETE (cascade blockers)
// ===========================================

export interface ProductDeleteReport {
    productId: string;
    /** Stock ledger rows for the product's variants, removed with the piece. */
    removedStockMovements: number;
    /** Pending label print jobs for the product's variants. */
    removedLabelQueueEntries: number;
    /** Vendor catalog mappings to the product's variants. */
    removedVendorMappings: number;
}

/**
 * PocketBase rejects deleting a record while any REQUIRED relation still
 * references it (400 "not part of a required relation reference"). For a
 * product those blockers are the relations to its variants:
 *
 *   stock_movements.variant, label_print_queue.variant,
 *   vendor_products.variant  (all required, cascadeDelete: false)
 *
 * plus sales_order_items.product/variant, which callers must refuse on their
 * own — sales history has to stay readable for invoices and order details.
 *
 * Non-required references (sale_items, purchase_order_items, grn_items,
 * invoice_items, credit_note_items, delivery_challan_items,
 * stock_discrepancies) are cleared automatically by PocketBase and their rows
 * keep their audit value. Variants and attribute values cascade from the
 * product delete itself (cascadeDelete: true).
 */
export async function deleteProductCascade(id: string): Promise<ProductDeleteReport> {
    const variants = await getProductVariants(id);
    const variantIds = variants.map((variant) => variant.id);

    const report: ProductDeleteReport = {
        productId: id,
        removedStockMovements: 0,
        removedLabelQueueEntries: 0,
        removedVendorMappings: 0,
    };

    if (variantIds.length > 0) {
        const variantFilter = variantIds.map((variantId) => `variant="${variantId}"`).join(" || ");
        report.removedStockMovements = await deleteAllByFilter("stock_movements", variantFilter);
        report.removedLabelQueueEntries = await deleteAllByFilter("label_print_queue", variantFilter);
        report.removedVendorMappings = await deleteAllByFilter("vendor_products", variantFilter);
    }

    await pb.collection('products').delete(id);
    return report;
}

async function deleteAllByFilter(collection: string, filter: string): Promise<number> {
    try {
        const rows = await pb.collection(collection).getFullList({ filter, fields: 'id' });
        for (const row of rows) {
            await pb.collection(collection).delete(row.id);
        }
        return rows.length;
    } catch (error) {
        console.error(`Failed to clean ${collection} before product delete`, error);
        throw error;
    }
}

// ===========================================
// VARIANT CRUD
// ===========================================

export async function getProductVariants(productId: string): Promise<ProductVariant[]> {
    try {
        const records = await pb.collection('product_variants').getFullList<ProductVariant>({
            filter: `product="${sanitizeFilter(productId)}"${tenantClause()}`,
            sort: 'variant_name'
        });
        return records;
    } catch {
        return [];
    }
}

export async function createVariant(variant: Omit<ProductVariant, 'id' | 'created' | 'updated'>): Promise<ProductVariant> {
    try {
        const record = await pb.collection('product_variants').create({
            ...variant,
            account_email: getCurrentTenantEmail(),
        });
        return record as unknown as ProductVariant;
    } catch (error) {
        throw error;
    }
}

export async function updateVariant(id: string, updates: Partial<ProductVariant>): Promise<ProductVariant> {
    try {
        const record = await pb.collection('product_variants').update(id, updates);
        return record as unknown as ProductVariant;
    } catch (error) {
        throw error;
    }
}

export async function deleteVariant(id: string): Promise<void> {
    try {
        await pb.collection('product_variants').delete(id);
    } catch (error) {
        throw error;
    }
}

// ===========================================
// INVENTORY MANAGEMENT
// ===========================================

export async function updateStock(variantId: string, quantityChange: number): Promise<void> {
    try {
        if (!Number.isFinite(quantityChange) || quantityChange === 0) return;

        // I1: the atomic decrement alone lets PocketBase's min constraint reject
        // the write, but callers swallowed that error and stock silently stayed
        // put. Check availability first and throw a message the UI can show.
        if (quantityChange < 0) {
            const variant = await pb.collection('product_variants').getOne<{ stock_level?: number }>(variantId);
            const current = Number(variant.stock_level ?? 0);
            const requested = Math.abs(quantityChange);
            if (current < requested) {
                throw new Error(`Insufficient stock: ${current} available, ${requested} requested.`);
            }
            await pb.collection('product_variants').update(variantId, {
                'stock_level-': requested
            });
            return;
        }

        await pb.collection('product_variants').update(variantId, {
            'stock_level+': quantityChange
        });
    } catch (error) {
        console.error('Error updating stock:', error);
        throw error;
    }
}

export interface CatalogSearchProduct {
    id: string;
    name: string;
    sku: string;
    base_price: number;
    hsn_code?: string;
    variants: Array<{
        id: string;
        sku_suffix?: string;
        size?: string;
        color?: string;
        price_adjustment: number;
    }>;
}

/**
 * Catalog search for document builders (challan, invoices, orders). Lives here
 * so pages do not interpolate their own PocketBase filters; the search term is
 * sanitized once, and variants are fetched in batches of thirty parent ids.
 */
export async function searchProductsForDocuments(query: string): Promise<CatalogSearchProduct[]> {
    const term = sanitizeFilter((query || '').trim());
    if (term.length < 2) return [];

    const products = await pb.collection('products').getFullList<Product>({
        filter: `(name~"${term}" || sku~"${term}") && is_active = true${tenantClause()}`,
        batch: 200,
    });
    if (products.length === 0) return [];

    const variants: ProductVariant[] = [];
    for (let i = 0; i < products.length; i += 30) {
        const filter = products.slice(i, i + 30).map((p) => `product="${p.id}"`).join(' || ');
        variants.push(
            ...(await pb.collection('product_variants').getFullList<ProductVariant>({
                filter: `(${filter})${tenantClause()}`,
                batch: 500,
            }))
        );
    }

    return products.map((product) => ({
        id: product.id,
        name: product.name,
        sku: product.sku,
        base_price: product.base_price,
        hsn_code: product.hsn_code,
        variants: variants
            .filter((variant) => variant.product === product.id)
            .map((variant) => ({
                id: variant.id,
                sku_suffix: variant.sku_suffix,
                size: variant.size,
                color: variant.color,
                price_adjustment: variant.price_adjustment || 0,
            })),
    }));
}

/** Resolve a scanned or typed barcode to its product and the matching variant. */
export async function resolveBarcodeProduct(
    code: string
): Promise<{ product: Product; variant: ProductVariant | null } | null> {
    const raw = (code || '').trim();
    const term = sanitizeFilter(raw);
    if (!term) return null;

    try {
        const product = await pb
            .collection('products')
            .getFirstListItem<Product>(`(sku="${term}" || barcode="${term}") && is_active = true${tenantClause()}`);

        // I6: a label can carry the variant suffix or the full PARENT-SUFFIX SKU.
        // Return the exact variant; only fall back to the sole variant when the
        // product really has one.
        const separator = raw.lastIndexOf('-');
        const suffix = separator > 0 ? raw.slice(separator + 1) : '';
        if (suffix) {
            const exact = await pb
                .collection('product_variants')
                .getList<ProductVariant>(1, 1, {
                    filter: `product="${product.id}" && sku_suffix="${sanitizeFilter(suffix)}"${tenantClause()}`,
                })
                .catch(() => null);
            if (exact?.items[0]) return { product, variant: exact.items[0] };
        }

        const variants = await pb.collection('product_variants').getFullList<ProductVariant>({
            filter: `product="${product.id}"${tenantClause()}`,
        });
        const direct =
            variants.find((v) => v.sku_suffix === raw || v.variant_name === raw) || null;
        if (direct) return { product, variant: direct };
        return { product, variant: variants.length === 1 ? variants[0] : null };
    } catch {
        return null;
    }
}

export async function getTypeAheadProducts(query: string): Promise<ProductWithVariant[]> {
    if (!query || query.length < 2) return [];

    // Search variants with product expansion
    try {
        const tenantEmail = accountScopeEmail();
        const tenantFilter = tenantEmail ? ` && account_email = "${sanitizeFilter(tenantEmail)}"` : '';
        const term = sanitizeFilter(query);
        const records = await pb.collection('product_variants').getList<ProductVariant>(1, 20, {
            filter: `(product.name~"${term}" || product.sku~"${term}" || variant_name~"${term}" || sku_suffix~"${term}") && product.is_active=true${tenantFilter}`,
            expand: 'product',
            sort: 'product.name'
        });

        const result: ProductWithVariant[] = [];
        for (const v of records.items) {
            const p = v.expand?.product;
            if (!p || p.is_active === false) continue;
            if (tenantEmail && ((v.account_email && v.account_email.toLowerCase() !== tenantEmail) || (p.account_email && p.account_email.toLowerCase() !== tenantEmail))) continue;
            result.push({
                ...p,
                variant_id: v.id,
                variant_name: v.variant_name,
                full_sku: p.sku + (v.sku_suffix ? `-${v.sku_suffix}` : ''),
                price: (p.base_price || 0) + (v.price_adjustment || 0),
                price_adjustment: v.price_adjustment || 0,
                channel_prices: p.channel_prices || {},
                stock: v.stock_level
            });
        }
        return result;
    } catch {
        return [];
    }
}

/** Aggregated stock and material per product, used by inventory listings. */
export async function getVariantStockSummary(): Promise<{
    stockByProduct: Map<string, number>;
    materialByProduct: Map<string, string>;
    productByVariant: Map<string, string>;
    primaryVariantByProduct: Map<string, string>;
}> {
    // C-02: include draft/archived products too. A stock map that hides them
    // makes an edit write their real stock to 0 and the tray audit see surplus.
    const variants = await pb.collection('product_variants').getFullList<ProductVariant>({
        filter: `id != ""${tenantClause()}`,
    });
    const stockByProduct = new Map<string, number>();
    const materialByProduct = new Map<string, string>();
    const productByVariant = new Map<string, string>();
    const primaryVariantByProduct = new Map<string, string>();

    for (const variant of variants) {
        const productId = variant.product;
        if (!productId) continue;
        productByVariant.set(variant.id, productId);
        if (!primaryVariantByProduct.has(productId)) {
            primaryVariantByProduct.set(productId, variant.id);
        }
        stockByProduct.set(productId, (stockByProduct.get(productId) || 0) + (variant.stock_level || 0));
        if (variant.material && !materialByProduct.has(productId)) {
            materialByProduct.set(productId, variant.material);
        }
    }

    return { stockByProduct, materialByProduct, productByVariant, primaryVariantByProduct };
}

/** Log a manual inward movement against a variant, stamped with the tenant. */
export async function recordManualIntakeMovement(input: {
    variantId: string;
    quantity: number;
    referenceId: string;
    notes: string;
    accountEmail?: string;
}): Promise<void> {
    await pb.collection('stock_movements').create({
        account_email: input.accountEmail ?? accountScopeEmail() ?? '',
        variant: input.variantId,
        movement_type: 'restock',
        quantity: input.quantity,
        reference_id: input.referenceId,
        source: 'manual_intake',
        notes: input.notes,
    });
}

/** Sellable variant option for document builders (invoices, orders). */
export interface SellableVariant {
    id: string;
    variant_name?: string;
    sku_suffix?: string;
    material?: string;
    stock_level?: number;
    price_adjustment: number;
    product: {
        id: string;
        name: string;
        sku: string;
        base_price: number;
        category?: string;
    };
}

/** In-stock variants with their product expanded, for invoice/order builders. */
export async function getSellableVariants(): Promise<SellableVariant[]> {
    const variants = await pb.collection('product_variants').getFullList<{
        id: string;
        variant_name?: string;
        sku_suffix?: string;
        material?: string;
        stock_level?: number;
        price_adjustment?: number;
        expand?: {
            product?: {
                id: string;
                name: string;
                sku: string;
                base_price: number;
                category?: string;
            };
        };
    }>({
        filter: `stock_level>0 && product.is_active = true${tenantClause()}`,
        sort: 'variant_name',
        expand: 'product',
    });

    return variants
        // I12: a variant whose product expansion failed is not sellable; the old
        // code emitted a blank {id:'', name:'', price:0} line for it.
        .filter((variant) => Boolean(variant.expand?.product))
        .map((variant) => ({
            id: variant.id,
            variant_name: variant.variant_name,
            sku_suffix: variant.sku_suffix,
            material: variant.material,
            stock_level: variant.stock_level,
            price_adjustment: variant.price_adjustment || 0,
            product: {
                id: variant.expand!.product!.id,
                name: variant.expand!.product!.name,
                sku: variant.expand!.product!.sku,
                base_price: variant.expand!.product!.base_price,
                category: variant.expand!.product!.category,
            },
        }));
}

/** Single variant by id, for discrepancy and stock flows. */
export async function getVariantById(variantId: string): Promise<ProductVariant | null> {
    try {
        return await pb.collection('product_variants').getOne<ProductVariant>(variantId);
    } catch {
        return null;
    }
}

/** Quick-add tiles for POS: recent active variants, tenant-filtered. */
export async function getPOSQuickAddVariants(limit: number = 8): Promise<ProductVariant[]> {
    const tenantEmail = getCurrentTenantEmail();
    const tenantFilter = tenantEmail ? ` && account_email = "${sanitizeFilter(tenantEmail)}"` : '';
    const variants = await pb.collection('product_variants').getList<ProductVariant>(1, limit, {
        filter: `product.is_active = true${tenantFilter}`,
        expand: 'product',
        sort: '-created',
    });
    return variants.items;
}

/**
 * Exact barcode resolution for POS: bare variant suffix, product barcode, or a
 * full "<parent sku>-<suffix>" variant SKU, falling back to an exact parent SKU.
 * Fuzzy contains-matching is deliberately not used.
 */
export async function resolvePOSBarcodeVariant(code: string): Promise<ProductVariant | null> {
    const safe = sanitizeFilter(code);
    const tenantEmail = getCurrentTenantEmail();
    const tenantFilter = tenantEmail ? ` && account_email = "${sanitizeFilter(tenantEmail)}"` : '';

    let filter = `(sku_suffix="${safe}" || product.barcode="${safe}") && product.is_active=true${tenantFilter}`;
    const separator = code.lastIndexOf('-');
    if (separator > 0 && separator < code.length - 1) {
        filter = `((sku_suffix="${safe}" || product.barcode="${safe}") || (product.sku="${sanitizeFilter(code.slice(0, separator))}" && sku_suffix="${sanitizeFilter(code.slice(separator + 1))}")) && product.is_active=true${tenantFilter}`;
    }

    const exact = await pb.collection('product_variants').getList<ProductVariant>(1, 1, {
        filter,
        expand: 'product',
        sort: 'sku_suffix',
    });
    if (exact.items.length > 0) return exact.items[0];

    // H-10: a parent-SKU-only tag cannot identify a size. Picking the first
    // suffix silently sold/packed the wrong variant; report no match instead.
    const byParentSku = await pb.collection('product_variants').getList<ProductVariant>(1, 2, {
        filter: `product.sku="${safe}" && product.is_active=true${tenantFilter}`,
        expand: 'product',
        sort: 'sku_suffix',
    });
    if (byParentSku.items.length > 1) return null;
    return byParentSku.items[0] || null;
}

export interface ScannedProductRecord {
    id: string;
    name: string;
    sku: string;
    base_price?: number;
    price?: number;
    category?: string;
    hsn_code?: string;
    stock?: number;
    [key: string]: unknown;
}

export interface ScannedVariantRecord {
    id: string;
    sku_suffix?: string;
    size?: string;
    color?: string;
    material?: string;
    stock_level?: number;
    price_adjustment?: number;
    expand?: { product?: ScannedProductRecord };
    [key: string]: unknown;
}

/** Scanner lookup: exact product SKU or barcode. */
export async function findProductBySkuOrBarcode(code: string): Promise<{ items: ScannedProductRecord[] }> {
    const clean = (code || '').trim();
    if (!clean) return { items: [] };
    try {
        const list = await pb.collection('products').getList(1, 1, {
            filter: `(sku = "${sanitizeFilter(clean)}" || barcode = "${sanitizeFilter(clean)}") && is_active = true${tenantClause()}`,
        });
        return { items: list.items.map((item) => ({ ...(item as Record<string, unknown>), name: String(item.name || ""), sku: String(item.sku || "") })) as unknown as ScannedProductRecord[] };
    } catch {
        return { items: [] };
    }
}

/** Scanner lookup: exact variant suffix or barcode, with product expanded. */
export async function findVariantBySuffixOrBarcode(code: string): Promise<{ items: ScannedVariantRecord[] }> {
    const clean = (code || '').trim();
    if (!clean) return { items: [] };
    try {
        const list = await pb.collection('product_variants').getList(1, 1, {
            // I5: `barcode` lives on the product, not on product_variants — the
            // old filter always errored and scan lookup returned nothing.
            filter: `(sku_suffix = "${sanitizeFilter(clean)}" || product.barcode = "${sanitizeFilter(clean)}") && product.is_active = true${tenantClause()}`,
            expand: 'product',
        });
        return { items: list.items.map((item) => ({ ...(item as Record<string, unknown>), material: item["material"] ? String(item["material"]) : undefined })) as unknown as ScannedVariantRecord[] };
    } catch {
        return { items: [] };
    }
}

/** Variants with their product expanded, for purchase/returns/vendor pickers. */
export async function listVariantsWithProduct(options?: {
    filter?: string;
    sort?: string;
}): Promise<ProductVariant[]> {
    const scoped = [`product.is_active = true${tenantClause()}`];
    if (options?.filter) scoped.unshift(`(${options.filter})`);
    return pb.collection('product_variants').getFullList<ProductVariant>({
        expand: 'product',
        sort: options?.sort || 'variant_name',
        filter: scoped.join(' && '),
    });
}

/** Product search for chat pickers, name or SKU. */
export async function searchProductsForPicker(
    query: string,
    options?: { limit?: number; expandVariants?: boolean }
): Promise<Product[]> {
    const term = sanitizeFilter((query || '').trim());
    if (!term) return [];
    const search = `(name ~ "${term}" || sku ~ "${term}") && is_active = true${tenantClause()}`;
    const result = await pb.collection('products').getList<Product>(
        1,
        options?.limit ?? 10,
        options?.expandVariants
            ? { filter: search, expand: 'product_variants(product)' }
            : { filter: search }
    );
    return result.items;
}

const PRODUCT_GALLERY_SETTINGS_KEY = 'product_gallery_angles';

/** Merge or remove a single angle image slot cleanly without mutating the source object. */
export function mergeProductAngle(
    existing: ProductGalleryAngles | undefined,
    slot: ProductAngleSlot,
    imageData: string
): ProductGalleryAngles {
    const next: ProductGalleryAngles = { ...(existing || {}) };
    const trimmed = imageData.trim();
    if (!trimmed) {
        delete next[slot];
    } else {
        next[slot] = trimmed;
    }
    return next;
}

/** Determine whether an in-stock piece has been idle beyond thresholdDays (default 90d). */
export function isDeadStockProduct(
    product: { stock?: number; updated?: string; created?: string },
    thresholdDays = 90,
    nowMs = Date.now()
): boolean {
    if ((product.stock ?? 0) <= 0) return false;
    const rawDate = product.updated || product.created;
    if (!rawDate) return false;
    const ts = new Date(rawDate).getTime();
    if (!Number.isFinite(ts)) return false;
    return nowMs - ts >= thresholdDays * 86_400_000;
}

/** Load tenant-scoped multi-angle product galleries from store_settings. */
export async function loadProductGalleryMap(): Promise<Record<string, ProductGalleryAngles>> {
    const tenant = accountScopeEmail();
    if (!tenant) return {};
    try {
        const record = await pb.collection('store_settings').getFirstListItem<{
            value?: unknown;
            account_email?: string;
        }>(`key="${PRODUCT_GALLERY_SETTINGS_KEY}" && account_email="${sanitizeFilter(tenant)}"`);
        if (record?.account_email && record.account_email.trim().toLowerCase() !== tenant.toLowerCase()) {
            return {};
        }
        const raw = record?.value;
        const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
            ? (parsed as Record<string, ProductGalleryAngles>)
            : {};
    } catch {
        return {};
    }
}

/** Persist a single product's multi-angle gallery map into store_settings. */
export async function saveProductGalleryAngles(
    productId: string,
    angles: ProductGalleryAngles
): Promise<void> {
    const tenant = accountScopeEmail();
    if (!tenant || !productId) return;
    try {
        const existing = await pb
            .collection('store_settings')
            .getFirstListItem<{ id: string; value?: unknown; account_email?: string }>(
                `key="${PRODUCT_GALLERY_SETTINGS_KEY}" && account_email="${sanitizeFilter(tenant)}"`
            )
            .catch(() => null);
        const currentRaw = existing?.value;
        const currentMap: Record<string, ProductGalleryAngles> =
            currentRaw && typeof currentRaw === 'object' && !Array.isArray(currentRaw)
                ? { ...(currentRaw as Record<string, ProductGalleryAngles>) }
                : typeof currentRaw === 'string'
                ? JSON.parse(currentRaw)
                : {};

        if (Object.keys(angles).length === 0) {
            delete currentMap[productId];
        } else {
            currentMap[productId] = angles;
        }

        if (existing) {
            await pb.collection('store_settings').update(existing.id, { value: currentMap });
        } else {
            await pb.collection('store_settings').create({
                key: PRODUCT_GALLERY_SETTINGS_KEY,
                value: currentMap,
                category: 'inventory',
                account_email: tenant,
            });
        }
    } catch (err) {
        console.warn('[products] Failed persisting gallery angles:', err);
    }
}