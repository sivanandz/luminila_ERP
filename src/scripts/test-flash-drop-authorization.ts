import assert from "node:assert/strict";
import { test } from "node:test";
import { signCustomerToken } from "../lib/customer-token";

test("flash-drop checkout checks the buyer before accessing holds and checks saved delivery details before payment", async (t) => {
    const accountEmail = "store@example.test";
    const phone = "9876543210";
    const dropId = "aaaaaaaaaaaaaaa";
    const productId = "bbbbbbbbbbbbbbb";
    const variantId = "ccccccccccccccc";
    const reservationId = "ddddddddddddddd";
    const address = "123 Test Street";
    const pbUrl = "http://127.0.0.1:8888";

    process.env.TENANT_MODE = process.env.NEXT_PUBLIC_TENANT_MODE = "multi";
    process.env.STOREFRONT_TENANTS = accountEmail;
    process.env.CUSTOMER_SESSION_SECRET = "flash-drop-test-session-secret";
    process.env.PB_URL = pbUrl;
    process.env.RAZORPAY_KEY_ID = "test-key-id";
    process.env.RAZORPAY_KEY_SECRET = "test-key-secret";
    const { POST } = await import("../app/api/storefront/flash-drop/route");

    const session = { id: "buyer", phone, tenant: accountEmail, exp: Date.now() + 60_000 };
    const token = signCustomerToken(session);
    const request = (action: string, auth?: string, overrides = {}) => POST(new Request(
        "http://localhost/api/storefront/flash-drop",
        {
            method: "POST",
            headers: auth ? { Authorization: `Bearer ${auth}` } : {},
            body: JSON.stringify({ action, accountEmail, phone, dropId, variantId, reservationId, address, ...overrides }),
        }
    ));
    const hold = {
        id: reservationId, phone: `+91${phone}`, name: "Verified Buyer", drop: dropId, variant: variantId,
        expires_at: new Date(Date.now() + 60_000).toISOString(), status: "active",
    };
    const salesOrder = {
        id: "eeeeeeeeeeeeeee", customer_phone: phone, shipping_address: address, billing_address: address,
        gateway_order_id: "order_test", total: 100, payment_status: "PENDING",
    };
    const writes: string[] = [];
    const reads: string[] = [];
    const unexpected: string[] = [];
    const list = (items: unknown[]) => Response.json({ items, page: 1, perPage: 200, totalPages: 1, totalItems: items.length });

    t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : input.toString());
        const verb = init?.method || "GET";
        if (url.origin === pbUrl && verb === "GET") {
            reads.push(url.pathname);
            const filter = url.searchParams.get("filter") || "";
            switch (url.pathname) {
                case `/api/collections/flash_drops/records/${dropId}`:
                    return Response.json({
                        id: dropId, account_email: accountEmail, status: "active",
                        items: [{ productId, variantId, dropPrice: 100, allocatedStock: 1 }],
                    });
                case `/api/collections/products/records/${productId}`:
                    return Response.json({ id: productId, account_email: accountEmail });
                case `/api/collections/product_variants/records/${variantId}`:
                    return Response.json({ id: variantId, account_email: accountEmail, product: productId });
                case "/api/collections/flash_drop_reservations/records":
                    if (filter.includes(`phone = "+91${phone}"`) || filter.includes(`id = "${reservationId}"`)) {
                        return list([hold]);
                    }
                    return list([]);
                case "/api/collections/store_settings/records":
                    return list([]);
                case "/api/collections/sales_orders/records":
                    if (filter.includes(`order_number = "ORD-FD-${reservationId}"`)) return list([salesOrder]);
                    break;
            }
        }
        if (verb !== "GET") writes.push(`${verb} ${url.pathname}`);
        unexpected.push(`${verb} ${url.pathname}`);
        return Response.json({}, { status: 500 });
    });

    for (const action of ["reserve", "pay-intent", "order"]) {
        assert.equal((await request(action)).status, 401);
        assert.equal((await request(action, signCustomerToken({ ...session, exp: Date.now() - 1000 }))).status, 401);
        assert.equal((await request(action, signCustomerToken({ ...session, tenant: "other@example.test" }))).status, 403);
        assert.equal((await request(action, signCustomerToken({ ...session, phone: "8765432109" }))).status, 403);
    }
    assert.deepEqual(reads, []);
    assert.deepEqual(unexpected, []);

    const recovered = await request("reserve", token);
    assert.equal(recovered.status, 200);
    assert.equal((await recovered.json()).reservation.id, reservationId);

    const wrongHold = await request("pay-intent", signCustomerToken({ ...session, phone: "8765432109" }), { phone: "8765432109" });
    assert.equal(wrongHold.status, 403);

    const changedAddress = await request("pay-intent", token, { address: "456 Other Street" });
    assert.equal(changedAddress.status, 409);
    assert.equal((await changedAddress.json()).gateway, undefined);
    const retried = await request("pay-intent", token);
    assert.equal(retried.status, 200);
    assert.equal((await retried.json()).gateway.orderId, salesOrder.gateway_order_id);
    assert.deepEqual(writes, []);
    assert.deepEqual(unexpected, []);
});
