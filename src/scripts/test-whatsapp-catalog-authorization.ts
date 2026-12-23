import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { POST } from '../app/api/whatsapp/catalog-authorization/route';
import { POST as authorizeMessage } from '../app/api/whatsapp/message-authorization/route';
import { getTenantWhatsAppSessionId } from '../lib/whatsapp';
import { verifyMessageGrant } from '../../wppconnect-sidecar/message-authorization';
import { issueCatalogGrant, verifyCatalogGrant } from '../../wppconnect-sidecar/catalog-authorization';

test('catalog grants expire and are scoped to the session and capability', () => {
    const key = randomBytes(32).toString('hex');
    const grant = issueCatalogGrant(key, 'store_a', 'update', 1000);
    assert.equal(verifyCatalogGrant(key, 'store_a', 'update', grant, 1001), true);
    assert.equal(verifyCatalogGrant(key, 'store_b', 'update', grant, 1001), false);
    assert.equal(verifyCatalogGrant(key, 'store_a', 'delete', grant, 1001), false);
    assert.equal(verifyCatalogGrant(key, 'store_a', 'update', grant, 1060), false);
    assert.equal(verifyCatalogGrant('', 'store_a', 'update', grant, 1001), false);
});

test('issuer checks the operator role and tenant through PocketBase', async (t) => {
    const owner = 'owner@shop.example';
    const key = randomBytes(32).toString('hex');
    const viewer = 'viewer-token';
    const manager = 'manager-token';
    const inactive = 'inactive-token';
    const catalogOnly = 'catalog-only-token';
    const authPayload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 600 })).toString('base64url');
    const refreshedToken = (token: string) => `fixture.${authPayload}.${token}`;
    const db = createServer((req, res) => {
        res.setHeader('Content-Type', 'application/json');
        const url = new URL(req.url!, 'http://127.0.0.1');
        const authorization = req.headers.authorization;
        if (url.pathname === '/api/collections/users/auth-refresh'
            && authorization && [viewer, manager, inactive, catalogOnly].includes(authorization)) {
            return res.end(JSON.stringify({
                token: refreshedToken(authorization),
                record: { id: authorization, email: 'staff@shop.example', account_email: owner,
                    collectionName: 'users', is_active: authorization !== inactive },
            }));
        }
        if (url.pathname === '/api/collections/user_roles/records'
            && [viewer, manager, catalogOnly].some((token) => authorization === refreshedToken(token))
            && url.searchParams.get('filter')?.includes(`account_email = "${owner}"`)) {
            const actions = authorization === refreshedToken(viewer) ? ['read'] : ['read', 'update'];
            const sales = authorization === refreshedToken(manager) ? ['read', 'update'] : ['read'];
            return res.end(JSON.stringify({ totalPages: 1, items: [{
                expand: { role: { name: 'Custom', permissions: { products: actions, sales } } },
            }] }));
        }
        res.writeHead(403).end('{}');
    });
    await new Promise<void>((resolve, reject) => {
        db.once('error', reject).listen(0, '127.0.0.1', resolve);
    });
    t.after(() => db.close());
    const addr = db.address();
    assert(addr && typeof addr !== 'string');
    // The resolver probes the two usual local PB ports first. Isolate the test
    // fixture via an injected health response for those probes (see below).
    const http = await import('node:http');
    const realGet = http.default.get;
    t.mock.method(http.default, 'get', (url: string, options: object, cb: Parameters<typeof realGet>[2]) =>
        realGet(new URL(url).pathname === '/api/health' ? `http://127.0.0.1:${addr.port}/api/health` : url, options, cb));
    process.env.PB_URL = `http://127.0.0.1:${addr.port}`;
    process.env.WPP_CATALOG_GRANT_KEY = key;
    process.env.TENANT_MODE = process.env.NEXT_PUBLIC_TENANT_MODE = 'single';

    const request = (session: string, action: string, token?: string, accountEmail = owner) =>
        POST(new Request('http://localhost/api/whatsapp/catalog-authorization', {
            method: 'POST',
            headers: token ? { Authorization: `Bearer ${token}` } : {},
            body: JSON.stringify({ session, accountEmail, action }),
        }));

    assert.equal((await request('luminila', 'update')).status, 401);
    assert.equal((await request('luminila', 'update', viewer)).status, 403);
    assert.equal((await request('luminila', 'update', inactive)).status, 403);
    assert.equal((await request('luminila', 'delete', manager)).status, 403);
    const allowed = await request('luminila', 'update', manager);
    assert.equal(allowed.status, 200);
    assert.equal(allowed.headers.get('cache-control'), 'no-store');
    assert.equal(verifyCatalogGrant(key, 'luminila', 'update', (await allowed.json()).grant), true);

    const messageRequest = (session: string, action: string, token?: string, accountEmail = owner) =>
        authorizeMessage(new Request('http://localhost/api/whatsapp/message-authorization', {
            method: 'POST',
            headers: token ? { Authorization: `Bearer ${token}` } : {},
            body: JSON.stringify({ session, accountEmail, action }),
        }));

    for (const action of ['send-message', 'send-file']) {
        assert.equal((await messageRequest('luminila', action)).status, 401);
        assert.equal((await messageRequest('luminila', action, viewer)).status, 403);
        assert.equal((await messageRequest('luminila', action, inactive)).status, 403);
        assert.equal((await messageRequest('luminila', action, catalogOnly)).status, 403);
        const response = await messageRequest('luminila', action, manager);
        assert.equal(response.status, 200);
        assert.equal(response.headers.get('cache-control'), 'no-store');
        const { grant } = await response.json();
        assert.equal(await verifyMessageGrant(key, 'luminila', action, grant), true);
        assert.equal(await verifyMessageGrant(key, 'other-session', action, grant), false);
        assert.equal(await verifyMessageGrant(key, 'luminila', 'forward-message', grant), false);
        assert.equal(await verifyMessageGrant(key, 'luminila', action, grant, Math.floor(Date.now() / 1000) + 61), false);
    }
    assert.equal((await messageRequest('luminila', 'start', manager)).status, 400);

    process.env.TENANT_MODE = process.env.NEXT_PUBLIC_TENANT_MODE = 'multi';
    const ownSession = getTenantWhatsAppSessionId(owner);
    const anotherTenant = 'owner@shop-example';
    const anotherSession = getTenantWhatsAppSessionId(anotherTenant);
    assert.notEqual(ownSession, anotherSession); // Both identities had the same legacy slug.
    assert.equal((await request(ownSession, 'update', manager)).status, 200);
    assert.equal((await request(anotherSession, 'update', manager)).status, 403);
    assert.equal((await request(anotherSession, 'update', manager, anotherTenant)).status, 403);
    assert.equal((await messageRequest(ownSession, 'send-file', manager)).status, 200);
    assert.equal((await messageRequest(anotherSession, 'send-file', manager)).status, 403);
    assert.equal((await messageRequest(anotherSession, 'send-file', manager, anotherTenant)).status, 403);
});
