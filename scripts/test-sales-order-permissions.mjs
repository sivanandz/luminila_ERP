/**
 * Run from the repository root: node scripts/test-sales-order-permissions.mjs /path/to/pocketbase
 * Uses PocketBase 0.25.0 and a disposable database with synthetic records.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { once } from "node:events";
import PocketBase from "pocketbase";

const binary = process.argv[2];
assert(binary, "Pass the PocketBase 0.25.0 executable path");
const dir = await mkdtemp(join(tmpdir(), "order-permissions-"));
const password = randomUUID();
const flags = [`--dir=${dir}`, `--migrationsDir=${resolve("pocketbase/pb_migrations")}`];
const tenant = "store@example.test";
const otherTenant = "other@example.test";
const rootEmail = "test-admin@example.test";
let server;
let serverLog = "";

async function client(base, collection, email) {
    const pb = new PocketBase(base);
    await pb.collection(collection).authWithPassword(email, password);
    return pb;
}

const forbidden = (call, status) => assert.rejects(call, { status });

try {
    execFileSync(binary, ["migrate", "up", "--dev=false", ...flags]);
    execFileSync(binary, ["superuser", "create", rootEmail, password, "--dev=false", ...flags]);
    const socket = createServer().listen(0, "127.0.0.1");
    await once(socket, "listening");
    const { port } = socket.address();
    await new Promise((done, fail) => socket.close((error) => error ? fail(error) : done()));

    server = spawn(binary, ["serve", `--http=127.0.0.1:${port}`, ...flags], { stdio: ["ignore", "pipe", "pipe"] });
    for (const stream of [server.stdout, server.stderr]) {
        stream.on("data", (chunk) => { serverLog = (serverLog + chunk).slice(-2400); });
    }
    const url = `http://127.0.0.1:${port}`;
    let ready = false;
    for (let i = 0; i < 80 && !ready; i++) {
        ready = await fetch(`${url}/api/health`).then((r) => r.ok).catch(() => false);
        if (!ready) await delay(50);
    }
    assert(ready, "PocketBase did not become ready");
    const admin = await client(url, "_superusers", rootEmail);
    const roles = admin.collection("roles");
    async function user(name, permissions, roleTenant = tenant) {
        const email = `${name}@example.test`;
        const record = await admin.collection("users").create({
            email, password, passwordConfirm: password, verified: true, is_active: true, account_email: tenant,
        });
        const role = await roles.create({ name, permissions: { sales: permissions }, account_email: roleTenant });
        await admin.collection("user_roles").create({ user: record.id, role: role.id, account_email: tenant });
        return client(url, "users", email);
    }
    const viewer = await user("viewer", ["read"]);
    const creator = await user("creator", ["read", "create"]);
    const editor = await user("editor", ["read", "update"]);
    const foreignGrant = await user("foreign-grant", ["create", "update"], otherTenant);

    const orders = (who) => who.collection("sales_orders");
    const items = (who) => who.collection("sales_order_items");
    const makeOrder = {
        account_email: tenant, order_type: "sales_order", customer_name: "Test buyer",
        order_date: "2026-01-01", status: "confirmed", total: 100,
    };
    const makeItem = { account_email: tenant, quantity: 1, unit_price: 100, total: 100 };
    const order = await orders(creator).create({ ...makeOrder, payment_status: "PENDING", payment_method: "upi" });
    const foreignOrder = await orders(admin).create({ ...makeOrder, account_email: otherTenant });
    const product = await admin.collection("products").create({ name: "Test product", sku: "TEST", account_email: tenant });
    const variant = await admin.collection("product_variants").create({ product: product.id, variant_name: "Standard", account_email: tenant });
    const validLine = { ...makeItem, order: order.id, product: product.id, variant: variant.id };
    const line = await items(creator).create(validLine);

    assert.equal((await orders(viewer).getOne(order.id)).id, order.id);
    assert.equal((await items(viewer).getOne(line.id)).id, line.id);
    await forbidden(viewer.collection("sales_order_role_grants").getList(), 403);
    await forbidden(orders(viewer).create(makeOrder), 400);
    await forbidden(items(viewer).create(validLine), 400);
    await forbidden(orders(viewer).update(order.id, { expected_delivery_date: "2026-03-01" }), 404);
    await forbidden(items(viewer).update(line.id, { quantity: 2 }), 404);
    await forbidden(items(viewer).delete(line.id), 404);
    await forbidden(orders(creator).update(order.id, { notes: "create alone cannot edit" }), 404);
    await forbidden(orders(editor).create(makeOrder), 400);
    await forbidden(orders(foreignGrant).create(makeOrder), 400);
    await forbidden(orders(editor).update(foreignOrder.id, { notes: "tenant isolation" }), 404);
    await forbidden(items(creator).create({ ...validLine, order: foreignOrder.id }), 400);
    assert.match((await orders(editor).update(order.id, { expected_delivery_date: "2026-03-01" })).expected_delivery_date, /^2026-03-01/);
    assert.equal((await items(editor).update(line.id, { quantity: 2 })).quantity, 2);

    await forbidden(orders(creator).create({ ...makeOrder, payment_status: "PAID" }), 400);
    await forbidden(orders(editor).update(order.id, { payment_status: "PAID" }), 404);
    await forbidden(orders(editor).update(order.id, { payment_method: "cod" }), 404);
    await forbidden(orders(editor).update(order.id, { gateway_payment_id: "unverified" }), 404);
    await orders(admin).update(order.id, { payment_status: "PAID", gateway_payment_id: "verified" });
    await orders(editor).update(order.id, { expected_delivery_date: "2026-03-02" });
    await forbidden(orders(editor).update(order.id, { status: "cancelled" }), 404);
    assert.equal((await orders(editor).update(order.id, {
        payment_status: "REFUNDED", status: "cancelled", refund_reference: "MANUAL-REF-1",
    })).payment_status, "REFUNDED");

    const cod = await orders(admin).create({ ...makeOrder, payment_status: "UNPAID", payment_method: "cod" });
    const settlement = {
        payment_status: "PAID", status: "delivered", cod_reference: "COD-REF-1", cod_settled_at: "2026-01-02",
    };
    await forbidden(orders(editor).update(cod.id, settlement), 404);
    await editor.collection("payment_links").create({
        account_email: tenant, order: cod.id, provider: "cod", status: "pending", amount: 100, link_id: "COD-CLAIM",
    });
    assert.equal((await orders(editor).update(cod.id, settlement)).payment_status, "PAID");
    await forbidden(orders(editor).update(cod.id, { cod_reference: "modified" }), 404);
    console.log("Sales order permission and payment transition checks passed.");
} catch (error) {
    if (serverLog) console.error(serverLog);
    throw error;
} finally {
    if (server && server.exitCode === null && server.signalCode === null) {
        server.kill();
        await once(server, "exit");
    }
    await rm(dir, { recursive: true, force: true });
}
