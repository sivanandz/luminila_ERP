import { NextResponse } from "next/server";
import { randomBytes } from "crypto";
import { createTenantClient, sanitizeFilter } from "@/lib/pocketbase";
import { resolveOrderTenant } from "@/lib/storefront";
import { verifyCustomerToken } from "@/lib/customer-token";
import { extractBearer } from "@/lib/api-auth";
import {
    upsertChannelCustomer,
    applyPurchaseAggregates,
    computeChannelTax,
    findExistingChannelOrder,
    resolveVariantForProduct,
    loadChannelStoreTaxContext,
    computeCartHash,
    cartHashMarker,
    readCartHash,
    AGGREGATES_MARKER,
    type ChannelTaxLine,
} from "@/lib/channel-orders";
import {
    InsufficientStockError,
    restoreChannelStockForReference,
    VariantMismatchError,
    VariantRequiredError,
    toStockDb,
} from "@/lib/channel-stock";
import { checkStorefrontStock } from "@/lib/storefront-stock";
import { calculatePointsToEarn, earnPoints } from "@/lib/loyalty";
import { getStateCode, validateGSTIN } from "@/lib/gst";
import { getChannelPriceFromList } from "@/lib/pricing-rules";
import { loadTenantChannelDefinitions } from "@/lib/server-pricing";
import { resolveCampaign } from "@/lib/campaigns";
import { recordConsentEvents } from "@/lib/consent-ledger";
import { getRazorpayConfig } from "@/lib/razorpay";
import { FixedWindowRateLimiter } from "@/lib/rate-limit";
import {
    gatewayConfigured,
    createGatewayOrder,
    verifyGatewaySignature,
    fetchGatewayPayment,
} from "@/lib/razorpay-orders";
import { settleCapturedOrder } from "@/lib/razorpay-webhook-handler";

// Rate limiter: max 5 new orders per 10 minutes per clean phone number.
// Retried/idempotent submissions are checked AFTER the idempotency lookup, so a
// flaky network cannot 429 a request whose order already exists. The map is
// pruned so a long-running server cannot grow it without bound.
const orderRateLimiter = new FixedWindowRateLimiter({
    max: 5,
    windowMs: 10 * 60 * 1000,
});
function checkRateLimit(phone: string): boolean {
    return orderRateLimiter.check(phone).allowed;
}

const CORS_HEADERS = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

export async function OPTIONS() {
    return NextResponse.json({}, { headers: CORS_HEADERS });
}

export interface StorefrontOrderPayload {
    customerName: string;
    customerPhone: string;
    customerEmail?: string;
    shippingAddress: string;
    city: string;
    state?: string;
    pincode: string;
    items: {
        productId: string;
        /** Explicit variant; required when the product has more than one. */
        variantId?: string;
        sku: string;
        name: string;
        price: number;
        quantity: number;
    }[];
    total: number;
    discountAmount?: number;
    couponCode?: string;
    paymentMethod: "razorpay_online" | "whatsapp_concierge" | "cod";
    razorpayPaymentId?: string;
    assignedCourier?: string;
    /** Shipping charge in rupees as quoted at checkout; clamped server-side. */
    shippingCharges?: number;
    /** Marketing attribution (UTM campaign) from the storefront session. */
    campaign?: string;
    /** GDPR/DPDP consent captured at checkout. */
    marketingConsent?: boolean;
    /** B2B billing identity (A3/A4). */
    companyName?: string;
    gstin?: string;
    billingSameAsShipping?: boolean;
    billingAddress?: string;
    billingCity?: string;
    billingState?: string;
    billingPincode?: string;
    /** Stable key generated once per checkout session so retries don't double-order. */
    idempotencyKey?: string;
    accountEmail?: string;
    /**
     * CO-05 two-phase online payment: create the ERP order and a Razorpay order
     * carrying its id, then charge against that order. Without this flag the
     * legacy charge-first flow is kept for compatibility.
     */
    prepareGateway?: boolean;
    /** Storefront confirmation after Razorpay's checkout handler fires. */
    confirmPayment?: {
        orderId: string;
        paymentId: string;
        razorpayOrderId?: string;
        signature?: string;
    };
}

function generateTxnId(): string {
    const today = new Date();
    const dateStr = today.toISOString().slice(2, 10).replace(/-/g, "");
    // CSPRNG: order references appear on payment records, so they should not
    // be enumerable even though uniqueness alone would not demand it.
    const rand = randomBytes(3).toString("hex").toUpperCase();
    return `ORD-${dateStr}-${rand}`;
}

interface StorefrontProductRecord {
    id: string;
    name?: string;
    sku?: string;
    is_active?: boolean;
    account_email?: string;
    base_price?: number;
    cost_price?: number;
    channel_prices?: Record<string, number>;
    gst_rate?: number;
    tax_rate?: number;
    hsn_code?: string;
    category?: string;
}

/**
 * Confirm a Razorpay checkout payment for an order created by the prepare phase
 * (CO-05). Verifies the checkout signature (or the gateway payment server-side
 * when no signature is supplied), then settles through the same service the
 * webhook uses, so the payment can be settled exactly once from either path.
 */
async function confirmStorefrontPayment(
    req: Request,
    body: StorefrontOrderPayload
): Promise<NextResponse> {
    const confirm = body.confirmPayment!;
    const customerSession = verifyCustomerToken(extractBearer(req));
    if (!customerSession) {
        return NextResponse.json(
            { success: false, error: "Please verify your WhatsApp number before confirming the payment." },
            { status: 401, headers: CORS_HEADERS }
        );
    }
    if (!confirm.orderId || !confirm.paymentId) {
        return NextResponse.json(
            { success: false, error: "Missing payment confirmation details." },
            { status: 400, headers: CORS_HEADERS }
        );
    }

    const orderTenant = resolveOrderTenant(customerSession.tenant, body.accountEmail);
    if (!orderTenant.ok) {
        return NextResponse.json(
            { success: false, error: orderTenant.error || "This session cannot confirm that order." },
            { status: 403, headers: CORS_HEADERS }
        );
    }
    const tenant = orderTenant.tenant;

    const client = await createTenantClient(tenant);
    const order = await client.collection("sales_orders").getOne(confirm.orderId).catch(() => null);
    if (!order) {
        return NextResponse.json(
            { success: false, error: "Order not found for this store." },
            { status: 404, headers: CORS_HEADERS }
        );
    }
    if (!order.account_email || order.account_email !== tenant) {
        return NextResponse.json(
            { success: false, error: "Order does not belong to this store." },
            { status: 403, headers: CORS_HEADERS }
        );
    }
    const sessionPhone = String(customerSession.phone || "").replace(/\D/g, "").slice(-10);
    const orderPhone = String(order.customer_phone || "").replace(/\D/g, "").slice(-10);
    if (sessionPhone && orderPhone && sessionPhone !== orderPhone) {
        return NextResponse.json(
            { success: false, error: "Order phone number does not match the verified number." },
            { status: 403, headers: CORS_HEADERS }
        );
    }

    if (String(order.payment_status || "").toUpperCase() === "PAID" && order.status !== "draft" && order.status !== "cancelled") {
        return NextResponse.json(
            { success: true, orderId: order.id, txnId: order.order_number, settled: true, duplicate: true },
            { status: 200, headers: CORS_HEADERS }
        );
    }

    // The gateway order id must come from the order itself. Falling back to the
    // client-supplied `razorpayOrderId` let a ₹1 payment signature tuple settle
    // a high-value order that had no gateway order at all (SF-01).
    const gatewayOrderId = String(order.gateway_order_id || "");
    if (!gatewayOrderId) {
        return NextResponse.json(
            { success: false, error: "This order has no gateway payment to confirm." },
            { status: 409, headers: CORS_HEADERS }
        );
    }
    if (confirm.razorpayOrderId && confirm.razorpayOrderId !== gatewayOrderId) {
        return NextResponse.json(
            { success: false, error: "The payment belongs to a different gateway order." },
            { status: 409, headers: CORS_HEADERS }
        );
    }

    // One gateway payment may settle one order. A replayed tuple is refused even
    // if the signature is valid (SF-01).
    const replayed = await client
        .collection("sales_orders")
        .getList(1, 1, {
            filter: `gateway_payment_id="${sanitizeFilter(confirm.paymentId)}" && id!="${sanitizeFilter(order.id)}"`,
        })
        .catch(() => null);
    if (replayed && replayed.items.length > 0) {
        return NextResponse.json(
            { success: false, error: "This payment has already been used to settle another order." },
            { status: 409, headers: CORS_HEADERS }
        );
    }

    const signatureOk = Boolean(
        confirm.razorpayOrderId
        && confirm.signature
        && verifyGatewaySignature({
            orderId: confirm.razorpayOrderId,
            paymentId: confirm.paymentId,
            signature: confirm.signature,
        })
    );

    // The signature only proves the tuple; it says nothing about capture state
    // or amount. Always verify with the gateway and require "captured" — an
    // authorized-but-uncaptured payment is not money (SF-08).
    const payment = await fetchGatewayPayment(confirm.paymentId);
    if (payment.error) {
        return NextResponse.json(
            {
                success: false,
                error: `Payment could not be verified with the gateway (${payment.error}). Contact support with the payment id ${confirm.paymentId}.`,
            },
            { status: 502, headers: CORS_HEADERS }
        );
    }

    const statusOk = payment.status === "captured";
    const orderOk = payment.orderId === gatewayOrderId;
    const amountOk =
        Math.abs(Number(payment.amountPaise || 0) - Math.round(Number(order.total || 0) * 100)) <= 1;
    if (!(statusOk && orderOk && amountOk && (signatureOk || !confirm.signature))) {
        return NextResponse.json(
            { success: false, error: "The payment does not match this order; it was not settled." },
            { status: 409, headers: CORS_HEADERS }
        );
    }

    const settled = await settleCapturedOrder(order.id, {
        paymentId: confirm.paymentId,
        tenantEmail: tenant,
        client,
    });
    if (!settled.success) {
        return NextResponse.json(
            { success: false, error: settled.error || "The payment was verified but the order could not be settled." },
            { status: 409, headers: CORS_HEADERS }
        );
    }

    return NextResponse.json(
        { success: true, orderId: order.id, txnId: order.order_number, settled: true },
        { status: 200, headers: CORS_HEADERS }
    );
}

export async function POST(req: Request) {
    try {
        const body: StorefrontOrderPayload = await req.json();

        // CO-05 confirm phase: verify and settle an already-created order.
        if (body.confirmPayment) {
            return await confirmStorefrontPayment(req, body);
        }

        // 1. Validation
        if (!body.customerName || !body.customerPhone || !body.items || body.items.length === 0) {
            return NextResponse.json(
                { success: false, error: "Missing required order details (customer info or items)." },
                { status: 400, headers: CORS_HEADERS }
            );
        }

        const cleanPhoneDigits = (body.customerPhone || "").replace(/\D/g, "");

        // The storefront session is the only credential accepted here. The body
        // may echo an account, but it cannot choose one: the tenant and the
        // verified phone come from the signed token.
        const customerSession = verifyCustomerToken(extractBearer(req));
        if (!customerSession) {
            return NextResponse.json(
                { success: false, error: "Please verify your WhatsApp number before placing an order." },
                { status: 401, headers: CORS_HEADERS }
            );
        }

        const orderTenant = resolveOrderTenant(customerSession.tenant, body.accountEmail);
        if (!orderTenant.ok) {
            return NextResponse.json(
                { success: false, error: orderTenant.error || "This session cannot place an order for that store." },
                { status: 403, headers: CORS_HEADERS }
            );
        }
        const tenant = orderTenant.tenant;

        if (
            customerSession.phone &&
            cleanPhoneDigits.slice(-10) !== customerSession.phone.slice(-10)
        ) {
            return NextResponse.json(
                { success: false, error: "The order phone number does not match the verified number." },
                { status: 403, headers: CORS_HEADERS }
            );
        }

        // CO-05: a prepare request must be able to create a gateway order. Fail
        // before writing anything when the gateway is not configured.
        if (body.paymentMethod === "razorpay_online" && body.prepareGateway && !gatewayConfigured()) {
            return NextResponse.json(
                {
                    success: false,
                    error: "Online payment is not configured on this store. Please choose Cash on Delivery or WhatsApp Concierge.",
                },
                { status: 503, headers: CORS_HEADERS }
            );
        }

        // Idempotency (gap F6): the checkout sends one stable key per session;
        // a retried submit lands on the original order instead of duplicating.
        const txnId =
            (body.idempotencyKey || "").replace(/[^A-Za-z0-9-]/g, "").slice(0, 40) || generateTxnId();
        let persistedOrderId: string = txnId;
        let pbSyncSuccess = false;
        let duplicate = false;
        // SW-20: surface consent-ledger write failures instead of discarding them.
        let consentWriteFailed = false;

        // Tenant is fixed by the session, not by the request body (§12.4.1 A25).
        const boundAdminEmail = tenant;
        // No shared-client auth mutation in this request path (CO-08): every
        // read and write below goes through the per-tenant client. The domain is
        // only a label used in notes, read from this tenant's own settings.
        let boundDomain: string = tenant;

        // 2. Attempt Database Sync via PocketBase
        try {
            const client = await createTenantClient(boundAdminEmail);

            try {
                const cmsRecord = await client
                    .collection("store_settings")
                    .getFirstListItem(
                        `key="storefront_content" && account_email = "${sanitizeFilter(boundAdminEmail)}"`
                    );
                const cms =
                    typeof cmsRecord.value === "string"
                        ? JSON.parse(cmsRecord.value)
                        : cmsRecord.value;
                boundDomain = cms?.adminBinding?.customDomain || boundAdminEmail;
            } catch {
                // The domain label is cosmetic; tenancy is already fixed.
            }

            // Cost-based channel rules are the source of the website price.
            const channelDefinitions = await loadTenantChannelDefinitions(
                client,
                boundAdminEmail
            );

            // CO-14: place of supply comes from the shipping state mapped to a
            // GST state code. It is written on the order and drives CGST/SGST vs
            // IGST; without it a registered store cannot invoice correctly.
            const shippingStateCode = getStateCode(String(body.state || "").trim());

            // B2B capture (A3/A4): a business buyer may bill to a different
            // address and GSTIN. For a registered buyer the billing state is the
            // place of supply, so IGST vs CGST/SGST follows the GSTIN's state.
            const gstinRaw = String(body.gstin || "").trim().toUpperCase();
            let buyerGstin = "";
            if (gstinRaw) {
                const gstCheck = validateGSTIN(gstinRaw);
                if (!gstCheck.valid) {
                    return NextResponse.json(
                        { success: false, error: `GSTIN is not valid: ${gstCheck.message}` },
                        { status: 400, headers: CORS_HEADERS }
                    );
                }
                buyerGstin = gstinRaw;
            }
            const buyerCompany = String(body.companyName || "").trim().slice(0, 120);
            const billingSameAsShipping = body.billingSameAsShipping !== false;
            const billingAddressLineRaw = billingSameAsShipping
                ? [body.shippingAddress, body.city, body.state, body.pincode].filter(Boolean).join(", ")
                : [body.billingAddress, body.billingCity, body.billingState, body.billingPincode]
                      .filter(Boolean)
                      .join(", ");
            const billingStateCode = billingSameAsShipping
                ? shippingStateCode
                : getStateCode(String(body.billingState || "").trim());
            if (
                !billingSameAsShipping &&
                (!body.billingAddress || !billingStateCode || !body.billingPincode)
            ) {
                return NextResponse.json(
                    {
                        success: false,
                        error: "Billing address, state and pincode are required when billing differs from shipping.",
                    },
                    { status: 400, headers: CORS_HEADERS }
                );
            }
            const buyerStateCode = buyerGstin && billingStateCode ? billingStateCode : shippingStateCode;
            const placeOfSupply = buyerStateCode;

            let existing;
            try {
                existing = await findExistingChannelOrder(client, txnId, boundAdminEmail, cleanPhoneDigits);
            } catch (replayErr) {
                const code = replayErr instanceof Error ? replayErr.message : '';
                if (code === 'ORDER_CANCELLED' || code === 'ORDER_HAS_NO_LINES') {
                    return NextResponse.json(
                        {
                            success: false,
                            code,
                            error: code === 'ORDER_CANCELLED'
                                ? 'This checkout was cancelled. Start a new checkout.'
                                : 'This checkout has no line items. Start a new checkout.',
                        },
                        { status: 409, headers: CORS_HEADERS }
                    );
                }
                throw replayErr;
            }
            if (existing) {
                // SF-9: an idempotency key reused with a different payment method
                // must not look like a successful payment of the earlier order.
                const storedMethod = String((existing as { payment_method?: string }).payment_method || "");
                const requestedMethod = String(body.paymentMethod || "");
                if (storedMethod && requestedMethod && storedMethod !== requestedMethod) {
                    return NextResponse.json(
                        {
                            success: false,
                            code: "PAYMENT_METHOD_CHANGED",
                            error: "This checkout was already submitted with a different payment method. Start a new checkout.",
                        },
                        { status: 409, headers: CORS_HEADERS }
                    );
                }
                if (existing.status === "draft" && body.paymentMethod !== "razorpay_online") {
                    return NextResponse.json(
                        { success: false, error: "This checkout is still being processed. Please try again." },
                        { status: 409, headers: CORS_HEADERS }
                    );
                }
                // The idempotency key proves "same checkout session"; the cart
                // hash proves the payload is unchanged. A retry with edited
                // lines must not silently return the old order (ORD-17).
                const expectedCartHash = computeCartHash(
                    (body.items || []).map((item) => ({
                        productId: String(item.productId || ''),
                        quantity: Number(item.quantity) || 1,
                    })),
                    Number(body.total ?? (body as { subtotal?: number }).subtotal ?? 0)
                );
                const storedCartHash = readCartHash(existing.internal_notes);
                if (storedCartHash && storedCartHash !== expectedCartHash) {
                    return NextResponse.json(
                        {
                            success: false,
                            error: "This order was already submitted with a different cart. Start a new checkout.",
                            code: "CART_CHANGED",
                        },
                        { status: 409, headers: CORS_HEADERS }
                    );
                }
                // C2 (SW-06 residual): the coupon counter/usage writes run after
                // the order commits on the fresh path; a transient failure there
                // returned 503 and this replay used to answer `duplicate:true`
                // without ever completing them — a usage-capped coupon could be
                // redeemed past its cap. The usage row is the idempotency key:
                // create it if missing, bumping the counter exactly once with it
                // (the fresh path writes counter-then-usage, so a counter-only
                // success can drift used_count by +1; bounded and auditable).
                if (body.couponCode && typeof body.couponCode === "string" && body.couponCode.trim()) {
                    const existingDiscount = Number((existing as { discount_total?: number }).discount_total || 0);
                    if (existingDiscount > 0) {
                        const repairCode = body.couponCode.trim().toUpperCase();
                        try {
                            const usages = await client.collection("discount_usage").getFullList({
                                filter: `order = "${sanitizeFilter(existing.id)}"`,
                            });
                            if (usages.length === 0) {
                                const discountRec = await client.collection("discounts").getFirstListItem(
                                    `code = "${sanitizeFilter(repairCode)}" && account_email = "${sanitizeFilter(boundAdminEmail)}"`
                                ).catch(() => null);
                                if (discountRec) {
                                    await client.collection("discounts").update(discountRec.id, { "used_count+": 1 });
                                    await client.collection("discount_usage").create({
                                        account_email: boundAdminEmail,
                                        discount: discountRec.id,
                                        discount_amount: existingDiscount,
                                        amount_saved: existingDiscount,
                                        order_value: Number((existing as { subtotal?: number }).subtotal || 0),
                                        order: existing.id,
                                    });
                                }
                            }
                        } catch (repairErr) {
                            // Best-effort: the replay still honours the
                            // idempotency contract; the next retry attempts the
                            // repair again.
                            console.error("[Storefront Order] coupon usage repair failed:", repairErr);
                        }
                    }
                }
                // A retried prepare request must return the same gateway order,
                // not create a second one (CO-05 idempotency).
                if (body.paymentMethod === "razorpay_online" && body.prepareGateway) {
                    const row = await client.collection("sales_orders").getOne(existing.id);
                    if (row.gateway_order_id) {
                        return NextResponse.json(
                            {
                                success: true,
                                orderId: existing.id,
                                txnId,
                                duplicate: true,
                                gateway: {
                                    orderId: row.gateway_order_id,
                                    amountPaise: Math.round(Number(row.total || 0) * 100),
                                    currency: "INR",
                                    keyId: getRazorpayConfig().keyId,
                                },
                            },
                            { status: 200, headers: CORS_HEADERS }
                        );
                    }
                    const gw = await createGatewayOrder({
                        amountRupees: Number(row.total || 0),
                        receipt: txnId,
                        notes: {
                            order_id: existing.id,
                            account_email: boundAdminEmail,
                            source: "storefront",
                        },
                    });
                    if (gw.configured && gw.orderId) {
                        // H-45: never hand the browser a gateway order the DB
                        // never recorded — confirm would then 409 forever.
                        try {
                            await client
                                .collection("sales_orders")
                                .update(existing.id, {
                                    gateway: "razorpay",
                                    gateway_order_id: gw.orderId,
                                    payment_method: body.paymentMethod,
                                });
                        } catch {
                            await client.collection("sales_orders")
                                .update(existing.id, { status: "cancelled" }).catch(() => {});
                            return NextResponse.json(
                                { success: false, error: "Could not record the payment order. Please try again." },
                                { status: 503, headers: CORS_HEADERS }
                            );
                        }
                        return NextResponse.json(
                            {
                                success: true,
                                orderId: existing.id,
                                txnId,
                                duplicate: true,
                                gateway: {
                                    orderId: gw.orderId,
                                    amountPaise: gw.amountPaise,
                                    currency: gw.currency,
                                    keyId: gw.keyId,
                                },
                            },
                            { status: 200, headers: CORS_HEADERS }
                        );
                    }
                }
                return NextResponse.json(
                    { success: true, orderId: existing.id, txnId, syncedToDb: true, duplicate: true },
                    { status: 200, headers: CORS_HEADERS }
                );
            }

            // Rate limit only NEW orders: a replayed idempotency key already
            // returned above, so a flaky network cannot 429 an order that exists.
            if (!checkRateLimit(cleanPhoneDigits)) {
                return NextResponse.json(
                    { success: false, error: "Too many orders placed recently. Please wait a few minutes before trying again." },
                    { status: 429, headers: CORS_HEADERS }
                );
            }

            // Find or create the customer, merging email/state/address into the
            // profile when the CRM is missing them (gaps A1/A2/F4).
            const customer = await upsertChannelCustomer(client, {
                tenantEmail: boundAdminEmail,
                name: body.customerName,
                phone: cleanPhoneDigits,
                email: body.customerEmail,
                address: body.shippingAddress,
                city: body.city,
                state: body.state,
                stateCode: shippingStateCode,
                pincode: body.pincode,
                source: "website",
                marketingConsent: body.marketingConsent,
                gstin: buyerGstin || undefined,
                companyName: buyerCompany || undefined,
                billingAddress: billingAddressLineRaw || undefined,
            });
            const customerId = customer.id;

            // Validate items and verify pricing strictly from database
            let calculatedSubtotal = 0;
            const validatedItems: {
                productId: string;
                variantId?: string;
                sku: string;
                name: string;
                price: number;
                quantity: number;
                taxRate: number | null;
            }[] = [];

            for (const item of body.items) {
                const qty = Math.max(1, Math.min(100, Math.floor(Number(item.quantity) || 1)));
                if (!item.productId || typeof item.productId !== "string") {
                    return NextResponse.json(
                        { success: false, error: "Invalid item: Missing product ID." },
                        { status: 400, headers: CORS_HEADERS }
                    );
                }

                let dbProd: StorefrontProductRecord | null = null;
                try {
                    dbProd = await client.collection("products").getOne<StorefrontProductRecord>(item.productId);
                } catch {
                    return NextResponse.json(
                        { success: false, error: `Product not found: ${item.name || item.productId}` },
                        { status: 400, headers: CORS_HEADERS }
                    );
                }

                if (!dbProd || dbProd.is_active === false) {
                    return NextResponse.json(
                        { success: false, error: `Product is unavailable: ${item.name || item.productId}` },
                        { status: 400, headers: CORS_HEADERS }
                    );
                }

                if (dbProd.account_email && dbProd.account_email !== boundAdminEmail) {
                    return NextResponse.json(
                        { success: false, error: "Product does not belong to this store tenant." },
                        { status: 400, headers: CORS_HEADERS }
                    );
                }

                const channelPrices = dbProd.channel_prices || {};
                // A variant can carry its own price adjustment; ignoring it let
                // the buyer pay the bare product price (SF-15).
                let variantAdjustment = 0;
                let resolvedVariantId = "";
                const requestedVariantId = typeof item.variantId === "string" && item.variantId ? item.variantId : "";
                if (requestedVariantId) {
                    const variant = await client.collection("product_variants").getOne(requestedVariantId).catch(() => null);
                    if (!variant || (variant.product && variant.product !== item.productId)) {
                        return NextResponse.json(
                            { success: false, error: `Variant does not belong to product: ${item.name || item.productId}` },
                            { status: 400, headers: CORS_HEADERS }
                        );
                    }
                    variantAdjustment = Number(variant.price_adjustment) || 0;
                    resolvedVariantId = requestedVariantId;
                } else {
                    // SF-7: a single-variant product is priced with that variant's
                    // adjustment too. Two or more variants are left unresolved —
                    // the stock check below refuses an ambiguous line.
                    const list = await client
                        .collection("product_variants")
                        .getList(1, 2, {
                            filter: `product = "${sanitizeFilter(item.productId)}"`,
                            fields: "id,price_adjustment",
                        })
                        .catch(() => null);
                    if (list && list.items.length === 1) {
                        resolvedVariantId = String(list.items[0].id);
                        variantAdjustment = Number((list.items[0] as { price_adjustment?: number }).price_adjustment) || 0;
                    }
                }
                const verifiedPrice = getChannelPriceFromList(
                    {
                        base_price: Number(dbProd.base_price) || 0,
                        cost_price: Number(dbProd.cost_price) || 0,
                        channel_prices: channelPrices,
                    },
                    "website",
                    channelDefinitions,
                    variantAdjustment
                );

                if (verifiedPrice <= 0) {
                    return NextResponse.json(
                        { success: false, error: `Product has no valid pricing configured: ${item.name || item.productId}` },
                        { status: 400, headers: CORS_HEADERS }
                    );
                }

                calculatedSubtotal += verifiedPrice * qty;
                validatedItems.push({
                    productId: item.productId,
                    variantId: resolvedVariantId || undefined,
                    sku: dbProd.sku || item.sku || "",
                    name: dbProd.name || item.name || "Jewelry Item",
                    price: verifiedPrice,
                    quantity: qty,
                    // `products` stores the rate on `gst_rate`; reading
                    // `tax_rate` left every storefront line at null and the
                    // invoice then guessed 3% (SF-17).
                    taxRate: typeof dbProd.gst_rate === "number"
                        ? dbProd.gst_rate
                        : (typeof dbProd.tax_rate === "number" ? dbProd.tax_rate : null),
                });
            }

            // Unified channel stock: resolve the real variant (refusing ambiguous
            // lines) and reject unfulfillable orders before any further writes.
            const stockLines = validatedItems.map((item) => ({
                productId: item.productId,
                variantId: item.variantId,
                quantity: item.quantity,
                name: item.name,
            }));
            let productLevelProduct: string | null = null;
            try {
                const availability = await checkStorefrontStock(client, stockLines, boundAdminEmail);
                if (!availability.ok) {
                    return NextResponse.json(
                        { success: false, error: "Insufficient stock", shortages: availability.shortages },
                        { status: 409, headers: CORS_HEADERS }
                    );
                }
                // Legacy products with no variant rows cannot satisfy the required
                // `sales_order_items.variant` relation. Refuse before any write
                // instead of failing after the order header exists (CO-21).
                const productLevel = availability.targets.find((target) => target.kind === "product");
                if (productLevel) productLevelProduct = productLevel.name || productLevel.productId;
            } catch (stockErr) {
                if (stockErr instanceof VariantRequiredError || stockErr instanceof VariantMismatchError) {
                    return NextResponse.json(
                        { success: false, error: stockErr.message },
                        { status: 400, headers: CORS_HEADERS }
                    );
                }
                throw stockErr;
            }
            if (productLevelProduct) {
                return NextResponse.json(
                    {
                        success: false,
                        error: `"${productLevelProduct}" cannot be ordered online yet because it has no sellable variant configured. Please contact us on WhatsApp.`,
                    },
                    { status: 400, headers: CORS_HEADERS }
                );
            }

            // Server-side discount calculation: recompute from verifiedSubtotal and active discounts
            let verifiedDiscount = 0;
            let appliedDiscountId = '';
            if (body.couponCode && typeof body.couponCode === "string" && body.couponCode.trim()) {
                const code = body.couponCode.trim().toUpperCase();
                const discountRec = await client.collection("discounts").getFirstListItem(
                    `code = "${sanitizeFilter(code)}" && is_active = true && account_email = "${sanitizeFilter(boundAdminEmail)}"`
                ).catch(() => null);

                if (discountRec) {
                    // A coupon is only valid inside its window, above its
                    // minimum and below its usage cap (SF-18).
                    const nowMs = Date.now();
                    const validFromRaw = discountRec.valid_from || discountRec.start_date;
                    const validUntilRaw = discountRec.valid_until || discountRec.end_date;
                    const startsOk = !validFromRaw || new Date(validFromRaw).getTime() <= nowMs;
                    const endsOk = !validUntilRaw || new Date(validUntilRaw).getTime() >= nowMs;
                    const minOrder = Number(
                        discountRec.min_order_value ?? discountRec.min_purchase ?? 0
                    );
                    const usageLimit = Number(discountRec.usage_limit ?? discountRec.max_uses ?? 0);
                    const usedCount = Number(discountRec.used_count || 0);
                    const usageOk = usageLimit <= 0 || usedCount < usageLimit;
                    const minOk = !Number.isFinite(minOrder) || minOrder <= calculatedSubtotal;

                    if (startsOk && endsOk && usageOk && minOk) {
                        const discVal = Number(discountRec.value) || 0;
                        const discType = discountRec.discount_type || (discountRec as { type?: string }).type || "percentage";
                        if (discType === "percentage") {
                            verifiedDiscount = Math.round((calculatedSubtotal * discVal) / 100);
                            if (discountRec.max_discount && verifiedDiscount > Number(discountRec.max_discount)) {
                                verifiedDiscount = Number(discountRec.max_discount);
                            }
                        } else {
                            verifiedDiscount = discVal;
                        }
                        appliedDiscountId = String(discountRec.id || '');
                    }
                } else if (code === "FESTIVE10" || code === "MYCART49") {
                    // SF-4: the built-in codes apply only while the store has no
                    // row for them. A deactivated DB row must DISABLE the code —
                    // the active-only lookup above hid it and fell through here.
                    const defined = await client.collection("discounts").getFirstListItem(
                        `code = "${sanitizeFilter(code)}" && account_email = "${sanitizeFilter(boundAdminEmail)}"`
                    ).catch(() => null);
                    if (!defined && code === "FESTIVE10" && calculatedSubtotal >= 1499) {
                        // Server port of the storefront UI rule (P0-6): minimum
                        // cart ₹1,499, then flat 10%. No unbounded fallback.
                        verifiedDiscount = Math.round(calculatedSubtotal * 0.10);
                    } else if (!defined && code === "MYCART49" && calculatedSubtotal >= 799) {
                        // Server port of the client-only coupon (§12.9 P0-6):
                        // minimum cart ₹799, flat ₹49.
                        verifiedDiscount = 49;
                    }
                }
            }
            verifiedDiscount = Math.max(0, Math.min(calculatedSubtotal, verifiedDiscount));

            // W-11: shipping and COD fees are server-owned. Derive them from the
            // verified subtotal and payment method using the storefront's
            // published rules (free over ₹799, else ₹99; COD adds ₹99). A
            // client-sent `shippingCharges` is ignored — otherwise a tampered
            // checkout could waive both fees. Tax-inclusive total below.
            const shippingFee = calculatedSubtotal >= 799 ? 0 : 99;
            const codFee = body.paymentMethod === "cod" ? 99 : 0;
            const shippingCharges = shippingFee + codFee;
            // The charged amount stays exactly what the customer saw at
            // checkout: subtotal - discount + shipping. Tax is contained
            // within that amount (tax-inclusive, same model as POS invoices).
            const calculatedTotal = Math.max(0, calculatedSubtotal - verifiedDiscount + shippingCharges);

            const storeTax = await loadChannelStoreTaxContext(client, boundAdminEmail);
            const taxLines: ChannelTaxLine[] = validatedItems.map((i) => ({
                gross: i.price * i.quantity,
                taxRate: i.taxRate,
            }));

            // Tax split (gap B2): contained tax on the post-discount base. A
            // registered store cannot invoice without a place of supply, so an
            // unresolvable shipping state fails closed (CO-14) instead of
            // silently booking every sale intra-state.
            if (storeTax.gstRegistered && !buyerStateCode) {
                return NextResponse.json(
                    {
                        success: false,
                        error: "Please select your delivery state so the invoice applies the correct GST (CGST/SGST vs IGST).",
                    },
                    { status: 400, headers: CORS_HEADERS }
                );
            }
            const tax = computeChannelTax(taxLines, verifiedDiscount, shippingCharges, {
                sellerStateCode: storeTax.sellerStateCode,
                buyerStateCode: buyerStateCode || storeTax.sellerStateCode,
                gstRegistered: storeTax.gstRegistered,
            });

            // All website orders remain draft until their inventory debit succeeds.
            const paymentStatus = body.paymentMethod === "cod" ? "UNPAID" : "PENDING";

            const shippingAddressLine = [
                body.shippingAddress,
                body.city,
                body.state,
                body.pincode,
            ].filter(Boolean).join(", ");

            // Campaign attribution (A37): resolve the UTM name to a campaign row
            // for the `sales.campaign` relation; the name is always kept on the
            // order so attribution survives campaign deletion.
            const campaignName = String(body.campaign || "").trim().slice(0, 80);
            const campaign = campaignName
                ? await resolveCampaign(client, {
                      tenantEmail: boundAdminEmail,
                      name: campaignName,
                      channel: "storefront",
                  })
                : null;

            // Create official Sales Order bound to single admin account.
            // A lost order-number race (A22) surfaces as a unique-constraint
            // error; the client retries idempotently rather than 500-ing.
            const orderCartHash = computeCartHash(
                (body.items || []).map((item) => ({
                    productId: String(item.productId || ''),
                    quantity: Number(item.quantity) || 1,
                })),
                Number(body.total ?? (body as { subtotal?: number }).subtotal ?? 0)
            );
            let salesOrder;
            try {
                salesOrder = await client.collection("sales_orders").create({
                    order_number: txnId,
                    order_type: "sales_order",
                    customer: customerId,
                    customer_name: body.customerName,
                    customer_phone: cleanPhoneDigits,
                    customer_email: body.customerEmail || "",
                    billing_address: billingAddressLineRaw || shippingAddressLine,
                    shipping_address: shippingAddressLine,
                    order_date: new Date().toISOString(),
                    status: "draft",
                    subtotal: calculatedSubtotal,
                    discount_total: verifiedDiscount,
                    shipping_charges: shippingCharges,
                    tax_total: tax.taxTotal,
                    total: calculatedTotal,
                    payment_status: paymentStatus,
                    payment_method: body.paymentMethod,
                    buyer_state_code: buyerStateCode,
                    place_of_supply: placeOfSupply,
                    buyer_gstin: buyerGstin,
                    buyer_company: buyerCompany,
                    campaign: campaignName,
                    capture_source: "storefront",
                    gateway: body.paymentMethod === "razorpay_online" ? "razorpay" : "",
                    // Never trust a client-supplied payment id at intake (audit
                    // N-C3): stamping someone else's id here made the confirm
                    // endpoint's global replay check 409 the legitimate
                    // settlement. Settlement writes the verified id.
                    gateway_payment_id: "",
                    account_email: boundAdminEmail,
                    internal_notes: `Storefront Web Order [${body.paymentMethod.toUpperCase()} | Domain: ${boundDomain} | Admin: ${boundAdminEmail}]. Courier: ${
                        body.assignedCourier || "Smart Routing"
                    }. Coupon: ${body.couponCode || "None"}. Txn: ${body.razorpayPaymentId || "N/A"}. Campaign: ${
                        body.campaign || "direct"
                    }. Marketing consent: ${body.marketingConsent ? "yes" : "no"}. GST ${tax.blendedRate}% inclusive, taxable ₹${tax.taxableValue.toFixed(2)}. ${cartHashMarker(orderCartHash)}`,
                    notes: `Storefront Web Order ${txnId}`,
                });
            } catch (createErr: unknown) {
                const errObj = createErr as {
                    response?: { data?: { order_number?: { message?: string } } };
                    originalError?: { message?: string };
                    message?: string;
                };
                const msg = String(
                    errObj?.response?.data?.order_number?.message ||
                        errObj?.originalError?.message ||
                        errObj?.message ||
                        ""
                );
                if (!/unique/i.test(msg)) throw createErr;
                let raced;
                try {
                    raced = await findExistingChannelOrder(client, txnId, boundAdminEmail, cleanPhoneDigits);
                } catch (replayErr) {
                    const code = replayErr instanceof Error ? replayErr.message : '';
                    if (code === 'ORDER_CANCELLED' || code === 'ORDER_HAS_NO_LINES') {
                        return NextResponse.json(
                            { success: false, code, error: 'This checkout cannot be replayed. Start a new checkout.' },
                            { status: 409, headers: CORS_HEADERS }
                        );
                    }
                    throw replayErr;
                }
                if (!raced) throw createErr;
                if (raced.status === "draft" && body.paymentMethod !== "razorpay_online") {
                    return NextResponse.json(
                        { success: false, error: "This checkout is still being processed. Please try again." },
                        { status: 409, headers: CORS_HEADERS }
                    );
                }
                // SF-1: another request won the insert. Its lines, stock and
                // coupon writes are either done or in flight; creating a second
                // set of items here made the count check fail and CANCELLED the
                // winner's order. Answer like a replay instead.
                return NextResponse.json(
                    { success: true, orderId: raced.id, txnId, syncedToDb: true, duplicate: true },
                    { status: 200, headers: CORS_HEADERS }
                );
            }

            persistedOrderId = salesOrder.id;

            // Create Sales Order Items; the unified stock service owns the ledger.
            // `variant` is a required relation (P0-2): resolve it for
            // single-variant products the stock check accepted implicitly, and do
            // NOT swallow failures — a swallowed item row was an invisible
            // zero-line order. If a write still fails, cancel the header so an
            // order can never survive without its lines (CO-19).
            try {
                // Resolve variant relations first (cost receipts are variant-keyed).
                for (const item of validatedItems) {
                    if (!item.variantId) {
                        item.variantId = await resolveVariantForProduct(client, item.productId, undefined, boundAdminEmail);
                    }
                }

                // Cost snapshot per line (analytics COGS); non-fatal on failure.
                const { resolveUnitCostMap } = await import("@/lib/item-cost");
                const unitCosts = await resolveUnitCostMap(
                    client,
                    boundAdminEmail,
                    validatedItems.map((item) => ({ variantId: item.variantId, productId: item.productId }))
                ).catch((e) => {
                    console.warn("[Storefront Order] unit-cost resolution failed:", e);
                    return new Map<string, number>();
                });

                for (const item of validatedItems) {
                    const variantId = item.variantId;
                    await client.collection("sales_order_items").create({
                        order: salesOrder.id,
                        product: item.productId,
                        variant: variantId,
                        description: `${item.name} (${item.sku})`,
                        quantity: item.quantity,
                        unit_price: item.price,
                        // Persist the rate so invoice generation knows the line
                        // is GST-inclusive instead of adding 3% on top (ORD-05 / SF-17).
                        tax_rate: item.taxRate ?? 0,
                        unit_cost: unitCosts.get(variantId || item.productId || "") ?? null,
                        total: item.price * item.quantity,
                        account_email: boundAdminEmail,
                    });
                }
                const createdItems = await client.collection("sales_order_items").getFullList({
                    filter: `order = "${salesOrder.id}"`,
                    fields: "id",
                });
                if (createdItems.length !== validatedItems.length) {
                    throw new Error(
                        `order item count mismatch: expected ${validatedItems.length}, found ${createdItems.length}`
                    );
                }
            } catch (itemErr) {
                console.error("[Storefront Order] order item write failed:", itemErr);
                await client
                    .collection("sales_orders")
                    .update(salesOrder.id, { status: "cancelled" })
                    .catch(() => {});
                return NextResponse.json(
                    {
                        success: false,
                        error: "The order could not be saved because its items could not be recorded. If you were already charged, contact us with your payment reference.",
                    },
                    { status: 500, headers: CORS_HEADERS }
                );
            }

            // Count the coupon use only after the order and its lines exist, so
            // a rolled-back checkout does not burn the code (SF-18).
            // SW-06: never swallow these writes. A discount applied without its
            // counter/usage row lets a usage-limited coupon be redeemed past its
            // cap and breaks per-customer limits. Let failures reach the outer
            // catch so the caller is told the checkout did not fully succeed.
            //
            // SF-4: this must run BEFORE the online prepare branch returns —
            // online orders used to exit above without ever consuming a use, so
            // a usage-capped coupon was unlimited through Razorpay.
            if (appliedDiscountId) {
                await client
                    .collection("discounts")
                    .update(appliedDiscountId, { "used_count+": 1 });
                await client
                    .collection("discount_usage")
                    .create({
                        account_email: boundAdminEmail,
                        discount: appliedDiscountId,
                        discount_amount: verifiedDiscount,
                        amount_saved: verifiedDiscount,
                        order_value: calculatedSubtotal,
                        order: persistedOrderId,
                    });
            }

            // Consent ledger (A30): placing the order records transactional
            // consent; marketing consent is exactly what the checkout checkbox
            // said. Append-only events keep the decision auditable.
            const consentOutcomes = await recordConsentEvents(client, [
                {
                    customerId,
                    phone: cleanPhoneDigits,
                    channel: "storefront",
                    purpose: "transactional",
                    granted: true,
                    source: "storefront_checkout",
                    orderId: salesOrder.id,
                },
                {
                    customerId,
                    phone: cleanPhoneDigits,
                    channel: "storefront",
                    purpose: "marketing",
                    granted: Boolean(body.marketingConsent),
                    source: "storefront_checkout",
                    orderId: salesOrder.id,
                },
            ]);
            consentWriteFailed = consentOutcomes.some((ok) => !ok);

            // Unified channel stock: COD/offline orders settle at intake; an online
            // order deducts when its paid webhook confirms. PocketBase checks the
            // current website allocation in the same transaction as each order's debit.
            if (body.paymentMethod !== "razorpay_online") {
                try {
                    await checkStorefrontStock(client, stockLines, boundAdminEmail, {
                        referenceId: salesOrder.id,
                        notes: `Web checkout order ${txnId} [Domain: ${boundDomain}]`,
                    });
                } catch (stockErr) {
                    await client.collection("sales_orders").update(salesOrder.id, { status: "cancelled" }).catch(() => {});
                    if (stockErr instanceof InsufficientStockError) {
                        return NextResponse.json(
                            { success: false, error: stockErr.message },
                            { status: 409, headers: CORS_HEADERS }
                        );
                    }
                    throw stockErr;
                }
            }

            // Also create the POS-reporting mirror, but only for orders that are
            // already settled at intake. An online order that is abandoned at
            // the gateway must not leave a phantom `sales` row; its mirror is
            // written by settleCapturedOrder after capture (SF-16).
            if (body.paymentMethod !== "razorpay_online") {
                await client
                    .collection("sales")
                    .create({
                        channel: "storefront",
                        channel_order_id: txnId,
                        customer: customerId,
                        customer_name: body.customerName,
                        customer_phone: cleanPhoneDigits,
                        customer_address: shippingAddressLine,
                        subtotal: calculatedSubtotal,
                        discount: verifiedDiscount,
                        total: calculatedTotal,
                        payment_method: body.paymentMethod === "cod" ? "cash" : "upi",
                        status: "pending",
                        campaign: campaign?.id || undefined,
                        campaign_name: campaignName,
                        notes: `Storefront Web Order ${txnId} [Domain: ${boundDomain}] UTM: ${
                            body.campaign || "direct"
                        } Txn: ${body.razorpayPaymentId || "N/A"}`,
                        account_email: boundAdminEmail,
                    })
                    .catch(async (mirrorErr) => {
                        // SW-11: a missing mirror is missing revenue in every
                        // report. Fail the order instead of reporting success.
                        console.error("[Storefront Order] sales mirror write failed:", mirrorErr);
                        // Undo the stock this intake deducted, else the
                        // cancelled order strands it forever and the
                        // customer's retry deducts a second time.
                        await restoreChannelStockForReference(toStockDb(client), {
                            referenceId: salesOrder.id,
                            accountEmail: boundAdminEmail,
                            notes: `Storefront order cancelled: sales mirror write failed (${txnId})`,
                        }).catch(() => {});
                        await client.collection("sales_orders")
                            .update(salesOrder.id, { status: "cancelled" }).catch(() => {});
                        throw mirrorErr;
                    });
            }

            // CO-05 prepare phase: the order (and its lines) now exist. Create
            // the Razorpay order that carries this order id in its notes and
            // return the checkout parameters. No charge happens yet.
            if (body.paymentMethod === "razorpay_online" && body.prepareGateway) {
                const gateway = await createGatewayOrder({
                    amountRupees: calculatedTotal,
                    receipt: txnId,
                    notes: {
                        order_id: salesOrder.id,
                        account_email: boundAdminEmail,
                        source: "storefront",
                    },
                });
                if (!gateway.configured || !gateway.orderId) {
                    await client
                        .collection("sales_orders")
                        .update(salesOrder.id, { status: "cancelled" })
                        .catch(() => {});
                    return NextResponse.json(
                        {
                            success: false,
                            error: gateway.error || "Online payment is not configured on this store.",
                        },
                        { status: 503, headers: CORS_HEADERS }
                    );
                }
                // H-45: the gateway order id must be committed before the
                // browser is allowed to charge against it.
                try {
                    await client
                        .collection("sales_orders")
                        .update(salesOrder.id, {
                            gateway: "razorpay",
                            gateway_order_id: gateway.orderId,
                            payment_method: body.paymentMethod,
                        });
                } catch {
                    await client.collection("sales_orders")
                        .update(salesOrder.id, { status: "cancelled" }).catch(() => {});
                    return NextResponse.json(
                        { success: false, error: "Could not record the payment order. Please try again." },
                        { status: 503, headers: CORS_HEADERS }
                    );
                }
                return NextResponse.json(
                    {
                        success: true,
                        orderId: salesOrder.id,
                        txnId,
                        gateway: {
                            orderId: gateway.orderId,
                            amountPaise: gateway.amountPaise,
                            currency: gateway.currency,
                            keyId: gateway.keyId,
                        },
                    },
                    { status: 200, headers: CORS_HEADERS }
                );
            }

            // Customer lifetime aggregates + loyalty (gaps F1/F2) — COD and
            // concierge bump and award at intake; online orders do both at the
            // paid webhook, so a draft never inflates lifetime spend or points
            // before money exists (§12.4.1 A29 correction).
            if (body.paymentMethod !== "razorpay_online") {
                await applyPurchaseAggregates(client, customerId, calculatedTotal);
                try {
                    // CO-08: loyalty runs against the per-tenant client, not the
                    // shared module-level one.
                    const points = await calculatePointsToEarn(calculatedTotal, undefined, client);
                    if (points > 0) {
                        await earnPoints(customerId, calculatedTotal, "sales_order", salesOrder.id, client);
                    }
                } catch (loyaltyErr) {
                    console.warn("[order] COD loyalty award skipped:", loyaltyErr);
                }
                // Mark the order as counted so cancellation can reverse the
                // counters and points exactly once (CO-15 residual).
                try {
                    const fresh = await client.collection("sales_orders").getOne(salesOrder.id);
                    await client.collection("sales_orders").update(salesOrder.id, {
                        internal_notes: [fresh.internal_notes, AGGREGATES_MARKER]
                            .filter(Boolean)
                            .join("\n"),
                    });
                } catch (markErr) {
                    console.warn("[order] aggregate marker write failed:", markErr);
                }
            }

            pbSyncSuccess = true;
            duplicate = false;
        } catch (dbErr) {
            console.warn("[Storefront Order API] PocketBase offline or error, queueing order locally:", dbErr);
        }

        // 3. Ensure database persistence succeeded
        if (!pbSyncSuccess) {
            return NextResponse.json(
                { success: false, error: "Database service temporarily unavailable. Order could not be recorded." },
                { status: 503, headers: CORS_HEADERS }
            );
        }

        return NextResponse.json(
            {
                success: true,
                orderId: persistedOrderId,
                txnId,
                syncedToDb: pbSyncSuccess,
                duplicate,
                ...(consentWriteFailed ? { consentWarning: 'Consent could not be recorded; please retry if you need an audit receipt.' } : {}),
            },
            { status: 200, headers: CORS_HEADERS }
        );
    } catch (err: unknown) {
        console.error("[Storefront Order API] Internal Server Error:", err);
        const message = err instanceof Error ? err.message : "Failed to process storefront order";
        return NextResponse.json(
            { success: false, error: message },
            { status: 500, headers: CORS_HEADERS }
        );
    }
}
