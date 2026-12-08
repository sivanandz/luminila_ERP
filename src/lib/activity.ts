/**
 * Activity Logging Service
 * Audit trail for all system operations using PocketBase
 */

import { pb, accountScopeEmail, ensureAuth, sanitizeFilter } from './pocketbase';
import { pbBound } from './analytics-v2/range';
import { normalizeDateBounds } from './utils';

// ===========================================
// TYPES
// ===========================================

export type ActivityAction =
    | 'create'
    | 'update'
    | 'delete'
    | 'login'
    | 'logout'
    | 'export'
    | 'print'
    | 'status_change'
    | 'payment'
    | 'sync';

export type EntityType =
    | 'product'
    | 'invoice'
    | 'sale'
    | 'order'
    | 'customer'
    | 'vendor'
    | 'purchase_order'
    | 'grn'
    | 'user'
    | 'settings';

export interface ActivityLog {
    id: string;
    action: ActivityAction;
    entity_type: EntityType;
    entity_id?: string;
    description: string;
    old_values?: Record<string, unknown>;
    new_values?: Record<string, unknown>;
    user_id?: string;
    user_name?: string;
    created_at: string;
}

export interface ActivityFilter {
    action?: ActivityAction;
    entity_type?: EntityType;
    entity_id?: string;
    startDate?: string;
    endDate?: string;
    search?: string;
}

/** Raw activity_logs record as stored in PocketBase (uses `created`, not `created_at`). */
interface ActivityLogRecord {
    id: string;
    action: ActivityAction;
    entity_type: EntityType;
    entity_id?: string;
    description: string;
    old_values?: Record<string, unknown>;
    new_values?: Record<string, unknown>;
    user_id?: string;
    user_name?: string;
    created: string;
}

// ===========================================
// FETCH ACTIVITY LOGS
// ===========================================

export async function getActivityLogs(
    filters?: ActivityFilter,
    limit: number = 50,
    offset: number = 0
): Promise<{ ok: boolean; error?: string; logs: ActivityLog[]; total: number }> {
    try {
        ensureAuth();
        const tenant = accountScopeEmail();
        if (!tenant) {
            // Fail closed: an unresolved tenant must not read every account's log.
            return { ok: false, error: 'No signed-in tenant; audit log unavailable.', logs: [], total: 0 };
        }

        const filterParts: string[] = [`account_email="${sanitizeFilter(tenant)}"`];

        if (filters?.action) {
            filterParts.push(`action="${sanitizeFilter(filters.action)}"`);
        }
        if (filters?.entity_type) {
            filterParts.push(`entity_type="${sanitizeFilter(filters.entity_type)}"`);
        }
        if (filters?.entity_id) {
            filterParts.push(`entity_id="${sanitizeFilter(filters.entity_id)}"`);
        }
        const { start, end } = normalizeDateBounds(filters?.startDate, filters?.endDate);
        if (start) {
            filterParts.push(`created>="${start}"`);
        }
        if (end) {
            filterParts.push(`created<="${end}"`);
        }
        // Search in the query, not on one fetched page (AI-SYS-17).
        if (filters?.search) {
            const search = sanitizeFilter(filters.search);
            filterParts.push(
                `(description~"${search}" || entity_type~"${search}" || action~"${search}")`
            );
        }

        const page = Math.floor(offset / limit) + 1;
        const result = await pb.collection('activity_logs').getList<ActivityLogRecord>(page, limit, {
            filter: filterParts.join(' && '),
            sort: '-created',
        });

        const logs = result.items.map((log) => ({
            id: log.id,
            action: log.action,
            entity_type: log.entity_type,
            entity_id: log.entity_id,
            description: log.description,
            old_values: log.old_values,
            new_values: log.new_values,
            user_id: log.user_id,
            user_name: log.user_name,
            created_at: log.created,
        }));

        return { ok: true, logs, total: result.totalItems };
    } catch (error) {
        // B-19: an unreadable audit trail must never look like a clean one.
        console.error('Error fetching activity logs:', error);
        return {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
            logs: [],
            total: 0,
        };
    }
}

// ===========================================
// LOG ACTIVITY (Manual)
// ===========================================

export async function logActivity(
    action: ActivityAction,
    entityType: EntityType,
    description: string,
    options?: {
        entityId?: string;
        oldValues?: Record<string, unknown>;
        newValues?: Record<string, unknown>;
    }
): Promise<void> {
    ensureAuth();
    // H-40: actor identity comes from the session, never from a caller.
    const model = pb.authStore.model as { id?: string; name?: string; email?: string } | null;
    const tenant = accountScopeEmail();
    if (!tenant) {
        // Fail closed: an activity row stamped with an empty account_email is an
        // orphan no tenant can see or trust (SET-14). Keep a local diagnostic
        // instead of writing it.
        console.warn(
            '[activity] audit entry skipped (no tenant account resolved):',
            action,
            entityType,
            description
        );
        return;
    }
    const payload = {
        action,
        entity_type: entityType,
        entity_id: options?.entityId || '',
        description,
        old_values: options?.oldValues,
        new_values: options?.newValues,
        user_id: model?.id || '',
        user_name: model?.name || model?.email || '',
        account_email: tenant,
    };

    try {
        await pb.collection('activity_logs').create(payload);
    } catch (error) {
        // B-20: never park audit writes in client storage. A queued payload is
        // editable and replay stamps `created` at replay time, so entries can
        // be forged or back-dated. A failed audit write must fail loudly.
        console.error('[activity] audit write failed:', error);
        throw error;
    }
}

// ===========================================
// ENTITY-SPECIFIC HELPERS
// ===========================================

export async function logProductCreated(productId: string, productName: string): Promise<void> {
    await logActivity('create', 'product', `Product created: ${productName}`, {
        entityId: productId,
        newValues: { name: productName },
    });
}

export async function logInvoiceCreated(invoiceId: string, invoiceNumber: string, total: number): Promise<void> {
    await logActivity('create', 'invoice', `Invoice ${invoiceNumber} created`, {
        entityId: invoiceId,
        newValues: { invoice_number: invoiceNumber, total },
    });
}

export async function logSaleCompleted(saleId: string, total: number, paymentMethod: string): Promise<void> {
    await logActivity('create', 'sale', `Sale completed: ₹${total.toLocaleString()}`, {
        entityId: saleId,
        newValues: { total, payment_method: paymentMethod },
    });
}

export async function logExport(entityType: EntityType, description: string): Promise<void> {
    await logActivity('export', entityType, description);
}

export async function logPrint(entityType: EntityType, entityId: string, description: string): Promise<void> {
    await logActivity('print', entityType, description, { entityId });
}

// ===========================================
// STATS
// ===========================================

export async function getActivityStats(): Promise<{
    ok: boolean;
    error?: string;
    todayCount: number;
    weekCount: number;
    byAction: Record<ActivityAction, number>;
}> {
    try {
        ensureAuth();
        const tenant = accountScopeEmail();
        if (!tenant) {
            return {
                ok: false,
                error: 'No signed-in tenant; audit stats unavailable.',
                todayCount: 0,
                weekCount: 0,
                byAction: {} as Record<ActivityAction, number>,
            };
        }
        const tenantClause = `account_email="${sanitizeFilter(tenant)}"`;

        const today = new Date();
        today.setHours(0, 0, 0, 0);

        const weekAgo = new Date();
        weekAgo.setDate(weekAgo.getDate() - 7);

        const todayLogs = await pb.collection('activity_logs').getList(1, 1, {
            filter: `${tenantClause} && created>="${pbBound(today.toISOString())}"`,
        });

        const weekLogs = await pb.collection('activity_logs').getFullList<ActivityLogRecord>({
            filter: `${tenantClause} && created>="${pbBound(weekAgo.toISOString())}"`,
        });

        const byAction: Record<string, number> = {};
        weekLogs.forEach((log) => {
            byAction[log.action] = (byAction[log.action] || 0) + 1;
        });

        return {
            ok: true,
            todayCount: todayLogs.totalItems,
            weekCount: weekLogs.length,
            byAction: byAction as Record<ActivityAction, number>,
        };
    } catch (error) {
        console.error('Error fetching activity stats:', error);
        return {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
            todayCount: 0,
            weekCount: 0,
            byAction: {} as Record<ActivityAction, number>,
        };
    }
}
