/**
 * Customer CRM Service Layer
 * CRUD operations, search, purchase history using PocketBase
 */

import { accountScopeEmail, canActOnTenant, pb, sanitizeFilter } from './pocketbase';
import { pbBound } from './analytics-v2/range';
import { adjustPoints } from './loyalty';

/** `&& account_email = "…"` for tenant-scoped reads under a superuser client (CRM-01). */
function tenantClause(): string {
    const tenant = accountScopeEmail();
    return tenant ? ` && account_email = "${sanitizeFilter(tenant)}"` : '';
}

// ===========================================
// TYPES
// ===========================================
export type CustomerType = 'retail' | 'wholesale' | 'vip';

export interface Customer {
    id: string;
    /** Owning tenant account (CRM-01 tenant-scoped reads). */
    account_email?: string;
    name: string;
    phone?: string;
    email?: string;
    address?: string;
    billing_address?: string;
    shipping_address?: string;
    city?: string;
    state?: string;
    state_code?: string;
    pincode?: string;
    company_name?: string;
    gstin?: string;
    pan?: string;
    customer_type: CustomerType;
    tier?: string;
    date_of_birth?: string;
    anniversary?: string;
    notes?: string;
    tags?: string[]; // Stored as JSON or array depending on PB setup. Assuming JSON/Array.
    loyalty_points: number;
    store_credit: number;
    opening_balance?: number;
    price_level?: string;
    total_spent: number;
    total_orders: number;
    preferred_contact: 'phone' | 'email' | 'whatsapp';
    opt_in_marketing: boolean;
    source?: string;
    created: string;
    updated: string;
    last_purchase_date?: string;
}

export function getTierDiscountPercent(tier?: string, customerType?: string): number {
    const t = (tier || customerType || '').toLowerCase();
    if (t.includes('distributor')) return 15;
    if (t.includes('wholesal')) return 8;
    if (t.includes('vip')) return 5;
    return 0;
}

export interface CustomerInteraction {
    id: string;
    customer: string; // Relation
    interaction_type: string;
    description?: string;
    sale?: string; // Relation
    order_id?: string;
    created_by?: string;
    created: string;
}

export interface CustomerPurchase {
    id: string;
    invoice_number?: string; // Might not be on sale record directly in PB unless added
    total: number;
    items_count: number;
    payment_method?: string;
    created: string;
}

// ===========================================
// CUSTOMER CRUD
// ===========================================

export async function getCustomers(filters?: {
    search?: string;
    type?: CustomerType;
    hasPhone?: boolean;
}): Promise<Customer[]> {
    try {
        const filterParts: string[] = ['id != ""'];
        const scope = tenantClause().replace(/^ && /, '');
        if (scope) filterParts.push(scope);

        if (filters?.type) {
            filterParts.push(`customer_type="${sanitizeFilter(filters.type)}"`);
        }

        if (filters?.hasPhone) {
            filterParts.push(`phone != ""`);
        }

        // Search in PB can be done via filter too
        if (filters?.search) {
            const s = sanitizeFilter(filters.search);
            filterParts.push(`(name~"${s}" || phone~"${s}" || email~"${s}" || company_name~"${s}")`);
        }

        const records = await pb.collection('customers').getFullList<Customer>({
            filter: filterParts.join(' && '),
            sort: 'name'
        });

        return records;
    } catch (error) {
        console.error('Error fetching customers:', error);
        return [];
    }
}

export async function getCustomer(id: string): Promise<Customer | null> {
    try {
        const record = await pb.collection('customers').getOne<Customer>(id);
        // T-11: fail closed on unowned rows and on a missing session.
        if (!canActOnTenant(record.account_email)) return null;
        return record;
    } catch (error) {
        console.error('Error fetching customer:', error);
        return null;
    }
}

/** Existing tenant customer whose phone matches, if any (CUS-8 dedupe). */
async function findCustomerByPhoneDigits(phone: string): Promise<Customer | null> {
    const digits = String(phone || '').replace(/\D/g, '').slice(-10);
    if (digits.length < 10) return null;
    try {
        return await pb.collection('customers').getFirstListItem<Customer>(
            `phone~"${sanitizeFilter(digits)}"${tenantClause()}`,
            { sort: '-created' }
        );
    } catch {
        return null;
    }
}

export async function createCustomer(customer: Omit<Customer, 'id' | 'loyalty_points' | 'total_spent' | 'total_orders' | 'created' | 'updated'>): Promise<Customer> {
    // Store one canonical phone shape so lookups by 10-digit suffix and
    // exact matches agree (CRM-06).
    const rawPhone = String((customer as { phone?: string }).phone || '');
    const digits = rawPhone.replace(/\D/g, '');
    const phone = digits.length >= 10 ? `+91${digits.slice(-10)}` : rawPhone;

    // Re-check immediately before create: there is no unique index, so the
    // read-then-create window allowed duplicate customers per phone (CUS-8).
    const existing = await findCustomerByPhoneDigits(phone);
    if (existing) return existing;

    try {
        const record = await pb.collection('customers').create({
            ...customer,
            phone,
            account_email: accountScopeEmail(),
        });
        return record as unknown as Customer;
    } catch (error) {
        // A concurrent create may have won the race — return that row instead
        // of surfacing a failure (CUS-8).
        const raced = await findCustomerByPhoneDigits(phone);
        if (raced) return raced;
        console.error('Error creating customer:', error);
        throw error;
    }
}

/**
 * Tenancy guard for id-addressed customer writes (CUS-6). Mirrors getCustomer:
 * a record owned by another account is treated as not found.
 */
async function assertCustomerOwnership(id: string): Promise<void> {
    const record = await pb.collection('customers').getOne<Customer>(id, {
        fields: 'id,account_email',
    });
    // T-11: canActOnTenant fails closed for empty owners / no scope.
    if (!canActOnTenant(record.account_email)) {
        throw new Error('Customer not found');
    }
}

export async function updateCustomer(id: string, updates: Partial<Customer>): Promise<Customer> {
    // Remove computed fields if any passed accidentally (the named bindings are
    // intentionally unused — their omission keeps them out of the update payload)
    const {
        id: _omittedId,
        loyalty_points: _omittedLoyaltyPoints,
        total_spent: _omittedTotalSpent,
        total_orders: _omittedTotalOrders,
        created: _omittedCreated,
        updated: _omittedUpdated,
        last_purchase_date: _omittedLastPurchase,
        ...updateData
    } = updates;

    try {
        await assertCustomerOwnership(id);
        const record = await pb.collection('customers').update(id, updateData);
        return record as unknown as Customer;
    } catch (error) {
        console.error('Error updating customer:', error);
        throw error;
    }
}

/** True only when a PocketBase read failed because nothing matched. */
function isNotFoundError(err: unknown): boolean {
    return (err as { status?: number })?.status === 404;
}

export async function deleteCustomer(id: string): Promise<void> {
    await assertCustomerOwnership(id);
    const safeId = sanitizeFilter(id);
    // H-43: a failed history read must not read as "no history" — that deleted
    // a customer with live invoices/orders and reported success. Only a
    // not-found may degrade to an empty count.
    const countHistory = async (collection: string): Promise<number> => {
        try {
            const page = await pb.collection(collection).getList(1, 1, { filter: `customer="${safeId}"` });
            return page.totalItems;
        } catch (err) {
            if (isNotFoundError(err)) return 0;
            throw err;
        }
    };
    const [salesCount, ordersCount, invoicesCount] = await Promise.all([
        countHistory('sales'),
        countHistory('sales_orders'),
        countHistory('invoices'),
    ]);
    if (salesCount > 0 || ordersCount > 0 || invoicesCount > 0) {
        throw new Error('This customer has purchase or invoice history and cannot be deleted.');
    }
    await pb.collection('customers').delete(id);
}

// ===========================================
// CUSTOMER SEARCH (for POS)
// ===========================================

export async function searchCustomers(query: string, limit: number = 10): Promise<Customer[]> {
    if (!query || query.length < 2) return [];

    try {
        const s = sanitizeFilter(query);
        const digits = query.replace(/\D/g, '');
        const phoneFilter = digits.length >= 4 ? (' || phone~"' + sanitizeFilter(digits.slice(-10)) + '"') : '';
        const records = await pb.collection('customers').getList<Customer>(1, limit, {
            filter: `(name~"${s}" || phone~"${s}" || email~"${s}"${phoneFilter})${tenantClause()}`,
            sort: 'name'
        });
        return records.items;
    } catch (error) {
        console.error('Error searching customers:', error);
        return [];
    }
}

// ===========================================
// PURCHASE HISTORY
// ===========================================

export async function getCustomerPurchases(customerId: string): Promise<CustomerPurchase[]> {
    // Fields of a sales record consumed for purchase history display
    interface SaleSummary {
        id: string;
        total: number;
        payment_method?: string;
        created: string;
    }

    try {
        const records = await pb.collection('sales').getList<SaleSummary>(1, 50, {
            filter: `customer="${sanitizeFilter(customerId)}"${tenantClause()}`,
            sort: '-created',
            // SYS-2.12: `sales` has no `sale_items` relation field; the
            // back-relation is named `sale_items_via_sale`, and the old name made
            // PocketBase reject the whole query.
            expand: 'sale_items_via_sale'
        });

        // PocketBase doesn't support reverse-expand in list queries easily.
        // Return basic sale info; items_count is stored on sale or fetched separately.
        // Assuming we rely on total/items_count if we add it to sales, OR we fetch items.
        // To be safe and fast, let's just return sales info. If items count is needed, we ideally store it on sale.
        // The previous code used a join. 
        // Let's assume for now we just show what's available. 

        return records.items.map((sale) => ({
            id: sale.id,
            total: sale.total,
            items_count: 0, // Pending efficient count solution
            payment_method: sale.payment_method,
            created: sale.created,
        }));
    } catch (error) {
        console.error('Error fetching purchases:', error);
        return [];
    }
}

// ===========================================
// INTERACTIONS
// ===========================================

export async function getCustomerInteractions(customerId: string): Promise<CustomerInteraction[]> {
    try {
        const records = await pb.collection('customer_interactions').getList<CustomerInteraction>(1, 50, {
            filter: `customer="${sanitizeFilter(customerId)}"${tenantClause()}`,
            sort: '-created'
        });
        return records.items;
    } catch (error) {
        console.error('Error fetching interactions:', error);
        return [];
    }
}

export async function addInteraction(interaction: Omit<CustomerInteraction, 'id' | 'created'>): Promise<CustomerInteraction> {
    try {
        const record = await pb.collection('customer_interactions').create({
            ...interaction,
            account_email: accountScopeEmail(),
        });
        return record as unknown as CustomerInteraction;
    } catch (error) {
        throw error;
    }
}

// ===========================================
// LOYALTY POINTS
// ===========================================

export async function addLoyaltyPoints(customerId: string, points: number): Promise<void> {
    try {
        await adjustPoints(customerId, points, 'Manual points addition');
    } catch (error) {
        console.error('Error adding loyalty points:', error);
        // Swallowing this reported success while the points were never
        // written (CUS-2): the caller must see the failure.
        throw error;
    }
}

// ===========================================
// REMINDERS (Birthdays/Anniversaries)
// ===========================================

/**
 * Parse a date-only value (YYYY-MM-DD) as a local-timezone date.
 * `new Date('YYYY-MM-DD')` parses as UTC midnight, which shifts the
 * calendar day in timezones behind UTC. Falls back to `new Date(value)`
 * for other formats; returns null for missing/invalid values.
 */
function parseDateOnly(value?: string): Date | null {
    if (!value) return null;
    const match = value.trim().match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
    const date = match
        ? new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
        : new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
}

export async function getUpcomingBirthdays(days: number = 7): Promise<Customer[]> {
    // PB filtering for dates excluding year is hard. fetch all with DOB and filter in JS.
    try {
        const records = await pb.collection('customers').getFullList<Customer>({
            filter: `date_of_birth != "" && date_of_birth != null${tenantClause()}`,
            sort: 'date_of_birth'
        });

        const today = new Date();
        today.setHours(0, 0, 0, 0); // local midnight so events happening today are included
        const endDate = new Date();
        endDate.setDate(endDate.getDate() + days);

        return records.filter(customer => {
            const dob = parseDateOnly(customer.date_of_birth);
            if (!dob) return false;
            const thisYearBday = new Date(today.getFullYear(), dob.getMonth(), dob.getDate());
            if (thisYearBday < today) {
                thisYearBday.setFullYear(thisYearBday.getFullYear() + 1);
            }
            return thisYearBday <= endDate;
        });

    } catch (error) {
        console.error('Error fetching birthdays:', error);
        return [];
    }
}

export async function getUpcomingAnniversaries(days: number = 7): Promise<Customer[]> {
    try {
        const records = await pb.collection('customers').getFullList<Customer>({
            filter: `anniversary != "" && anniversary != null${tenantClause()}`,
            sort: 'anniversary'
        });

        const today = new Date();
        today.setHours(0, 0, 0, 0); // local midnight so events happening today are included
        const endDate = new Date();
        endDate.setDate(endDate.getDate() + days);

        return records.filter(customer => {
            const ann = parseDateOnly(customer.anniversary);
            if (!ann) return false;
            const thisYearAnn = new Date(today.getFullYear(), ann.getMonth(), ann.getDate());
            if (thisYearAnn < today) {
                thisYearAnn.setFullYear(thisYearAnn.getFullYear() + 1);
            }
            return thisYearAnn <= endDate;
        });
    } catch (error) {
        console.error('Error fetching anniversaries:', error);
        return [];
    }
}

// ===========================================
// STATS
// ===========================================

export async function getCustomerStats(): Promise<{
    totalCustomers: number;
    newThisMonth: number;
    topSpenders: Customer[];
    byType: Record<CustomerType, number>;
}> {
    try {
        const scope = `id != ""${tenantClause()}`;
        const totalResult = await pb.collection('customers').getList(1, 1, { filter: scope });

        const thisMonth = new Date();
        thisMonth.setDate(1);
        thisMonth.setHours(0, 0, 0, 0);
        const thisMonthStr = pbBound(thisMonth.toISOString());

        const newResult = await pb.collection('customers').getList(1, 1, {
            filter: `created >= "${thisMonthStr}"${tenantClause()}`
        });

        const topSpenders = await pb.collection('customers').getList<Customer>(1, 5, {
            filter: scope,
            sort: '-total_spent'
        });

        // Compute type counts from the tenant's customer list: the hardcoded
        // zeroes made the "VIP Patrons"/"Wholesale Partners" cards always read
        // 0 (CRM-17).
        const allForTypes = await pb.collection('customers').getFullList<Customer>({
            filter: scope,
            fields: 'customer_type',
        });
        const byType: Record<CustomerType, number> = {
            retail: 0,
            wholesale: 0,
            vip: 0,
        };
        for (const customer of allForTypes) {
            const type = customer.customer_type;
            if (type === 'retail' || type === 'wholesale' || type === 'vip') byType[type] += 1;
        }

        return {
            totalCustomers: totalResult.totalItems,
            newThisMonth: newResult.totalItems,
            topSpenders: topSpenders.items,
            byType,
        };
    } catch {
        return {
            totalCustomers: 0,
            newThisMonth: 0,
            topSpenders: [],
            byType: { retail: 0, wholesale: 0, vip: 0 }
        };
    }
}

export interface CustomerOrderHistoryRow {
    id: string;
    order_number: string;
    total: number;
    status: string;
    channel: string;
    date: string;
}

/** Combined POS sales and sales-order history for a customer profile. */
export async function getCustomerOrderHistory(
    customerId: string,
    phone?: string
): Promise<CustomerOrderHistoryRow[]> {
    const safeId = sanitizeFilter(customerId);
    const phone10 = String(phone || '').replace(/\D/g, '').slice(-10);
    const customerExpr = phone10
        ? `(customer="${safeId}" || customer_phone~"${sanitizeFilter(phone10)}")`
        : `customer="${safeId}"`;
    // Storefront orders exist twice (sales mirror + sales_orders). Excluding the
    // mirror and cancelled/draft rows keeps the profile spend from doubling
    // (CRM-07). Phone matching uses the 10-digit suffix so formatting
    // differences no longer hide orders (CRM-16).
    const salesFilter = `${customerExpr} && channel != "storefront" && status != "cancelled"${tenantClause()}`;
    const ordersFilter = `${customerExpr} && status != "cancelled" && status != "draft"${tenantClause()}`;
    const [salesRes, ordersRes] = await Promise.all([
        pb.collection('sales').getList(1, 25, { filter: salesFilter, sort: '-created' }).catch(() => ({ items: [] })),
        pb.collection('sales_orders').getList(1, 25, { filter: ordersFilter, sort: '-created' }).catch(() => ({ items: [] })),
    ]);

    interface CustomerSaleRow {
        id: string;
        channel_order_id?: string;
        total?: number;
        status?: string;
        channel?: string;
        created?: string;
    }
    interface CustomerOrderRow {
        id: string;
        order_number?: string;
        total?: number;
        status?: string;
        order_type?: string;
        order_date?: string;
        created?: string;
    }

    return [
        ...salesRes.items.map((sale: CustomerSaleRow) => ({
            id: sale.id,
            order_number: sale.channel_order_id || `SALE-${sale.id.slice(0, 6).toUpperCase()}`,
            total: Number(sale.total) || 0,
            status: sale.status || 'confirmed',
            channel: sale.channel || 'pos',
            date: sale.created || '',
        })),
        ...ordersRes.items.map((order: CustomerOrderRow) => ({
            id: order.id,
            order_number: order.order_number || `ORD-${order.id.slice(0, 6).toUpperCase()}`,
            total: Number(order.total) || 0,
            status: order.status || 'draft',
            channel: order.order_type || 'sales_order',
            date: order.order_date || order.created || '',
        })),
    ].sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
}

/** Jewelry-specific profile fields that are not part of the core Customer shape. */
export async function updateCustomerJewelryProfile(
    customerId: string,
    profile: {
        ring_size?: string;
        bangle_size?: string;
        preferred_metal?: string;
        birthday_date?: string;
        anniversary_date?: string;
    }
): Promise<void> {
    await assertCustomerOwnership(customerId);
    await pb.collection('customers').update(customerId, {
        ring_size: profile.ring_size || null,
        bangle_size: profile.bangle_size || null,
        preferred_metal: profile.preferred_metal || null,
        birthday_date: profile.birthday_date || null,
        anniversary_date: profile.anniversary_date || null,
    });
}

/** Minimal customer identity for receipt and payment flows. */
export async function getCustomerSummary(customerId: string): Promise<{ name: string; phone: string } | null> {
    if (!customerId) return null;
    try {
        const customer = await pb.collection('customers').getOne(customerId);
        if (!canActOnTenant(customer.account_email)) return null;
        return { name: customer.name || 'Customer', phone: (customer as { phone?: string }).phone || '' };
    } catch {
        return null;
    }
}