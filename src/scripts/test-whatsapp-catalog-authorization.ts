import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { POST } from '../app/api/whatsapp/catalog-authorization/route';
import { getTenantWhatsAppSessionId } from '../lib/whatsapp';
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
    const authPayload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 600 })).toString('base64url');
    const refreshedToken = (token: string) => `fixture.${authPayload}.${token}`;
    const db = createServer((req, res) => {
        res.setHeader('Content-Type', 'application/json');
        const url = new URL(req.url!, 'http://127.0.0.1');
        const authorization = req.headers.authorization;
        if (url.pathname === '/api/collections/users/auth-refresh'
            && authorization && [viewer, manager, inactive].includes(authorization)) {
            return res.end(JSON.stringify({
                token: refreshedToken(authorization),
                record: { id: authorization, email: 'staff@shop.example', account_email: owner,
                    collectionName: 'users', is_active: authorization !== inactive },
            }));
        }
        if (url.pathname === '/api/collections/user_roles/records'
            && (authorization === refreshedToken(viewer) || authorization === refreshedToken(manager))
            && url.searchParams.get('filter')?.includes(`account_email = "${owner}"`)) {
            const actions = authorization === refreshedToken(manager) ? ['read', 'update'] : ['read'];
            return res.end(JSON.stringify({ totalPages: 1, items: [{
                expand: { role: { name: 'Custom', permissions: { products: actions } } },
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

    process.env.TENANT_MODE = process.env.NEXT_PUBLIC_TENANT_MODE = 'multi';
    const ownSession = getTenantWhatsAppSessionId(owner);
    const anotherTenant = 'owner@shop-example';
    const anotherSession = getTenantWhatsAppSessionId(anotherTenant);
    assert.notEqual(ownSession, anotherSession); // Both identities had the same legacy slug.
    assert.equal((await request(ownSession, 'update', manager)).status, 200);
    assert.equal((await request(anotherSession, 'update', manager)).status, 403);
    assert.equal((await request(anotherSession, 'update', manager, anotherTenant)).status, 403);
});
