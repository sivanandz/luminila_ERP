import { NextResponse } from "next/server";
import { verifyOtp } from "@/lib/otp-store";
import { isCustomerTokenConfigured, signCustomerToken } from "@/lib/customer-token";
import { createTenantClient, sanitizeFilter } from "@/lib/pocketbase";
import { getStorefrontBinding, resolvePublicStorefrontTenant } from "@/lib/storefront";
import { matchesStorefrontPhone } from "@/lib/storefront-phone";
import { recordConsentEvent } from "@/lib/consent-ledger";

const CORS_HEADERS = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

export async function OPTIONS() {
    return NextResponse.json({}, { headers: CORS_HEADERS });
}

export async function POST(req: Request) {
    try {
        const body = await req.json();
        const rawPhone = (body.phone || "").trim();
        const otp = (body.otp || "").trim();
        const customerName = (body.name || "").trim();

        const cleanDigits = rawPhone.replace(/\D/g, "");
        const phone10 = cleanDigits.slice(-10);
        if (!/^[6-9]\d{9}$/.test(phone10)) {
            return NextResponse.json(
                { success: false, error: "Invalid phone number." },
                { status: 400, headers: CORS_HEADERS }
            );
        }

        if (!otp || otp.length < 4) {
            return NextResponse.json(
                { success: false, error: "Please enter a valid 6-digit verification code." },
                { status: 400, headers: CORS_HEADERS }
            );
        }

        // 1. Resolve the tenant from the server-side allow-list first (audit
        // C-02): a caller-named tenant that is not a configured storefront
        // fails closed, so no customer session can be minted for it. OTP codes
        // are scoped to the resolved tenant, so a code minted for one
        // storefront cannot be replayed against another.
        const reqEmail = typeof body.accountEmail === "string" ? body.accountEmail : undefined;
        const publicTenant = resolvePublicStorefrontTenant(reqEmail);
        if (!publicTenant) {
            return NextResponse.json(
                { success: false, error: "This storefront is not available." },
                { status: 404, headers: CORS_HEADERS }
            );
        }
        const { boundAdminEmail } = await getStorefrontBinding(publicTenant);

        // 2. Verify the code with attempts protection
        const check = await verifyOtp(phone10, otp, boundAdminEmail);
        if (!check.valid) {
            return NextResponse.json(
                { success: false, error: check.reason || "Invalid or expired OTP." },
                { status: 400, headers: CORS_HEADERS }
            );
        }

        // 3. Ensure PocketBase server-side authentication on the tenant's isolated DB
        const client = await createTenantClient(boundAdminEmail);

        // 4. Look up or auto-provision customer in PocketBase
        interface CustomerOtpRecord {
            id: string;
            name?: string;
            phone?: string;
            email?: string;
            address?: string;
            shipping_address?: string;
            city?: string;
            state?: string;
            pincode?: string;
            loyalty_points?: number;
        }
        const customers = client.collection("customers");
        // Use LIKE only to retrieve candidates, including formatted legacy
        // phones. A matching digit sequence is not proof of identity.
        const pattern = `%${phone10.split("").join("%")}%`;
        let customerRecord: CustomerOtpRecord | undefined;
        try {
            const candidates = await customers.getFullList<CustomerOtpRecord>({
                filter: `phone ~ "${pattern}" && account_email = "${sanitizeFilter(boundAdminEmail)}"`,
            });
            customerRecord = candidates.find((candidate) => matchesStorefrontPhone(candidate.phone, phone10));
        } catch (err) {
            console.error("[Verify OTP] Could not look up customer:", err);
            return NextResponse.json(
                { success: false, error: "Could not complete sign in. Please try again." },
                { status: 503, headers: CORS_HEADERS }
            );
        }

        if (!customerRecord) {
            try {
                customerRecord = await customers.create({
                    name: customerName || `Client ${phone10.slice(-4)}`,
                    phone: `+91${phone10}`,
                    customer_type: "retail",
                    source: "website_otp",
                    account_email: boundAdminEmail,
                    loyalty_points: 50, // Welcome gift
                    notes: `Verified & Registered via Storefront WhatsApp OTP on ${new Date().toLocaleDateString("en-IN")}`,
                });
            } catch (err) {
                // Fail closed. Signing a 30-day token for a customer id that was
                // never saved used to hand out a usable session with no record.
                console.error("[Verify OTP] Could not persist customer:", err);
                return NextResponse.json(
                    { success: false, error: "Could not complete sign in. Please try again." },
                    { status: 503, headers: CORS_HEADERS }
                );
            }
        } else if (customerName && customerRecord.name?.startsWith("Client ")) {
            // Update customer name if provided
            try {
                customerRecord = await customers.update(customerRecord.id, {
                    name: customerName,
                });
            } catch {}
        }

        if (!customerRecord || !matchesStorefrontPhone(customerRecord.phone, phone10)) {
            return NextResponse.json(
                { success: false, error: "Could not complete sign in. Please try again." },
                { status: 500, headers: CORS_HEADERS }
            );
        }

        // Consent ledger (A30): the OTP proves phone ownership, so record the
        // transactional and WhatsApp-service consent; marketing stays a separate
        // decision made on the storefront/checkout.
        await recordConsentEvent(client, {
            customerId: customerRecord.id,
            phone: phone10,
            channel: "storefront",
            purpose: "transactional",
            granted: true,
            source: "otp_verification",
        });
        await recordConsentEvent(client, {
            customerId: customerRecord.id,
            phone: phone10,
            channel: "storefront",
            purpose: "whatsapp_service",
            granted: true,
            source: "otp_verification",
        });

        // 4. Create cryptographically signed session token. Refuse rather than
        // fall back to a per-process key that would invalidate on restart.
        if (!isCustomerTokenConfigured()) {
            return NextResponse.json(
                { success: false, error: "Customer sessions are not configured on this server." },
                { status: 503, headers: CORS_HEADERS }
            );
        }

        const token = signCustomerToken({
            id: customerRecord.id,
            phone: phone10,
            tenant: boundAdminEmail,
            exp: Date.now() + 30 * 24 * 60 * 60 * 1000, // 30 days
        });

        return NextResponse.json(
            {
                success: true,
                message: "Authentication successful",
                customer: {
                    id: customerRecord.id,
                    name: customerRecord.name,
                    phone: customerRecord.phone,
                    email: customerRecord.email || "",
                    address: customerRecord.address || customerRecord.shipping_address || "",
                    city: customerRecord.city || "",
                    state: customerRecord.state || "",
                    pincode: customerRecord.pincode || "",
                    loyalty_points: customerRecord.loyalty_points || 0,
                    account_email: boundAdminEmail,
                },
                token,
            },
            { status: 200, headers: CORS_HEADERS }
        );
    } catch (err: unknown) {
        console.error("[Verify OTP API Error]:", err);
        const message = err instanceof Error ? err.message : "Internal server error";
        return NextResponse.json(
            { success: false, error: message },
            { status: 500, headers: CORS_HEADERS }
        );
    }
}
