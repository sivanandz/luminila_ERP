/**
 * PocketBase rule probe for the audit and inventory authorization migrations.
 *
 * It creates users, roles and records, so it must ONLY ever run against a
 * THROWAWAY PocketBase on this machine: a PB_RULES_URL that is not loopback is
 * refused. Without the three variables below it skips (exit 0):
 *
 *   set PB_RULES_URL=http://127.0.0.1:8098
 *   set PB_RULES_EMAIL=<throwaway superuser email>
 *   set PB_RULES_PASSWORD=<its password>
 *   node node_modules\tsx\dist\cli.mjs src/scripts/test-pb-rules.ts
 *
 * PB_RULES_SNAPSHOT=1 prints the write matrix instead of asserting.
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { DEFAULT_SETUP_ROLES } from '../lib/setup';

const BASE = process.env.PB_RULES_URL;
const EMAIL = process.env.PB_RULES_EMAIL;
const PASSWORD = process.env.PB_RULES_PASSWORD;
if (!BASE || !EMAIL || !PASSWORD) {
    console.log('pb-rules: skipped (point PB_RULES_URL, PB_RULES_EMAIL and PB_RULES_PASSWORD at a THROWAWAY PocketBase)');
    process.exit(0);
}

const base = new URL(BASE);
if (base.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname)) {
    console.error('pb-rules: refused — PB_RULES_URL must be a loopback THROWAWAY PocketBase');
    process.exit(1);
}

/** PocketBase ids are 15 lowercase alphanumerics; nothing else reaches a request path. */
function pbId(value: unknown): string {
    const id = String(value ?? '');
    if (!/^[a-z0-9]{15}$/.test(id)) throw new Error(`unexpected PocketBase id: ${id.slice(0, 40)}`);
    return id;
}

type Reply = { status: number; data: Record<string, unknown> & { items?: Array<Record<string, unknown>>; token?: string } };
const ok = (reply: Reply) => reply.status >= 200 && reply.status < 300;

async function api(path: string, init: { method?: string; body?: unknown; token?: string } = {}): Promise<Reply> {
    const res = await fetch(`${base.origin}${path}`, {
        method: init.method ?? 'GET',
        headers: {
            'Content-Type': 'application/json',
            ...(init.token ? { Authorization: init.token } : {}),
        },
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
    let data: Reply['data'] | null = null;
    try {
        data = (await res.json()) as Reply['data'];
    } catch {
        /* non-JSON reply */
    }
    return { status: res.status, data: data ?? {} };
}

/** `collection` and `id` come from this file's constants and from pbId(). */
const recordPath = (collection: string, id: string) => `/api/collections/${collection}/records/${id}`;

const A = 'a@tenant.test';
const B = 'b@tenant.test';
/** name → login email, tenant and (system or custom) role. */
const PERSONAS: Record<string, { email: string; tenant: string; role?: string }> = {
    owner: { email: A, tenant: A },
    admin: { email: 'a.admin@tenant.test', tenant: A, role: 'Admin' },
    manager: { email: 'a.manager@tenant.test', tenant: A, role: 'Manager' },
    staff: { email: 'a.staff@tenant.test', tenant: A, role: 'Staff' },
    custom: { email: 'a.custom@tenant.test', tenant: A, role: 'Custom Clerk' },
    customUpdate: { email: 'a.custom-update@tenant.test', tenant: A, role: 'Stock Adjuster' },
    viewer: { email: 'a.viewer@tenant.test', tenant: A, role: 'Viewer' },
    norole: { email: 'a.norole@tenant.test', tenant: A },
    adminB: { email: 'b.admin@tenant.test', tenant: B, role: 'Admin' },
};

const INVENTORY_ROLE_PERMISSIONS: Record<string, string[]> = {
    Admin: ['create', 'read', 'update', 'delete'],
    Manager: ['create', 'read', 'update'],
    Staff: ['read', 'update'],
    Viewer: ['read'],
    'Custom Clerk': ['read'],
    'Stock Adjuster': ['update'],
};
const VARIANT_WRITES: Record<string, string[]> = {
    owner: ['create', 'update', 'delete'],
    admin: ['create', 'update', 'delete'],
    manager: ['create', 'update'],
    staff: ['update'],
    customUpdate: ['update'],
};
/** Collections whose write rules deny role-less and Viewer-only users. */
const WRITER_COLLECTIONS = [
    'sales', 'sale_items', 'invoices', 'invoice_items', 'invoice_payments', 'discounts',
    'cash_register_shifts', 'cash_drawer_operations', 'delivery_challans', 'shipments',
    'order_packing', 'payment_links', 'stock_movements', 'product_variants',
    // 1795800000: a Viewer could approve/cancel returns and rewrite bank balances.
    'credit_notes', 'credit_note_items', 'bank_accounts', 'bank_transactions',
];
const WRITERS = ['owner', 'admin', 'manager', 'staff', 'custom'];
const NON_WRITERS = ['viewer', 'norole', 'adminB'];

let passed = 0;
let failed = 0;
async function test(name: string, fn: () => Promise<void>) {
    try {
        await fn();
        passed += 1;
        console.log(`  PASS  ${name}`);
    } catch (error) {
        failed += 1;
        console.error(`  FAIL  ${name}`);
        console.error(`        ${error instanceof Error ? error.message : String(error)}`);
    }
}

async function main(): Promise<void> {
    const superuser = String((await api('/api/collections/_superusers/auth-with-password', {
        method: 'POST', body: { identity: EMAIL, password: PASSWORD },
    })).data.token ?? '');
    if (!superuser) {
        console.error('pb-rules: could not authenticate the throwaway superuser');
        process.exit(1);
    }
    const su = { token: superuser };

    async function findOne(collection: string, filter: string): Promise<string | null> {
        const reply = await api(`/api/collections/${collection}/records?filter=${encodeURIComponent(filter)}`, su);
        return reply.data.items?.[0]?.id ? pbId(reply.data.items[0].id) : null;
    }
    /** Auth records need a password to exist; sessions come from impersonation. */
    const probePassword = randomBytes(24).toString('hex');
    const NEW_USER = { password: probePassword, passwordConfirm: probePassword };
    const create = async (collection: string, body: Record<string, unknown>, token = superuser): Promise<Reply> =>
        api(`/api/collections/${collection}/records`, { method: 'POST', token, body });
    const remove = (collection: string, id: string) => api(recordPath(collection, id), { method: 'DELETE', token: superuser });
    const ensureUser = async (email: string, tenant: string): Promise<string> =>
        (await findOne('users', `email="${email}"`)) ?? pbId((await create('users', { email, account_email: tenant, name: email, is_active: true, emailVisibility: true, ...NEW_USER })).data.id);
    /** `owner` is the tenant of a custom role, or '' for a system role. */
    const ensureRole = async (name: string, owner: string): Promise<string> =>
        (await findOne('roles', `name="${name}"`)) ?? pbId((await create('roles', {
            name, is_system: !owner, account_email: owner,
            permissions: {
                ...(DEFAULT_SETUP_ROLES.find((role) => role.name === name)?.permissions ?? {}),
                inventory: INVENTORY_ROLE_PERMISSIONS[name],
                ...(name === 'Manager' ? { users: ['read'] } : {}),
            },
        })).data.id);

    const roleId: Record<string, string> = {};
    for (const name of [...Object.keys(INVENTORY_ROLE_PERMISSIONS), 'Custom Clerk']) {
        roleId[name] = await ensureRole(name, ['Custom Clerk', 'Stock Adjuster'].includes(name) ? A : '');
    }
    for (const [name, permissions] of Object.entries({
        Manager: { settings: ['read'], products: ['create'] },
        'Custom Clerk': { settings: ['read', 'update'] },
    })) {
        const reply = await api(recordPath('roles', roleId[name]), {
            method: 'PATCH', token: superuser, body: { permissions },
        });
        assert.equal(reply.status, 200, `could not set ${name} test permissions`);
    }

    const tokens: Record<string, string> = {};
    const userIds: Record<string, string> = {};
    for (const [persona, info] of Object.entries(PERSONAS)) {
        const userId = await ensureUser(info.email, info.tenant);
        userIds[persona] = userId;
        const roles = info.role ? [info.role] : [];
        if (persona === 'customUpdate') roles.push('Viewer');
        for (const role of roles) {
            const assignedRole = roleId[role];
            if (await findOne('user_roles', `user="${userId}" && role="${assignedRole}" && account_email="${info.tenant}"`)) continue;
            const assignment = await create('user_roles', { user: userId, role: assignedRole, account_email: info.tenant });
            assert.ok(ok(assignment), `${persona} could not be assigned ${role} (${assignment.status})`);
        }
        tokens[persona] = String((await api(`/api/collections/users/impersonate/${userId}`, {
            method: 'POST', token: superuser, body: { duration: 3600 },
        })).data.token ?? '');
    }

    const collectionNames: Record<string, string> = {};
    for (const item of (await api('/api/collections?perPage=200', su)).data.items ?? []) {
        collectionNames[String(item.id)] = String(item.name);
    }
    const schemas: Record<string, Array<Record<string, unknown>>> = {};
    const relationTargets: Record<string, string> = {};
    // Values carry the run's tag so a re-run against the same database cannot
    // collide with the rows an earlier run left behind.
    const runTag = randomBytes(3).toString('hex');
    let probeCounter = 0;
    /** One existing tenant-A row of the collection a required relation points at. */
    async function relationTarget(collectionId: string): Promise<string> {
        if (relationTargets[collectionId] && relationTargets[collectionId] !== 'pending') return relationTargets[collectionId];
        const target = collectionNames[collectionId];
        if (!target || relationTargets[collectionId] === 'pending') throw new Error(`cannot resolve relation ${collectionId}`);
        relationTargets[collectionId] = 'pending';
        relationTargets[collectionId] = await findOne(target, `account_email="${A}"`)
            ?? pbId((await create(target, await minimalRecord(target, A))).data.id);
        return relationTargets[collectionId];
    }
    /** A valid record for `collection`: every required non-system field filled. */
    async function minimalRecord(collection: string, tenant: string): Promise<Record<string, unknown>> {
        schemas[collection] ??= ((await api(`/api/collections/${collection}`, su)).data.fields ?? []) as Array<Record<string, unknown>>;
        const body: Record<string, unknown> = { account_email: tenant };
        for (const field of schemas[collection]) {
            const name = String(field.name ?? '');
            if (field.system || !field.required || name === 'account_email') continue;
            probeCounter += 1;
            switch (field.type) {
                case 'number': body[name] = Math.max(Number(field.min ?? 0), 1); break;
                case 'bool': body[name] = true; break;
                case 'select': body[name] = (field.values as string[])[0]; break;
                case 'json': body[name] = {}; break;
                case 'date': body[name] = new Date().toISOString(); break;
                case 'relation': body[name] = await relationTarget(String(field.collectionId)); break;
                case 'url': body[name] = 'https://example.com'; break;
                case 'email': body[name] = `p${runTag}${probeCounter}@example.com`; break;
                default: body[name] = `${name} ${runTag}${probeCounter}`;
            }
        }
        return body;
    }

    console.log('pb-rules');
    for (const collection of ['categories', 'product_attributes', 'inventory_locations']) {
        await test(`${collection}: mutations require both tenant ownership and a write grant`, async () => {
            for (const persona of ['admin', 'custom', 'manager', 'viewer', 'norole', 'adminB']) {
                const token = tokens[persona];
                const settings = ['admin', 'custom'].includes(persona);
                const mayCreate = settings || (collection === 'categories' && persona === 'manager');
                const body = { ...(await minimalRecord(collection, A)), name: `Metadata ${runTag}` };
                const created = await create(collection, body, token);
                if (ok(created)) await remove(collection, pbId(created.data.id));
                assert.equal(ok(created), mayCreate, `${persona}: create returned ${created.status}`);

                const seed = await create(collection, body);
                assert.equal(seed.status, 200, `could not seed ${collection}`);
                const id = pbId(seed.data.id);
                const path = recordPath(collection, id);
                try {
                    if (persona === 'viewer') {
                        assert.equal((await api(path, { token })).status, 200, 'Viewer lost read access');
                    }
                    const changeOwner = await api(path, { method: 'PATCH', token, body: { account_email: B } });
                    assert.equal(changeOwner.status, 404, `${persona}: changed ownership`);
                    const updated = await api(path, { method: 'PATCH', token, body: { name: 'Renamed' } });
                    assert.equal(ok(updated), settings, `${persona}: update returned ${updated.status}`);
                    const deleted = await api(path, { method: 'DELETE', token });
                    assert.equal(ok(deleted), settings, `${persona}: delete returned ${deleted.status}`);
                } finally {
                    await remove(collection, id);
                }
            }
        });
    }
    const snapshot = process.env.PB_RULES_SNAPSHOT === '1';
    const matrix: Record<string, Record<string, string>> = {};

    if (!snapshot) {
        const directory = '/api/collections/users/records';
        const listedIds = async (token: string) => {
            const reply = await api(directory, { token });
            assert.equal(reply.status, 200);
            return new Set(reply.data.items?.map((item) => item.id));
        };

        await test('users: directory reads require tenant membership and directory permission', async () => {
            for (const persona of ['owner', 'admin', 'manager', 'staff', 'custom', 'viewer', 'norole', 'adminB']) {
                const token = tokens[persona];
                const ids = await listedIds(token);
                assert.ok(ids.has(userIds[persona]), `${persona} cannot list their own record`);
                assert.equal((await api(recordPath('users', userIds[persona]), { token })).status, 200, persona);
                const canReadDirectory = ['admin', 'manager'].includes(persona);
                assert.equal(ids.has(userIds.adminB), persona === 'adminB', persona);
                if (persona !== 'owner') {
                    assert.equal(ids.has(userIds.owner), canReadDirectory, persona);
                    const peer = await api(recordPath('users', userIds.owner), { token });
                    assert.equal(peer.status, canReadDirectory ? 200 : 404, persona);
                    if (canReadDirectory) assert.equal(peer.data.email, A);
                } else {
                    assert.deepEqual(ids, new Set([userIds.owner]));
                }
                if (persona !== 'adminB') {
                    assert.equal((await api(recordPath('users', userIds.adminB), { token })).status, 404, persona);
                }
            }
            assert.deepEqual(await listedIds(''), new Set());
        });

        await test('users: custom reader grants use exact actions and current tenant role assignments', async () => {
            const token = tokens.staff;
            const peerPath = recordPath('users', userIds.owner);
            const localRole = await ensureRole('Directory reader', A, { users: ['update', 'read'] });
            const foreignRole = await ensureRole('Foreign directory reader', B, { users: ['read'] });
            for (const [role, tenant] of [[foreignRole, A], [localRole, B], [localRole, A]]) {
                const link = pbId((await create('user_roles', { user: userIds.staff, role, account_email: tenant })).data.id);
                try {
                    const allowed = role === localRole && tenant === A;
                    assert.equal((await listedIds(token)).has(userIds.owner), allowed);
                    assert.equal((await api(peerPath, { token })).status, allowed ? 200 : 404);
                    if (allowed) {
                        const updated = await api(recordPath('roles', role), {
                            method: 'PATCH', token: superuser, body: { permissions: { users: ['read-all'], settings: ['read'] } },
                        });
                        assert.equal(updated.status, 200);
                        assert.equal((await api(peerPath, { token })).status, 404);
                    }
                } finally {
                    await remove('user_roles', link);
                }
        await test('purchase order and line creation require a tenant procurement grant', async () => {
            const assertCreate = async (persona: string, allowed: boolean) => {
                for (const collection of ['purchase_orders', 'purchase_order_items']) {
                    const body = await minimalRecord(collection, A);
                    const reply = await create(collection, body, tokens[persona]);
                    if (ok(reply)) await remove(collection, pbId(reply.data.id));
                    assert.equal(reply.status, allowed ? 200 : 400,
                        `${persona} creating ${collection}: ${JSON.stringify(reply.data).slice(0, 200)}`);
                }
            };
            const setCustomPermissions = async (purchaseOrders: string | string[]) => {
                const reply = await api(recordPath('roles', roleId['Custom Clerk']), {
                    method: 'PATCH', token: superuser,
                    body: { permissions: { purchase_orders: purchaseOrders, sales: ['create'] } },
                });
                assert.equal(reply.status, 200, 'could not change the custom role fixture');
            };
            for (const persona of ['admin', 'manager']) await assertCreate(persona, true);
            for (const persona of ['staff', 'viewer', 'norole', 'adminB']) await assertCreate(persona, false);
            try {
                await setCustomPermissions(['read']);
                await assertCreate('custom', false);
                await setCustomPermissions(['read', 'create']);
                await assertCreate('custom', true);
                await setCustomPermissions('create');
                await assertCreate('custom', false);
            } finally {
                await setCustomPermissions([]);
            }
        });
    }

    for (const collection of WRITER_COLLECTIONS) {
        const variants = collection === 'product_variants';
        const name = variants
            ? 'product_variants: tenant inventory action permissions govern each write'
            : `${collection}: only owner / Admin / Manager / Staff / custom roles may write`;
        const run = async () => {
            matrix[collection] = {};
            for (const persona of [...WRITERS, ...NON_WRITERS, ...(variants ? ['customUpdate'] : [])]) {
                const token = tokens[persona];
                const created = await create(collection, await minimalRecord(collection, A), token);
                // Owned rows the persona tries to update and delete.
                const seeds: string[] = [];
                for (let i = 0; i < 2; i += 1) {
                    const seed = await create(collection, await minimalRecord(collection, A));
                    if (!ok(seed)) throw new Error(`seed ${collection} failed: ${seed.status} ${JSON.stringify(seed.data).slice(0, 200)}`);
                    seeds.push(pbId(seed.data.id));
                }
                const updated = await api(recordPath(collection, seeds[0]), { method: 'PATCH', token, body: {} });
                const deleted = await api(recordPath(collection, seeds[1]), { method: 'DELETE', token });
                matrix[collection][persona] = `create ${created.status} / update ${updated.status} / delete ${deleted.status}`;
                for (const id of seeds) await remove(collection, id);
                if (ok(created)) await remove(collection, pbId(created.data.id));
                if (!snapshot) {
                    const expected = WRITERS.includes(persona);
                    // Invoices were already deletable only by the owner or an Admin.
                    const mayDelete = collection === 'invoices' ? ['owner', 'admin'].includes(persona) : expected;
                    for (const [verb, reply, allowed] of [['create', created, expected], ['update', updated, expected], ['delete', deleted, mayDelete]] as const) {
                        assert.equal(ok(reply), variants ? (VARIANT_WRITES[persona] ?? []).includes(verb) : allowed, `${persona} ${verb} returned ${reply.status} ${JSON.stringify(reply.data).slice(0, 160)}`);
                    }
                }
            }
        };
        if (snapshot) await run();
        else await test(name, run);
    }

    await test('catalog mutations require the matching inventory grant in the same tenant', async () => {
        const users = await Promise.all(['custom', 'viewer'].map((persona) =>
            ensureUser(PERSONAS[persona].email, A)));
        const catalogRole = pbId((await create('roles', {
            name: `Catalog creator ${runTag}`,
            account_email: A,
            permissions: { inventory: ['create'], products: ['update', 'delete'] },
        })).data.id);
        const catalogLink = pbId((await create('user_roles', {
            user: users[0], role: catalogRole, account_email: A,
        })).data.id);
        const foreignRole = pbId((await create('roles', {
            name: `Foreign catalog writer ${runTag}`,
            account_email: B,
            permissions: { inventory: ['create', 'update', 'delete'] },
        })).data.id);
        const foreignLink = pbId((await create('user_roles', {
            user: users[1], role: foreignRole, account_email: A,
        })).data.id);
        try {
            const actions = ['create', 'update', 'delete'] as const;
            const expected = {
                owner: actions,
                admin: actions,
                custom: ['create'],
                viewer: [],
                norole: [],
                adminB: [],
                anonymous: [],
            } as const;
            for (const collection of ['products', 'categories']) {
                for (const [persona, permissions] of Object.entries(expected)) {
                    const token = tokens[persona];
                    const created = await create(collection, await minimalRecord(collection, A), token ?? '');
                    const id = pbId((await create(collection, await minimalRecord(collection, A))).data.id);
                    const updated = await api(recordPath(collection, id), { method: 'PATCH', token, body: { name: `Edited ${persona}` } });
                    const deleted = await api(recordPath(collection, id), { method: 'DELETE', token });
                    await remove(collection, id);
                    if (ok(created)) await remove(collection, pbId(created.data.id));
                    [created, updated, deleted].forEach((reply, index) => {
                        const action = actions[index];
                        assert.equal(ok(reply), (permissions as readonly string[]).includes(action),
                            `${collection}: ${persona} ${action} returned ${reply.status}`);
                    });
                }

                const { account_email: _owner, ...unstamped } = await minimalRecord(collection, A);
                assert.equal(ok(await create(collection, unstamped, tokens.custom)), false, 'missing owner');
                const id = pbId((await create(collection, await minimalRecord(collection, A))).data.id);
                const reassigned = await api(recordPath(collection, id), {
                    method: 'PATCH', token: tokens.admin, body: { account_email: B },
                });
                await remove(collection, id);
                assert.equal(ok(reassigned), false, 'owner must remain immutable');
            }

            const changed = await api(recordPath('roles', catalogRole), {
                method: 'PATCH', token: superuser, body: { permissions: { inventory: ['update', 'delete'] } },
            });
            assert.ok(ok(changed), 'role edit succeeds');
            assert.equal(ok(await create('products', await minimalRecord('products', A), tokens.custom)), false,
                'an existing session loses a revoked grant');
            const id = pbId((await create('products', await minimalRecord('products', A))).data.id);
            const updated = await api(recordPath('products', id), {
                method: 'PATCH', token: tokens.custom, body: { is_active: true },
            });
            const deleted = await api(recordPath('products', id), { method: 'DELETE', token: tokens.custom });
            await remove('products', id);
            assert.ok(ok(updated), 'an existing session gains update');
            assert.ok(ok(deleted), 'an existing session gains delete');
        } finally {
            await remove('user_roles', catalogLink);
            await remove('user_roles', foreignLink);
            await remove('roles', catalogRole);
            await remove('roles', foreignRole);
        }
    await test('deleting a product requires inventory delete because it removes variants', async () => {
        const product = pbId((await create('products', await minimalRecord('products', A))).data.id);
        const variant = pbId((await create('product_variants', {
            ...await minimalRecord('product_variants', A), product,
        })).data.id);
        for (const persona of ['staff', 'manager', 'custom', 'adminB']) {
            const denied = await api(recordPath('products', product), { method: 'DELETE', token: tokens[persona] });
            assert.equal(denied.status, 404, `${persona} product delete returned ${denied.status}`);
            assert.equal((await api(recordPath('product_variants', variant), su)).status, 200);
        }
        const allowed = await api(recordPath('products', product), { method: 'DELETE', token: tokens.admin });
        assert.equal(allowed.status, 204);
        assert.equal((await api(recordPath('product_variants', variant), su)).status, 404);
    await test('loyalty balances and ledger writes require customer update authority', async () => {
        const customer = pbId((await create('customers', await minimalRecord('customers', A))).data.id);
        const accountBody = { customer, account_email: A, current_balance: 25, total_points_earned: 25 };
        const writers = ['owner', 'admin', 'manager', 'staff'];
        for (const persona of [...writers, 'custom', ...NON_WRITERS]) {
            const token = tokens[persona];
            const mayWrite = writers.includes(persona);
            const seed = await create('loyalty_accounts', accountBody);
            const account = pbId(seed.data.id);
            const ledgerBody = { account, account_email: A, type: 'adjust', points: 5, balance_after: 30 };
            const entry = pbId((await create('loyalty_transactions', ledgerBody)).data.id);
            const read = (collection: string, id: string, token: string) => api(recordPath(collection, id), { token });
            const patch = (collection: string, id: string, body: unknown) =>
                api(recordPath(collection, id), { method: 'PATCH', token, body });
            const deleteWithRole = (collection: string, id: string) =>
                api(recordPath(collection, id), { method: 'DELETE', token });

            assert.equal(ok(await read('loyalty_accounts', account, token)), persona !== 'adminB', `${persona} account read`);
            assert.equal(ok(await read('loyalty_transactions', entry, token)), persona !== 'adminB', `${persona} ledger read`);
            const created = await create('loyalty_accounts', accountBody, token);
            const updated = await patch('loyalty_accounts', account, { 'current_balance+': 5, 'total_points_earned+': 5 });
            const recorded = await create('loyalty_transactions', ledgerBody, token);
            const edited = await patch('loyalty_transactions', entry, { description: 'Adjustment' });
            const deleted = await deleteWithRole('loyalty_transactions', entry);
            for (const [operation, reply] of Object.entries({ created, updated, recorded, edited, deleted })) {
                assert.equal(ok(reply), mayWrite, `${persona} ${operation} returned ${reply.status}`);
            }
            const persisted = await read('loyalty_accounts', account, superuser);
            assert.equal(persisted.data.current_balance, mayWrite ? 30 : 25, `${persona} balance`);
            assert.equal(persisted.data.total_points_earned, mayWrite ? 30 : 25, `${persona} lifetime earned`);
            // Remove ledger references so they cannot mask an authorization result.
            if (ok(recorded)) await remove('loyalty_transactions', pbId(recorded.data.id));
            if (!ok(deleted)) await remove('loyalty_transactions', entry);
            assert.equal(ok(await deleteWithRole('loyalty_accounts', account)), mayWrite, `${persona} account delete`);
            if (ok(created)) await remove('loyalty_accounts', pbId(created.data.id));
            await remove('loyalty_accounts', account);
        }
        await remove('customers', customer);
    });

    // activity_logs are claim markers that staff delete, so only update/delete are restricted.
    await test('activity_logs: any tenant member creates, only writers update and delete', async () => {
        for (const persona of [...WRITERS, ...NON_WRITERS]) {
            const token = tokens[persona];
            const created = await create('activity_logs', await minimalRecord('activity_logs', PERSONAS[persona].tenant), token);
            const seed = pbId((await create('activity_logs', await minimalRecord('activity_logs', A))).data.id);
            const updated = await api(recordPath('activity_logs', seed), { method: 'PATCH', token, body: {} });
            const deleted = await api(recordPath('activity_logs', seed), { method: 'DELETE', token });
            await remove('activity_logs', seed);
            if (ok(created)) await remove('activity_logs', pbId(created.data.id));
            assert.equal(ok(created), true, `${persona} create returned ${created.status}`);
            assert.equal(ok(updated), WRITERS.includes(persona), `${persona} update returned ${updated.status}`);
            assert.equal(ok(deleted), WRITERS.includes(persona), `${persona} delete returned ${deleted.status}`);
        }
    });

    await test('an Admin of another tenant cannot delete a customer, invoice or sales order', async () => {
        for (const collection of ['customers', 'invoices', 'sales_orders']) {
            const id = pbId((await create(collection, await minimalRecord(collection, A))).data.id);
            const denied = await api(recordPath(collection, id), { method: 'DELETE', token: tokens.adminB });
            assert.equal(ok(denied), false, `tenant B admin deleted a tenant A ${collection} (${denied.status})`);
            const allowed = await api(recordPath(collection, id), { method: 'DELETE', token: tokens.admin });
            assert.equal(ok(allowed), true, `tenant A admin could not delete its own ${collection} (${allowed.status})`);
        }
    });

    await test('a tenant session cannot send account_email on an update', async () => {
        const id = pbId((await create('customers', await minimalRecord('customers', A))).data.id);
        const reply = await api(recordPath('customers', id), {
            method: 'PATCH', token: tokens.admin, body: { account_email: B },
        });
        await remove('customers', id);
        assert.equal(reply.status, 404);
    });

    await test('a tenant Admin cannot mint or promote a system role', async () => {
        const minted = await create('roles', { name: 'Rogue System', is_system: true, permissions: {} }, tokens.admin);
        const custom = await ensureRole('Promote Me', A);
        const promoted = await api(recordPath('roles', custom), {
            method: 'PATCH', token: tokens.admin, body: { is_system: true },
        });
        await remove('roles', custom);
        if (ok(minted)) await remove('roles', pbId(minted.data.id));
        assert.equal(ok(minted), false, `minted an is_system role (${minted.status})`);
        assert.equal(ok(promoted), false, `promoted a custom role to is_system (${promoted.status})`);
    });

    await test('a tenant Admin cannot attach roles across tenants', async () => {
        const foreignUser = await ensureUser('b.plain@tenant.test', B);
        const foreignRole = await ensureRole('B Private', B);
        const ownUser = await ensureUser('a.plain@tenant.test', A);
        const links = [
            { user: foreignUser, role: roleId.Admin, account_email: A },
            { user: ownUser, role: foreignRole, account_email: A },
        ];
        for (const link of links) {
            const reply = await create('user_roles', link, tokens.admin);
            if (ok(reply)) await remove('user_roles', pbId(reply.data.id));
            assert.equal(ok(reply), false, `linked ${JSON.stringify(link)} (${reply.status})`);
        }
        const allowed = await create('user_roles', { user: ownUser, role: roleId.Manager, account_email: A }, tokens.admin);
        assert.equal(ok(allowed), true, `could not link a system role to one of its own users (${allowed.status})`);
    });

    await test('store_settings: secret rows are Admin-only and cannot be re-keyed into', async () => {
        const secret = pbId((await create('store_settings', { key: 'gateway_secrets', value: { secret: 'x' }, account_email: A })).data.id);
        const visible = async (token: string) =>
            (await api(`/api/collections/store_settings/records?filter=${encodeURIComponent('key="gateway_secrets"')}`, { token })).data.items?.length ?? -1;
        assert.equal(await visible(tokens.viewer), 0, 'a Viewer can list the gateway_secrets row');
        assert.equal(await visible(tokens.admin), 1, 'the tenant Admin cannot list the gateway_secrets row');
        await remove('store_settings', secret);

        const planted = pbId((await create('store_settings', { key: 'innocent', value: 'v', account_email: A }, tokens.viewer)).data.id);
        const rekeyed = await api(recordPath('store_settings', planted), {
            method: 'PATCH', token: tokens.viewer, body: { key: 'gateway_secrets', value: { secret: 'mine' } },
        });
        await remove('store_settings', planted);
        assert.equal(ok(rekeyed), false, `a Viewer re-keyed its row to gateway_secrets (${rekeyed.status})`);
    });

    await test('consent events require customer write authority in the stamped tenant', async () => {
        const own = pbId((await create('customers', await minimalRecord('customers', A))).data.id);
        const foreign = pbId((await create('customers', await minimalRecord('customers', B))).data.id);
        const event = {
            account_email: A,
            phone: '2025550140',
            channel: 'pos',
            purpose: 'marketing',
            granted: false,
            occurred_at: new Date().toISOString(),
        };
        async function checkWrite(label: string, token: string, body: Record<string, unknown>, allowed: boolean) {
            const reply = await create('consent_events', body, token);
            if (ok(reply)) await remove('consent_events', pbId(reply.data.id));
            assert.equal(ok(reply), allowed, `${label}: ${reply.status} ${JSON.stringify(reply.data).slice(0, 160)}`);
        }
        try {
            for (const persona of ['owner', 'admin', 'manager', 'staff', 'viewer', 'norole', 'custom', 'adminB']) {
                const allowed = ['owner', 'admin', 'manager', 'staff'].includes(persona);
                await checkWrite(`${persona} linked consent`, tokens[persona], { ...event, customer: own }, allowed);
                await checkWrite(`${persona} phone-only consent`, tokens[persona], event, allowed);
            }
            await checkWrite('foreign customer', tokens.staff, { ...event, customer: foreign }, false);
            await checkWrite('missing tenant stamp', tokens.staff, { ...event, account_email: undefined }, false);
            await checkWrite('server capture', superuser, { ...event, customer: own }, true);
        } finally {
            await remove('customers', own);
            await remove('customers', foreign);
        }
    });

    await test('store_settings: financial rows require the tenant owner or Admin', async () => {
        const ordinary = await create('store_settings', {
            key: 'storeXsettingsYordinary', category: 'general', value: 'v', account_email: A,
        }, tokens.staff);
        assert.equal(ordinary.status, 200, 'an unrelated key remains writable');
        const ordinaryPath = recordPath('store_settings', pbId(ordinary.data.id));
        const patch = (path: string, token: string, body: Record<string, unknown>) =>
            api(path, { method: 'PATCH', token, body });
        const del = (path: string, token: string) => api(path, { method: 'DELETE', token });
        try {
            for (const key of [`store_settings_${A}`, 'store_settings_default', 'bank_account_no', 'upi_id',
                'store_gstin', 'isGstRegistered', 'stateCode', 'store_name']) {
                const body = { key, category: 'general', value: 'fixture', account_email: A };
                assert.equal((await create('store_settings', body, tokens.staff)).status, 400, key);
                assert.equal((await patch(ordinaryPath, tokens.staff, { key })).status, 404, key);
                const row = await create('store_settings', body, tokens.owner);
                assert.equal(row.status, 200, key);
                const path = recordPath('store_settings', pbId(row.data.id));
                try {
                    assert.equal((await api(path, { token: tokens.staff })).status, 200, key);
                    assert.equal((await patch(path, tokens.staff, { value: 'changed' })).status, 404, key);
                    assert.equal((await patch(path, tokens.staff, { key: 'ordinary' })).status, 404, key);
                    assert.equal((await del(path, tokens.staff)).status, 404, key);
                    assert.equal((await patch(path, tokens.adminB, { value: 'changed' })).status, 404, key);
                    assert.equal((await patch(path, tokens.admin, { value: 'changed' })).status, 200, key);
                    assert.equal((await del(path, tokens.admin)).status, 204, key);
                } finally {
                    await del(path, superuser);
                }
            }
            assert.equal((await patch(ordinaryPath, tokens.staff, { value: 'ok' })).status, 200);
            assert.equal((await del(ordinaryPath, tokens.staff)).status, 204);
        } finally {
            await del(ordinaryPath, superuser);
        }
    await test('store_settings: inventory settings require tenant write authority', async () => {
        const collection = 'store_settings';
        const keys = ['omnichannel_buffer_configs', 'product_gallery_angles'];
        const ordinary = `ordinary_${runTag}`;
        const ordinaryRow = await create(collection, { key: ordinary, account_email: A }, tokens.viewer);
        assert.equal(ordinaryRow.status, 200, 'unrelated settings retain their existing write rules');
        const ordinaryPath = recordPath(collection, pbId(ordinaryRow.data.id));

        const settingsEditor = await ensureUser('a.settings@tenant.test', A);
        const settingsRole = await create('roles', {
            name: `Settings Editor ${runTag}`, account_email: A, permissions: { settings: ['update'] },
        });
        const inventoryRole = await create('roles', {
            name: `Inventory Editor ${runTag}`, account_email: A, permissions: { inventory: ['update'] },
        });
        // Multiple assigned roles must still grant permissions from one matching link.
        for (const [user, role] of [[settingsEditor, settingsRole], [await ensureUser(PERSONAS.custom.email, A), inventoryRole]] as const) {
            const link = await create('user_roles', { user, role: pbId(role.data.id), account_email: A });
            assert.equal(link.status, 200);
        }
        const settingsToken = String((await api(`/api/collections/users/impersonate/${settingsEditor}`, {
            method: 'POST', token: superuser, body: { duration: 3600 },
        })).data.token ?? '');
        assert.ok(settingsToken);

        for (const key of keys) {
            const body = { key, account_email: A, category: 'inventory', value: {} };
            for (const [label, token] of Object.entries({
                owner: tokens.owner, admin: tokens.admin, inventory: tokens.custom, settings: settingsToken,
            })) {
                const inserted = await create(collection, body, token);
                assert.equal(inserted.status, 200, `${label} create ${key}: ${JSON.stringify(inserted.data)}`);
                const path = recordPath(collection, pbId(inserted.data.id));
                assert.equal((await api(path, { method: 'PATCH', token, body: { value: { updated: true } } })).status, 200,
                    `${label} value-only update of ${key}`);
                assert.equal((await api(path, { method: 'DELETE', token })).status, 204, `${label} delete ${key}`);
            }

            const seeded = await create(collection, body);
            const path = recordPath(collection, pbId(seeded.data.id));
            assert.equal((await api(path, { token: tokens.viewer })).status, 200, `Viewer can read ${key}`);
            for (const persona of ['viewer', 'norole', 'adminB']) {
                const token = tokens[persona];
                assert.equal((await create(collection, body, token)).status, 400, `${persona} create ${key}`);
                assert.equal((await api(path, { method: 'PATCH', token, body: { value: { updated: true } } })).status, 404);
                assert.equal((await api(path, { method: 'PATCH', token, body: { key: ordinary } })).status, 404);
                assert.equal((await api(path, { method: 'DELETE', token })).status, 404);
                assert.equal((await api(ordinaryPath, { method: 'PATCH', token, body: { key } })).status, 404);
            }
            assert.equal((await api(ordinaryPath, { method: 'PATCH', token: settingsToken, body: { key } })).status, 200);
            assert.equal((await api(ordinaryPath, { method: 'PATCH', token: settingsToken, body: { key: ordinary } })).status, 200);
            await remove(collection, pbId(seeded.data.id));
        }
        await remove(collection, pbId(ordinaryRow.data.id));
    await test('store_settings: storefront content is readable but only writable by a superuser', async () => {
        const collection = 'store_settings';
        const key = 'storefront_content';
        const content = { key, value: { hero: {} }, category: 'ordinary', account_email: A };
        const patch = (id: string, token: string, body: Record<string, unknown>) =>
            api(recordPath(collection, id), { method: 'PATCH', token, body });
        const cms = pbId((await create(collection, content)).data.id);
        try {
            for (const persona of ['staff', 'admin']) {
                const token = tokens[persona];
                const ordinary = pbId((await create(collection, { ...content, key: `ordinary_${runTag}_${persona}` }, token)).data.id);
                try {
                    assert.equal((await api(recordPath(collection, cms), { token })).status, 200);
                    assert.equal((await create(collection, content, token)).status, 400);
                    assert.equal((await patch(cms, token, { value: {} })).status, 404);
                    assert.equal((await patch(cms, token, { key: 'ordinary' })).status, 404);
                    assert.equal((await patch(ordinary, token, { key })).status, 404);
                    assert.equal((await api(recordPath(collection, cms), { method: 'DELETE', token })).status, 404);
                    assert.equal(ok(await patch(ordinary, token, { value: {} })), true);
                    assert.equal((await api(recordPath(collection, ordinary), { method: 'DELETE', token })).status, 204);
                } finally {
                    await remove(collection, ordinary);
                }
            }
            assert.equal(ok(await patch(cms, superuser, { value: { hero: { title: 'Published' } } })), true);
        } finally {
            assert.equal((await remove(collection, cms)).status, 204);
        }
    });

    await test('a tenant session can record a consent event', async () => {
        const reply = await create('consent_events', await minimalRecord('consent_events', A), tokens.staff);
        if (ok(reply)) await remove('consent_events', pbId(reply.data.id));
        assert.equal(reply.status, 200, JSON.stringify(reply.data).slice(0, 160));
    });
    });

    await test('schema: autodate sort, broadcast sending status, ₹0 sale, large image_data', async () => {
        for (const collection of ['payment_links', 'inventory_transfers', 'shipments']) {
            const reply = await api(`/api/collections/${collection}/records?sort=-created`, su);
            assert.equal(reply.status, 200, `sort=-created on ${collection} returned ${reply.status}`);
        }
        for (const [label, collection, body] of [
            ['status=sending', 'broadcast_messages', { ...(await minimalRecord('broadcast_messages', A)), status: 'sending' }],
            ['a ₹0 sale', 'sales', { ...(await minimalRecord('sales', A)), subtotal: 0, total: 0 }],
            ['a 50k-char image_data', 'products', { ...(await minimalRecord('products', A)), image_data: 'A'.repeat(50_000) }],
        ] as const) {
            const reply = await create(collection, body);
            if (ok(reply)) await remove(collection, pbId(reply.data.id));
            assert.equal(reply.status, 200, `${label} returned ${reply.status} ${JSON.stringify(reply.data).slice(0, 160)}`);
        }
    });

    if (snapshot) {
        console.log(JSON.stringify(matrix, null, 1));
        console.log('snapshot only — nothing asserted');
        return;
    }
    console.log(`\n${passed} passed, ${failed} failed`);
    if (failed > 0) process.exit(1);
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
