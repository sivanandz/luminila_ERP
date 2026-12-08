/**
 * Cash Register & Shift Management
 * Handles cash drawer operations, shift tracking, and tender calculations using PocketBase
 */

import { accountScopeEmail, pb, sanitizeFilter } from './pocketbase';
import { pbBound } from './analytics-v2/range';
import { enqueueTask } from './concurrency';
import { normalizeDateBounds } from './utils';
import { ClientResponseError } from 'pocketbase';

/** `&& account_email = "…"` for tenant-scoped reads/writes (POS-22). */
function tenantClause(): string {
    const tenant = accountScopeEmail();
    return tenant ? ` && account_email = "${sanitizeFilter(tenant)}"` : '';
}

// =============================================
// Types
// =============================================

export type ShiftStatus = 'open' | 'closed' | 'suspended';

export interface CashRegisterShift {
    id: string;
    user: string; // Relation ID
    terminal_id?: string;
    opened_at: string;
    closed_at?: string;
    opening_balance: number;
    closing_balance?: number;
    expected_balance?: number;
    total_cash_sales: number;
    total_card_sales: number;
    total_upi_sales: number;
    total_cash_refunds: number;
    cash_added: number;
    cash_removed: number;
    variance?: number;
    variance_notes?: string;
    status: ShiftStatus;
    notes?: string;
    created: string;
    updated: string;
    // Expanded fields
    expand?: {
        user?: {
            name: string;
            email: string;
        };
    };
}

export interface DrawerOperation {
    id: string;
    shift: string; // Relation
    operation_type: 'add' | 'remove' | 'sale' | 'refund';
    amount: number;
    reason?: string;
    performed_by?: string;
    performed_at: string;
    created: string;
    updated: string;
}

export interface ShiftSummary {
    totalTransactions: number;
    cashSales: number;
    cardSales: number;
    upiSales: number;
    refunds: number;
    netCash: number;
    expectedBalance: number;
}

// =============================================
// Shift Management
// =============================================

/**
 * Open a new cash register shift
 */
export async function openShift(
    userId: string,
    openingBalance: number,
    terminalId?: string,
    notes?: string
): Promise<CashRegisterShift | null> {
    // Check for existing open or paused shift
    const existingShift = await getCurrentShift(userId);
    if (existingShift) {
        throw new Error('You already have an open shift. Please close it before opening a new one.');
    }
    const pausedShift = await getSuspendedShift(userId);
    if (pausedShift) {
        throw new Error('You have a paused shift. Please resume or close it before opening a new one.');
    }

    let createdShiftId: string | null = null;
    try {
        const record = await pb.collection('cash_register_shifts').create({
            account_email: accountScopeEmail(),
            user: userId,
            terminal_id: terminalId,
            opening_balance: openingBalance,
            // POS-9: the drawer ledger increments this field, so it must start
            // at the opening float; otherwise every Z-report is short by it.
            expected_balance: openingBalance,
            opened_at: new Date().toISOString(),
            status: 'open',
            notes,
            // Init totals
            total_cash_sales: 0,
            total_card_sales: 0,
            total_upi_sales: 0,
            total_cash_refunds: 0,
            cash_added: 0,
            cash_removed: 0
        });
        createdShiftId = record.id;

        // Record initial opening float in audit trail without incrementing cash_added.
        // The schema enum only accepts add|remove|sale|refund, so the float is an
        // 'add' with an explicit reason; the old 'opening_float' value was rejected
        // and silently swallowed, leaving no audit row at all.
        if (openingBalance > 0) {
            await pb.collection('cash_drawer_operations').create({
                account_email: accountScopeEmail(),
                shift: record.id,
                operation_type: 'add',
                amount: openingBalance,
                reason: "Opening Float",
                performed_by: userId,
                performed_at: new Date().toISOString()
            });
        }

        return record as unknown as CashRegisterShift;
    } catch (error) {
        // SW-16: the audit write no longer fails silently, so compensate the
        // shift row — an "open" shift with no opening-float record is a trap for
        // the next operator. Best-effort; a failed cleanup is logged loudly.
        if (createdShiftId) {
            await pb.collection('cash_register_shifts').delete(createdShiftId).catch((cleanupErr) => {
                console.error(
                    `[register] Could not roll back shift ${createdShiftId} after a failed opening float:`,
                    cleanupErr
                );
            });
        }
        console.error('Error opening shift:', error);
        // Log detailed PocketBase error info
        if (error instanceof ClientResponseError && error.response?.data) {
            console.error('PocketBase validation errors:', JSON.stringify(error.response.data, null, 2));
        }
        throw error;
    }
}

/**
 * Get the current open shift for a user
 */
export async function getCurrentShift(userId: string): Promise<CashRegisterShift | null> {
    try {
        const record = await pb.collection('cash_register_shifts').getFirstListItem<CashRegisterShift>(
            `user="${sanitizeFilter(userId)}" && status="open"${tenantClause()}`,
            {
                sort: '-created', // PocketBase uses 'created' instead of 'opened_at' usually, but we have opened_at.
                expand: 'user'
            }
        );
        return record;
    } catch {
        // 404 is normal if no shift open
        return null;
    }
}

/**
 * Get shift by ID
 */
export async function getShift(shiftId: string): Promise<CashRegisterShift | null> {
    try {
        const record = await pb.collection('cash_register_shifts').getOne<CashRegisterShift>(shiftId, {
            expand: 'user'
        });
        const tenant = accountScopeEmail();
        const owner = (record as CashRegisterShift & { account_email?: string }).account_email;
        if (tenant && owner && owner !== tenant) return null;
        return record;
    } catch (error) {
        console.error('Error getting shift:', error);
        return null;
    }
}

/**
 * Close a shift with reconciliation.
 *
 * P13: serialized per shift and validated, so two closes cannot interleave and
 * a NaN/negative closing balance cannot be persisted.
 */
export async function closeShift(
    shiftId: string,
    closingBalance: number,
    varianceNotes?: string
): Promise<CashRegisterShift | null> {
    if (!Number.isFinite(closingBalance) || closingBalance < 0) {
        throw new Error('Closing balance must be a non-negative number.');
    }

    return enqueueTask(`shift_${shiftId}`, async () => {
        // Re-read inside the lock: the caller's snapshot may be stale.
        const shift = await getShift(shiftId);
        if (!shift) {
            throw new Error('Shift not found');
        }

        if (shift.status !== 'open') {
            throw new Error('Shift is not open');
        }

        // Calculate expected balance (legacy rows may carry nulls)
        const expectedBalance =
            Number(shift.opening_balance || 0) +
            Number(shift.total_cash_sales || 0) -
            Number(shift.total_cash_refunds || 0) +
            Number(shift.cash_added || 0) -
            Number(shift.cash_removed || 0);

        // Calculate variance
        const variance = closingBalance - expectedBalance;

        const record = await pb.collection('cash_register_shifts').update<CashRegisterShift>(shiftId, {
            closed_at: new Date().toISOString(),
            closing_balance: closingBalance,
            expected_balance: expectedBalance,
            variance,
            variance_notes: varianceNotes,
            status: 'closed'
        });
        return record;
    });
}

/**
 * Get a paused/suspended shift for a user
 */
export async function getSuspendedShift(userId: string): Promise<CashRegisterShift | null> {
    try {
        const record = await pb.collection('cash_register_shifts').getFirstListItem<CashRegisterShift>(
            `user="${sanitizeFilter(userId)}" && status="suspended"${tenantClause()}`,
            {
                sort: '-created',
                expand: 'user'
            }
        );
        return record;
    } catch {
        return null;
    }
}

/**
 * Suspend a shift (pause without closing)
 */
export async function suspendShift(shiftId: string): Promise<boolean> {
    try {
        const shift = await getShift(shiftId);
        if (!shift || shift.status !== 'open') return false;
        await pb.collection('cash_register_shifts').update(shiftId, {
            status: 'suspended'
        });
        return true;
    } catch (error) {
        console.error('Error suspending shift:', error);
        return false;
    }
}

/**
 * Resume a suspended shift
 */
export async function resumeShift(shiftId: string): Promise<boolean> {
    try {
        const shift = await getShift(shiftId);
        if (!shift || shift.status !== 'suspended') return false;
        await pb.collection('cash_register_shifts').update(shiftId, {
            status: 'open'
        });
        return true;
    } catch (error) {
        console.error('Error resuming shift:', error);
        return false;
    }
}

// =============================================
// Cash Drawer Operations
// =============================================

/**
 * Add cash to drawer (e.g., float, cash drop)
 */
export async function addCashToDrawer(
    shiftId: string,
    amount: number,
    reason: string,
    performedBy: string
): Promise<boolean> {
    // P12: reject non-positive/non-finite amounts before they move the drawer.
    if (!Number.isFinite(amount) || amount <= 0) {
        throw new Error('Amount must be a positive number.');
    }
    return enqueueTask(`shift_${shiftId}`, async () => {
        const shift = await getShift(shiftId);
        if (!shift) throw new Error('Shift not found');
        if (shift.status !== 'open') throw new Error('Shift is not open');

        // Record operation
        await pb.collection('cash_drawer_operations').create({
            account_email: accountScopeEmail(),
            shift: shiftId,
            operation_type: 'add',
            amount,
            reason,
            performed_by: performedBy,
            performed_at: new Date().toISOString()
        });

        // Update shift total atomically
        await pb.collection('cash_register_shifts').update(shiftId, {
            'cash_added+': amount,
            'expected_balance+': amount
        });

        return true;
    });
}

/**
 * Remove cash from drawer (e.g., cash pickup, payout)
 */
export async function removeCashFromDrawer(
    shiftId: string,
    amount: number,
    reason: string,
    performedBy: string
): Promise<boolean> {
    // P12: a negative remove used to ADD cash; an over-remove drove the
    // expected balance negative.
    if (!Number.isFinite(amount) || amount <= 0) {
        throw new Error('Amount must be a positive number.');
    }
    return enqueueTask(`shift_${shiftId}`, async () => {
        const shift = await getShift(shiftId);
        if (!shift) throw new Error('Shift not found');
        if (shift.status !== 'open') throw new Error('Shift is not open');

        const expectedBalance =
            Number(shift.opening_balance || 0) +
            Number(shift.total_cash_sales || 0) -
            Number(shift.total_cash_refunds || 0) +
            Number(shift.cash_added || 0) -
            Number(shift.cash_removed || 0);
        if (amount > expectedBalance) {
            throw new Error(`Cannot remove ${amount}; the drawer's expected balance is ${expectedBalance}.`);
        }

        // Record operation
        await pb.collection('cash_drawer_operations').create({
            account_email: accountScopeEmail(),
            shift: shiftId,
            operation_type: 'remove',
            amount,
            reason,
            performed_by: performedBy,
            performed_at: new Date().toISOString()
        });

        // Update shift total atomically
        await pb.collection('cash_register_shifts').update(shiftId, {
            'cash_removed+': amount,
            'expected_balance-': amount
        });
        return true;
    });
}

/**
 * Record a cash refund paid out of the drawer.
 *
 * Two writes matter: the cash_drawer_operations row is the audit trail, and
 * total_cash_refunds is what closeShift subtracts from the expected balance.
 * Refunds previously wrote neither, so every cash return produced a false
 * variance at shift close.
 */
export async function recordCashRefund(
    shiftId: string,
    amount: number,
    reason: string,
    performedBy: string
): Promise<boolean> {
    if (!Number.isFinite(amount) || amount <= 0) return false;

    return enqueueTask(`shift_${shiftId}`, async () => {
        try {
            // Balance first: a correct expected balance matters more than a
            // missing audit row. A failed audit insert is logged, not treated
            // as a failed refund, so callers never reverse a balance that did
            // change.
            await pb.collection('cash_register_shifts').update(shiftId, {
                'total_cash_refunds+': amount,
                'expected_balance-': amount
            });

            try {
                await pb.collection('cash_drawer_operations').create({
                    account_email: accountScopeEmail(),
                    shift: shiftId,
                    operation_type: 'refund',
                    amount,
                    reason,
                    performed_by: performedBy,
                    performed_at: new Date().toISOString()
                });
            } catch (opError) {
                console.warn('Cash refund applied to shift but drawer audit row failed:', opError);
            }

            return true;
        } catch (error) {
            console.error('Error recording cash refund:', error);
            return false;
        }
    });
}

/**
 * Get all operations for a shift
 */
export async function getShiftOperations(shiftId: string): Promise<DrawerOperation[]> {
    try {
        const records = await pb.collection('cash_drawer_operations').getFullList<DrawerOperation>({
            filter: `shift="${sanitizeFilter(shiftId)}"${tenantClause()}`,
            sort: 'performed_at'
        });
        return records;
    } catch (error) {
        console.error('Error getting shift operations:', error);
        return [];
    }
}

// =============================================
// Tender Tracking
// =============================================

/**
 * Calculate change for a cash transaction
 */
export function calculateChange(totalAmount: number, cashTendered: number): number {
    return Math.max(0, cashTendered - totalAmount);
}

/**
 * Record tender information for a sale
 */
export async function recordTender(
    saleId: string,
    shiftId: string,
    cashTendered: number,
    changeGiven: number
): Promise<boolean> {
    try {
        await pb.collection('sales').update(saleId, {
            cash_tendered: cashTendered,
            change_given: changeGiven,
            register_shift_id: shiftId
        });

        // Also update shift sales total if it's a cash sale?
        // Logic might be duplicated here vs where sale is created.
        // Assuming Sale Creation updates the shift totals, or we rely on aggregation.
        // For simplicity, let's assume we update shift totals here if we want real-time shift stats.
        // But cleaner to do it at sale creation.

        return true;
    } catch (error) {
        console.error('Error recording tender:', error);
        return false;
    }
}

// =============================================
// Shift History & Reporting
// =============================================

/**
 * Get shift history for a user or all users
 */
export async function getShiftHistory(
    options: {
        userId?: string;
        startDate?: string;
        endDate?: string;
        status?: ShiftStatus;
        limit?: number;
    } = {}
): Promise<CashRegisterShift[]> {
    try {
        let filter = '';
        const conditions: string[] = ['id != ""'];
        const scope = tenantClause().replace(/^ && /, '');
        if (scope) conditions.push(scope);

        if (options.userId) conditions.push(`user="${sanitizeFilter(options.userId)}"`);
        if (options.status) conditions.push(`status="${options.status}"`);
        const { start, end } = normalizeDateBounds(options.startDate, options.endDate);
        if (start) conditions.push(`opened_at>="${start}"`);
        if (end) conditions.push(`opened_at<="${end}"`);

        filter = conditions.join(' && ');

        const records = await pb.collection('cash_register_shifts').getList<CashRegisterShift>(1, options.limit || 50, {
            filter,
            sort: '-opened_at',
            expand: 'user'
        });

        return records.items;
    } catch (error) {
        console.error('Error getting shift history:', error);
        return [];
    }
}

/**
 * Get shift summary statistics
 */
export async function getShiftSummary(shiftId: string): Promise<ShiftSummary | null> {
    const shift = await getShift(shiftId);
    if (!shift) return null;

    // Get transaction count for this shift
    // PocketBase doesn't have a direct count API without fetching list or setting expected total
    // But we can fetch with limit 1 and get totalItems
    try {
        const salesResult = await pb.collection('sales').getList(1, 1, {
            filter: `register_shift_id="${sanitizeFilter(shiftId)}"${tenantClause()}`
        });

        const count = salesResult.totalItems;

        const expectedBalance =
            shift.opening_balance +
            shift.total_cash_sales -
            shift.total_cash_refunds +
            shift.cash_added -
            shift.cash_removed;

        return {
            totalTransactions: count,
            cashSales: shift.total_cash_sales,
            cardSales: shift.total_card_sales,
            upiSales: shift.total_upi_sales,
            refunds: shift.total_cash_refunds,
            netCash: shift.total_cash_sales - shift.total_cash_refunds,
            expectedBalance
        };

    } catch {
        return null;
    }
}

const PARKED_CARTS_KEY = 'pos_parked_carts';

/** Load tenant-scoped parked/held POS carts from PocketBase store_settings. */
export async function loadParkedCartsCloud<T = unknown>(): Promise<T[] | null> {
    const tenant = accountScopeEmail();
    if (!tenant) return null;
    try {
        const record = await pb.collection('store_settings').getFirstListItem<{ value?: unknown }>(
            `key="${PARKED_CARTS_KEY}" && account_email="${sanitizeFilter(tenant)}"`
        );
        const val = record?.value;
        const parsed = typeof val === 'string' ? JSON.parse(val) : val;
        return Array.isArray(parsed) ? (parsed as T[]) : null;
    } catch {
        return null;
    }
}

/** Persist tenant-scoped parked/held POS carts to PocketBase store_settings. */
export async function saveParkedCartsCloud<T = unknown>(carts: T[]): Promise<void> {
    const tenant = accountScopeEmail();
    if (!tenant) return;
    try {
        const existing = await pb
            .collection('store_settings')
            .getFirstListItem<{ id: string }>(
                `key="${PARKED_CARTS_KEY}" && account_email="${sanitizeFilter(tenant)}"`
            )
            .catch(() => null);
        if (existing) {
            await pb.collection('store_settings').update(existing.id, { value: carts });
        } else {
            await pb.collection('store_settings').create({
                key: PARKED_CARTS_KEY,
                value: carts,
                category: 'pos',
                account_email: tenant,
            });
        }
    } catch (err) {
        console.warn('[register] Could not sync parked carts to cloud:', err);
    }
}

/**
 * Get today's shift for a user (most recent)
 */
export async function getTodayShift(userId: string): Promise<CashRegisterShift | null> {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const todayStr = pbBound(today.toISOString());

    try {
        const record = await pb.collection('cash_register_shifts').getFirstListItem<CashRegisterShift>(
            `user="${sanitizeFilter(userId)}" && opened_at>="${todayStr}"${tenantClause()}`,
            {
                sort: '-opened_at',
                expand: 'user'
            }
        );
        return record;
    } catch {
        return null; // Not found
    }
}
