/// <reference path="../pb_data/types.d.ts" />

/**
 * Deep Scan authorization bypass (CWE-862, medium): `credit_notes` and
 * `bank_accounts` / `bank_transactions` write rules checked authentication and
 * tenant ownership only, so an explicitly read-only Viewer could approve or
 * cancel returns, edit settlement metadata and rewrite a bank balance.
 *
 * The fix reuses the data-plane writer predicate from 1795500000 (tenant owner,
 * or Admin / Manager / Staff / custom role through the `:auth`-scoped role join):
 * a Viewer and a role-less user are no longer writers. Tenant checks stay in the
 * rule, and `account_email` stays frozen on update.
 *
 * Rules are written through `unmarshal()`: direct property assignment on a
 * collection wrapper silently no-ops in the PocketBase 0.25 JS bridge.
 */
const TENANT_MEMBER =
    '(@request.auth.email != "" && (account_email = @request.auth.email || account_email = @request.auth.account_email))';
const TENANT_BODY_OWNER =
    '(@request.body.account_email:isset = false || @request.body.account_email = @request.auth.email || @request.body.account_email = @request.auth.account_email)';
// `?=` (any-match): the all-match form denies a user whose roles are all custom.
const WRITER =
    '(@request.auth.email = account_email || (@collection.user_roles:auth.user ?= @request.auth.id && (@collection.user_roles:auth.role.name ?= "Admin" || @collection.user_roles:auth.role.name ?= "Manager" || @collection.user_roles:auth.role.name ?= "Staff" || @collection.user_roles:auth.role.is_system ?= false)))';
const WRITER_MARK = '@collection.user_roles:auth.role.is_system ?= false';
const BODY_GUARD = '@request.body.account_email:isset = false';

const WRITE_COLLECTIONS = ['credit_notes', 'credit_note_items', 'bank_accounts', 'bank_transactions'];

migrate((app) => {
    for (const name of WRITE_COLLECTIONS) {
        const col = app.findCollectionByNameOrId(name);
        if (!col) continue;
        const next = {};
        for (const kind of ['createRule', 'updateRule', 'deleteRule']) {
            const rule = col[kind] ? String(col[kind]) : '';
            if (rule === '') continue;
            // Already gated by a writer predicate (idempotent re-run).
            if (rule.includes(WRITER_MARK)) continue;
            next[kind] = `(${rule}) && ${WRITER}`;
        }
        if (Object.keys(next).length === 0) continue;
        unmarshal(next, col);
        app.save(col);
    }
}, (app) => {
    for (const name of WRITE_COLLECTIONS) {
        const col = app.findCollectionByNameOrId(name);
        if (!col) continue;
        const next = {};
        for (const kind of ['createRule', 'updateRule', 'deleteRule']) {
            // Undo `(${rule}) && ${WRITER}`: the prefix wrapper and the appended suffix.
            const rule = col[kind] ? String(col[kind]) : '';
            if (!rule.endsWith(`) && ${WRITER}`)) continue;
            next[kind] = rule.slice(1, -(WRITER.length + 5));
        }
        if (Object.keys(next).length === 0) continue;
        unmarshal(next, col);
        app.save(col);
    }
});
