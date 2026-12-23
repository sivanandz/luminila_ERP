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
const flags = [`--dir=${dir}`, `--migrationsDir=${resolve("pocketbase/pb_migrations")}`, `--hooksDir=${resolve("pocketbase/pb_hooks")}`];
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
    async function user(name, permissions, roleTenant = tenant, isSystem = false) {
        const email = `${name}@example.test`;
        const record = await admin.collection("users").create({
            email, password, passwordConfirm: password, verified: true, is_active: true, account_email: tenant,
        });
        const role = await roles.create({ name, permissions: { sales: permissions }, account_email: roleTenant, is_system: isSystem });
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
    const deduct = (who, id, action) => who.send(`/api/luminila/orders/${id}/deduct-stock`, {
        method: "POST", body: { action }, requestKey: null,
    });
    const variants = admin.collection("product_variants");
    const deductions = admin.collection("order_stock_deductions");
    const movements = admin.collection("stock_movements");
    const forOrder = (field, id) => admin.filter(`${field} = {:id}`, { id });
    const draft = await orders(admin).create({ ...makeOrder, status: "draft" });
    await items(admin).create({ ...validLine, order: draft.id });
    await variants.update(variant.id, { stock_level: 3 });
    const secondVariant = await variants.create({
        product: product.id, variant_name: "Other", account_email: tenant, stock_level: 0,
    });
    await items(admin).create({ ...validLine, order: draft.id, variant: secondVariant.id });
    const stocklessEditor = await user("order-editor-without-stock", ["update"], tenant, true);
    assert.equal((await orders(stocklessEditor).getOne(draft.id)).id, draft.id);
    await orders(stocklessEditor).update(draft.id, { notes: "Order editor can edit notes" });
    await stocklessEditor.collection("activity_logs").create({
        account_email: tenant, entity_type: "sales_order", entity_id: draft.id, action: "view",
    });
    await forbidden(stocklessEditor.collection("order_stock_deductions").create({ order: draft.id }), 403);
    await forbidden(editor.collection("order_stock_deductions").create({ order: draft.id }), 403);
    await forbidden(deduct(viewer, draft.id, "confirm"), 403);
    await forbidden(deduct(stocklessEditor, draft.id, "confirm"), 403);
    await forbidden(deduct(editor, foreignOrder.id, "confirm"), 404);

    // A shortage on either line must leave all stock, the ledger, the marker
    // and the order unchanged. Retrying after restock must work.
    await forbidden(deduct(editor, draft.id, "confirm"), 400);
    assert.equal((await orders(admin).getOne(draft.id)).status, "draft");
    assert.equal((await variants.getOne(variant.id)).stock_level, 3);
    assert.equal((await deductions.getFullList({ filter: forOrder("order", draft.id) })).length, 0);
    assert.equal((await movements.getFullList({ filter: forOrder("reference_id", draft.id) })).length, 0);
    await variants.update(secondVariant.id, { stock_level: 3 });

    await Promise.all([deduct(editor, draft.id, "confirm"), deduct(editor, draft.id, "confirm")]);
    assert.equal((await orders(admin).getOne(draft.id)).status, "confirmed");
    assert.equal((await variants.getOne(variant.id)).stock_level, 2);
    assert.equal((await variants.getOne(secondVariant.id)).stock_level, 2);
    assert.equal((await deductions.getFullList({ filter: forOrder("order", draft.id) })).length, 1);
    await forbidden(editor.collection("order_stock_deductions").getList(), 403);
    const posted = await movements.getFullList({ filter: forOrder("reference_id", draft.id) });
    assert.deepEqual(posted.map((movement) => movement.quantity), [-1, -1]);
    assert(posted.every((movement) => movement.account_email === tenant && movement.source === "pos"));

    const invoiceDraft = await orders(admin).create({ ...makeOrder, status: "draft" });
    await items(admin).create({ ...validLine, order: invoiceDraft.id });
    await deduct(editor, invoiceDraft.id, "invoice");
    await deduct(editor, invoiceDraft.id, "invoice");
    assert.equal((await orders(admin).getOne(invoiceDraft.id)).status, "draft");
    await deduct(editor, invoiceDraft.id, "confirm");
    assert.equal((await variants.getOne(variant.id)).stock_level, 1);
    assert.equal((await movements.getFullList({ filter: forOrder("reference_id", invoiceDraft.id) })).length, 1);

    const bundle = await admin.collection("products").create({
        name: "Test bundle", sku: "BUNDLE", account_email: tenant, is_bundle: true,
        bundle_items: [{ product_id: product.id, variant_id: variant.id, quantity: 1 }],
    });
    const estimate = await orders(admin).create({ ...makeOrder, status: "draft", order_type: "estimate" });
    const bundleVariant = await variants.create({ product: bundle.id, variant_name: "Bundle", account_email: tenant });
    await items(admin).create({ ...makeItem, order: estimate.id, product: bundle.id, variant: bundleVariant.id });
    await deduct(editor, estimate.id, "estimate");
    assert.equal((await orders(admin).getOne(estimate.id)).order_type, "sales_order");
    assert.equal((await variants.getOne(variant.id)).stock_level, 0);

    const proforma = await orders(admin).create({ ...makeOrder, status: "sent", order_type: "proforma" });
    await items(admin).create({ ...validLine, order: proforma.id, variant: secondVariant.id });
    await deduct(editor, proforma.id, "proforma");
    assert.equal((await orders(admin).getOne(proforma.id)).status, "confirmed");
    assert.equal((await variants.getOne(secondVariant.id)).stock_level, 1);
    const historicDraft = await orders(admin).create({ ...makeOrder, status: "draft" });
    await items(admin).create({ ...validLine, order: historicDraft.id, variant: secondVariant.id });
    await movements.create({
        account_email: tenant, variant: secondVariant.id, reference_id: historicDraft.id,
        movement_type: "sale", source: "pos", quantity: -1,
    });
    await forbidden(deduct(editor, historicDraft.id, "confirm"), 400);
    assert.equal((await orders(admin).getOne(historicDraft.id)).status, "draft");
    assert.equal((await variants.getOne(secondVariant.id)).stock_level, 1);
    console.log("Sales order permissions, payment transitions, and transactional stock deductions passed.");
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
