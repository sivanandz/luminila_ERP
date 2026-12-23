/**
 * Pure authorization rules for credit-note return state changes.
 *
 * The browser helpers in src/lib/returns.ts already refuse illegal
 * transitions, but a client can call PocketBase directly, so the server route
 * (src/app/api/returns/route.ts) re-checks them before touching the record.
 * Keep this module dependency-free so it is testable without PocketBase.
 */

export type ReturnAction =
    | 'approve'
    | 'refund'
    | 'exchange'
    | 'cancel'
    | 'create';

/** Statuses a return can be in, matching CreditNoteStatus in returns.ts. */
export type ReturnStatus = 'pending' | 'approved' | 'refunded' | 'exchanged' | 'cancelled';

const TRANSITIONS: Record<Exclude<ReturnAction, 'create'>, { from: ReturnStatus[]; to: ReturnStatus }> = {
    approve: { from: ['pending'], to: 'approved' },
    refund: { from: ['approved'], to: 'refunded' },
    exchange: { from: ['approved'], to: 'exchanged' },
    cancel: { from: ['pending'], to: 'cancelled' },
};

/**
 * True when `action` may move a note from `status` to its next state.
 * Already-settled notes stay settled (the helpers treat a repeat as a no-op).
 */
export function isTransitionAllowed(action: ReturnAction, status: string | undefined): boolean {
    if (!status) return true; // a new note
    if (action === 'create') return status === 'pending';
    const rule = TRANSITIONS[action];
    if (!rule) return false;
    return rule.from.includes(status as ReturnStatus);
}

/** Status the action writes, or null when the action only creates a note. */
export function transitionTarget(action: ReturnAction): ReturnStatus | null {
    if (action === 'create') return null;
    return TRANSITIONS[action].to;
}

/** Human-readable refusal used by the route. */
export function transitionError(action: ReturnAction, status: string | undefined): string {
    const label = status || 'unknown';
    if (action === 'cancel' && status !== 'pending') {
        return `This return is ${label}; only a pending return can be cancelled.`;
    }
    if (action === 'approve') return `This return is ${label} and cannot be approved.`;
    if (action === 'refund' || action === 'exchange') {
        return `This return is ${label}; it must be approved before it can be settled.`;
    }
    return `This return is ${label} and cannot be ${action}d.`;
}
