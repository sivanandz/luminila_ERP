/**
 * Vendor Service Layer
 * CRUD operations for vendor management using PocketBase
 */

import { accountScopeEmail, pb, sanitizeFilter } from './pocketbase';

/**
 * `&& account_email = "…"` for tenant-scoped reads under a superuser client.
 *
 * Fails closed: an unresolved tenant matches nothing instead of dropping the
 * scope and reading every store's vendors (SET-6).
 */
function tenantClause(): string {
    const tenant = accountScopeEmail();
    return tenant ? ` && account_email = "${sanitizeFilter(tenant)}"` : ' && id = ""';
}

// ===========================================
// TYPES
// ===========================================
export interface Vendor {
    id: string;
    name: string;
    contact_name: string | null;
    phone: string | null;
    email: string | null;
    address: string | null;
    gstin?: string;
    pan?: string;
    state_code?: string;
    opening_balance?: number;
    payment_terms?: string;
    notes?: string;
    account_email?: string;
    created: string;
    updated: string;
}

export interface VendorProduct {
    id: string;
    vendor: string; // Relation
    variant: string; // Relation
    vendor_sku: string | null;
    vendor_price: number | null;
    lead_time_days: number;
    // Expanded
    expand?: {
        variant?: {
            id: string;
            variant_name: string;
            sku_suffix: string;
            product: string; // ID
            expand?: {
                product?: {
                    id: string;
                    name: string;
                    sku: string;
                }
            }
        };
        vendor?: {
            id: string;
            name: string;
            phone: string;
            email: string;
        };
    };
}

export interface VendorWithProducts extends Vendor {
    vendor_products: VendorProduct[];
}

// ===========================================
// VENDOR CRUD
// ===========================================

export async function getVendors(): Promise<Vendor[]> {
    try {
        const records = await pb.collection('vendors').getFullList<Vendor>({
            filter: `id != ""${tenantClause()}`,
            sort: 'name'
        });
        return records;
    } catch (error) {
        console.error('Error fetching vendors:', error);
        return [];
    }
}

export async function getVendor(id: string): Promise<VendorWithProducts | null> {
    try {
        const vendor = await pb.collection('vendors').getOne<Vendor>(id);
        const tenant = accountScopeEmail();
        // Fail closed: without a resolved tenant no vendor is readable.
        if (!tenant) return null;
        if (vendor.account_email && vendor.account_email !== tenant) return null;

        // Fetch products manually as reverse expand implies list
        const products = await getVendorsForProductByVendor(id);

        return {
            ...vendor,
            vendor_products: products
        };
    } catch (error) {
        console.error('Error fetching vendor:', error);
        return null;
    }
}

export async function createVendor(vendor: Omit<Vendor, 'id' | 'created' | 'updated'>): Promise<Vendor> {
    try {
        const accountEmail = accountScopeEmail();
        const record = await pb.collection('vendors').create({
            ...vendor,
            account_email: accountEmail,
        });
        return record as unknown as Vendor;
    } catch (error) {
        console.error('Error creating vendor:', error);
        throw error;
    }
}

/**
 * Fetch a vendor and refuse it unless the resolved tenant owns it. The
 * mutators used to write by bare id under the superuser client, so a vendor id
 * from another store could be edited or deleted (SET-7).
 */
async function requireOwnedVendor(id: string): Promise<Vendor> {
    const tenant = accountScopeEmail();
    if (!tenant) throw new Error('No tenant account resolved; vendor changes are unavailable.');
    const vendor = await pb.collection('vendors').getOne<Vendor>(id);
    if (vendor.account_email && vendor.account_email !== tenant) {
        throw new Error('Vendor does not belong to this store.');
    }
    return vendor;
}

/** Same ownership guard for a vendor↔variant mapping row. */
async function requireOwnedVendorProduct(id: string): Promise<void> {
    const tenant = accountScopeEmail();
    if (!tenant) throw new Error('No tenant account resolved; vendor changes are unavailable.');
    const record = await pb
        .collection('vendor_products')
        .getOne<{ id: string; account_email?: string }>(id);
    if (record.account_email && record.account_email !== tenant) {
        throw new Error('Vendor product does not belong to this store.');
    }
}

/** INV-GST-2: a vendor mapping may only link this store's variant. */
async function requireOwnedVariant(id: string): Promise<void> {
    const tenant = accountScopeEmail();
    if (!tenant) throw new Error('No tenant account resolved; vendor changes are unavailable.');
    const variant = await pb
        .collection('product_variants')
        .getOne<{ id: string; account_email?: string }>(id);
    if (variant.account_email && variant.account_email !== tenant) {
        throw new Error('Product variant does not belong to this store.');
    }
}

export async function updateVendor(id: string, updates: Partial<Vendor>): Promise<Vendor> {
    try {
        await requireOwnedVendor(id);
        const record = await pb.collection('vendors').update(id, updates);
        return record as unknown as Vendor;
    } catch (error) {
        console.error('Error updating vendor:', error);
        throw error;
    }
}

export async function deleteVendor(id: string): Promise<void> {
    try {
        await requireOwnedVendor(id);
        const pos = await pb.collection('purchase_orders').getList(1, 1, {
            filter: `vendor="${sanitizeFilter(id)}"${tenantClause()}`,
        });
        if (pos.totalItems > 0) {
            throw new Error('Cannot delete vendor with existing purchase orders. Archive or deactivate instead.');
        }
        // Clean up vendor product mappings
        const mappings = await pb.collection('vendor_products').getFullList({
            filter: `vendor="${sanitizeFilter(id)}"${tenantClause()}`,
        });
        for (const mapping of mappings) {
            await pb.collection('vendor_products').delete(mapping.id).catch(() => {});
        }
        await pb.collection('vendors').delete(id);
    } catch (error) {
        console.error('Error deleting vendor:', error);
        throw error;
    }
}

// ===========================================
// VENDOR PRODUCT MAPPING
// ===========================================

export async function addVendorProduct(mapping: {
    vendor_id: string;
    variant_id: string;
    vendor_sku?: string;
    vendor_price?: number;
    lead_time_days?: number;
}): Promise<VendorProduct> {
    try {
        // INV-GST-2: both ids are caller-supplied; a bare create under the
        // tenant client could map another store's vendor/variant.
        await requireOwnedVendor(mapping.vendor_id);
        await requireOwnedVariant(mapping.variant_id);
        const record = await pb.collection('vendor_products').create({
            account_email: accountScopeEmail(),
            vendor: mapping.vendor_id,
            variant: mapping.variant_id,
            vendor_sku: mapping.vendor_sku,
            vendor_price: mapping.vendor_price,
            lead_time_days: mapping.lead_time_days || 7
        });
        return record as unknown as VendorProduct;
    } catch (error) {
        console.error('Error adding vendor product:', error);
        throw error;
    }
}

export async function updateVendorProduct(
    id: string,
    updates: Partial<Pick<VendorProduct, 'vendor_sku' | 'vendor_price' | 'lead_time_days'>>
): Promise<VendorProduct> {
    try {
        await requireOwnedVendorProduct(id);
        const record = await pb.collection('vendor_products').update(id, updates);
        return record as unknown as VendorProduct;
    } catch (error) {
        console.error('Error updating vendor product:', error);
        throw error;
    }
}

export async function removeVendorProduct(id: string): Promise<void> {
    try {
        await requireOwnedVendorProduct(id);
        await pb.collection('vendor_products').delete(id);
    } catch (error) {
        console.error('Error removing vendor product:', error);
        throw error;
    }
}

export async function getVendorsForProduct(variantId: string): Promise<VendorProduct[]> {
    try {
        const records = await pb.collection('vendor_products').getFullList<VendorProduct>({
            filter: `variant="${sanitizeFilter(variantId)}"${tenantClause()}`,
            expand: 'vendor'
        });
        return records;
    } catch (error) {
        console.error('Error fetching vendors for product:', error);
        return [];
    }
}

async function getVendorsForProductByVendor(vendorId: string): Promise<VendorProduct[]> {
    try {
        const records = await pb.collection('vendor_products').getFullList<VendorProduct>({
            filter: `vendor="${sanitizeFilter(vendorId)}"${tenantClause()}`,
            expand: 'variant.product'
        });
        return records;
    } catch {
        return [];
    }
}

// ===========================================
// SEARCH & STATS
// ===========================================

export async function searchVendors(query: string): Promise<Vendor[]> {
    try {
        const term = sanitizeFilter((query || '').trim());
        const records = await pb.collection('vendors').getList<Vendor>(1, 20, {
            filter: `(name~"${term}" || contact_name~"${term}" || phone~"${term}")${tenantClause()}`,
            sort: 'name'
        });
        return records.items;
    } catch (error) {
        console.error('Error searching vendors:', error);
        return [];
    }
}

export async function getVendorStats(id: string): Promise<{
    productCount: number;
    totalPurchases: number;
    lastPurchase: string | null;
}> {
    try {
        const productsResult = await pb.collection('vendor_products').getList(1, 1, {
            filter: `vendor="${sanitizeFilter(id)}"${tenantClause()}`
        });

        // Use purchase orders
        const purchaseStats = await pb.collection('purchase_orders').getFullList({
            filter: `vendor="${sanitizeFilter(id)}" && status != "cancelled"${tenantClause()}`,
            fields: 'total,order_date'
        });

        const totalPurchases = purchaseStats.reduce((sum, order) => sum + (order.total || 0), 0);
        const dates = purchaseStats.map(p => new Date(p.order_date).getTime());
        const lastPurchase = dates.length > 0
            ? new Date(Math.max(...dates)).toISOString()
            : null;

        return {
            productCount: productsResult.totalItems,
            totalPurchases,
            lastPurchase
        };
    } catch {
        return {
            productCount: 0,
            totalPurchases: 0,
            lastPurchase: null
        };
    }
}

/** Match a vendor by the last ten digits of a phone number. */
export async function findVendorByPhone(digits: string) {
    if (!digits) return null;
    try {
        const vendor = await pb.collection('vendors').getFirstListItem(
            `phone~"${sanitizeFilter(digits)}"${tenantClause()}`
        );
        return { id: vendor.id, name: vendor.name || '' };
    } catch {
        return null;
    }
}