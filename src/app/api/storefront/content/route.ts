import { NextResponse, NextRequest } from "next/server";
import PocketBase from "pocketbase";
import { createTenantClient, sanitizeFilter, getPocketBaseUrl } from "@/lib/pocketbase";
import { hasCapability } from "@/lib/api-auth";
import { normalizeBindingEmail, resolvePublicStorefrontTenant } from "@/lib/storefront";
import { NITHTHIGAL_DEFAULTS, mergeNiththigal } from "@/lib/niththigal-content";

const PB_KEY = "storefront_content";

const DEFAULT_CONTENT = {
    announcement: {
        enabled: true,
        primary: "PAN INDIA SHIPPING • DISPATCHED IN 24-48 HRS",
        secondary: "FREE EXPRESS SHIPPING ON ORDERS ABOVE ₹799",
        couponSnippet: "USE CODE: FESTIVE10 FOR 10% OFF",
        dispatchUrgencyText: "⚡ Orders dispatched daily via insured express couriers",
    },
    hero: {
        brandName: "The Atelier",
        tagline: "Fine Jewellery & Heirlooms",
        ctaText: "shop now",
        ctaLink: "#catalog-section",
        imageUrl: "https://images.unsplash.com/photo-1617038260897-41a1f14a8ca0?q=80&w=2000&auto=format&fit=crop",
        overlayOpacity: 0.25,
        autoplaySpeed: 5000,
        slides: [
            {
                id: "slide-1",
                title: "handcrafted heirlooms.",
                tagline: "traditional jewelry & polki suites",
                ctaText: "shop now ↓",
                ctaLink: "#catalog-section",
                imageUrl: "https://images.unsplash.com/photo-1617038260897-41a1f14a8ca0?q=80&w=2000&auto=format&fit=crop",
                mobileImageUrl: "https://images.unsplash.com/photo-1617038260897-41a1f14a8ca0?q=80&w=900&auto=format&fit=crop",
                badgeText: "✨ SIGNATURE ATELIER",
                countdownTarget: "",
                ctaStyle: "underline",
                overlayOpacity: 0.25,
            },
            {
                id: "slide-2",
                title: "bridal collection.",
                tagline: "royal jadau & polki suites",
                ctaText: "explore bridal suites ↓",
                ctaLink: "#catalog-section",
                imageUrl: "https://images.unsplash.com/photo-1599643478518-a784e5dc4c8f?q=80&w=2000&auto=format&fit=crop",
                mobileImageUrl: "https://images.unsplash.com/photo-1599643478518-a784e5dc4c8f?q=80&w=900&auto=format&fit=crop",
                badgeText: "👑 BRIDAL 2026",
                countdownTarget: "",
                ctaStyle: "box",
                overlayOpacity: 0.3,
            },
            {
                id: "slide-3",
                title: "temple heritage.",
                tagline: "antique matte gold finish",
                ctaText: "view temple jewellery ↓",
                ctaLink: "#catalog-section",
                imageUrl: "https://images.unsplash.com/photo-1515562141207-7a88fb7ce338?q=80&w=2000&auto=format&fit=crop",
                mobileImageUrl: "https://images.unsplash.com/photo-1515562141207-7a88fb7ce338?q=80&w=900&auto=format&fit=crop",
                badgeText: "🪔 TEMPLE HEIRLOOM",
                countdownTarget: "",
                ctaStyle: "underline",
                overlayOpacity: 0.3,
            },
        ],
    },
    layoutSections: [
        { id: "nt_hero", name: "Editorial Hero", enabled: true, order: 1 },
        { id: "nt_social_proof", name: "Trust & Social Proof Bar", enabled: true, order: 2 },
        { id: "nt_collection", name: "Product Showcase (Live Catalogue)", enabled: true, order: 3 },
        { id: "nt_story", name: "Brand Story Band", enabled: true, order: 4 },
        { id: "nt_benefits", name: "Benefits", enabled: true, order: 5 },
        { id: "nt_testimonials", name: "Community Stories", enabled: true, order: 6 },
        { id: "nt_pricing", name: "Wholesale Pricing Tiers", enabled: true, order: 7 },
        { id: "nt_faq", name: "FAQ", enabled: true, order: 8 },
        { id: "nt_final_cta", name: "Final CTA", enabled: true, order: 9 },
    ],
    trustStrip: {
        enabled: true,
        items: [
            {
                icon: "truck",
                title: "Pan-India Shipping",
                subtitle: "Dispatched within 24-48 hrs with insured transit",
            },
            {
                icon: "shield",
                title: "Skin-Safe Hypoallergenic",
                subtitle: "Lead & nickel-free brass & red-copper alloys",
            },
            {
                icon: "sparkles",
                title: "22K Micron Gold Plating",
                subtitle: "Authentic temple matte & Jadau polish",
            },
            {
                icon: "rotate-ccw",
                title: "Direct WhatsApp Concierge",
                subtitle: "Instant video-call inspection before dispatch",
            },
        ],
    },
    merchandising: {
        autoLowStockThreshold: 3,
        pinnedProductSkus: [],
        customProductBadges: {},
    },
    reviews: {
        enabled: true,
        heading: "loved by our patrons.",
        subheading: "REAL EXPERIENCES FROM VERIFIED PATRONS ACROSS INDIA",
        items: [],
    },
    brandStory: {
        enabled: true,
        tagline: "THE ATELIER HERITAGE",
        heading: "preserving traditional jewellery craftsmanship.",
        bodyText: "Our atelier was born out of deep reverence for traditional jewellery artistry. Rather than mass-produced imitation alloys, each piece is handcrafted using traditional red-copper & brass cores, high-micron gold immersion, and hand-crimped stones — making royal bridal magnificence accessible without compromise.",
        craftDetails: [
            "22K High-Micron Gold Immersion",
            "Hand-Crimped Foil-Backed Polki",
            "Deep Relief Repoussé Detailing",
            "100% Skin-Friendly Hypoallergenic Cores",
        ],
        imageUrl: "https://images.unsplash.com/photo-1599643478518-a784e5dc4c8f?q=80&w=1200&auto=format&fit=crop",
    },
    faq: {
        enabled: true,
        items: [
            {
                question: "How long does shipping take to my city?",
                answer: "Orders are dispatched via express insured couriers within 24-48 hours and typically delivered within 2 to 4 business days with end-to-end SMS tracking.",
            },
            {
                question: "Is the jewellery water-resistant and skin-safe?",
                answer: "Yes. Every piece is crafted on hypoallergenic brass and copper alloys free of nickel and lead. With our multi-layer micro gold plating, it resists tarnishing when kept away from direct perfume and moisture.",
            },
            {
                question: "Can I request live video inspection before dispatch?",
                answer: "Yes. Contact our WhatsApp concierge with your order ID, and our studio team will share high-resolution videos under natural lighting prior to dispatch.",
            },
            {
                question: "How do I care for my jewelry?",
                answer: "After each wear, wipe gently with a soft dry cloth to remove body oils. Always store in individual ziplock pouches inside an airtight container. Never spray perfumes directly on the jewellery.",
            },
        ],
    },
    stickyMobileBar: {
        enabled: true,
        showWhatsApp: true,
        showCart: true,
        whatsappMessagePreset: "Hello! I am browsing your store and would like to inquire about custom orders ✨",
    },
    vitrines: [
        {
            id: "latest-drop",
            title: "Latest Drop",
            filter: "all",
        },
        {
            id: "temple-classics",
            title: "Temple Classics",
            filter: "Temple",
        },
        {
            id: "bridal-kundan",
            title: "Bridal Suites",
            filter: "Bridal",
        },
    ],
    promoBanner: {
        enabled: true,
        code: "FESTIVE10",
        discount: "10% OFF",
        description: "FLAT 10% OFF ON ORDERS OVER ₹1,999",
    },
    socialAndContact: {
        instagram: "",
        whatsappPhone: "",
        supportEmail: "",
    },
    instagramFeed: {
        enabled: false,
        handle: "",
        heading: "atelier community & reel drops",
        posts: [],
    },
    branding: {
        logoType: "wordmark",
        wordmark: {
            text: "The Atelier",
            fontFamily: "Plus Jakarta Sans",
            fontSize: 28,
            letterSpacing: "-0.04em",
            textTransform: "none",
        },
        imageLogo: {
            url: "",
            alt: "The Atelier",
            desktopHeight: 36,
            mobileHeight: 26,
        },
    },
    theme: {
        preset: "royal_gold",
        colors: {
            primary: "#0A0A0A",
            secondary: "#2A2A2A",
            accent: "#C5A059",
            background: "#FFFFFF",
            surface: "#FAF8F5",
            border: "#EAE6E1",
        },
        sectionOverrides: {
            heroBg: "#000000",
            heroText: "#FFFFFF",
            announcementBg: "#0A0A0A",
            announcementText: "#FFFFFF",
            trustStripBg: "#FAF8F5",
            trustStripText: "#1A1A1A",
            vitrinesBg: "#FFFFFF",
            reviewsBg: "#FAF8F5",
            storyBg: "#FFFFFF",
            faqBg: "#FFFFFF",
        },
        typography: {
            headingFont: "Playfair Display",
            bodyFont: "Plus Jakarta Sans",
            accentFont: "Cormorant Garamond",
            fontEffect: "none",
        },
    },
    adminBinding: {
        boundAdminEmail: "",
        customDomain: "",
        storefrontStatus: "active",
        sslConfigured: false,
        storefrontName: "Boutique Storefront",
        boundAt: "2026-10-19T00:00:00.000Z",
    },
    niththigal: NITHTHIGAL_DEFAULTS,
};

const CORS_HEADERS = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, x-account-email",
};

export async function OPTIONS() {
    return NextResponse.json({}, { headers: CORS_HEADERS });
}

export async function GET(req: NextRequest) {
    try {
        // A public caller may only address a server-side allow-listed
        // storefront tenant (audit C-01). Anything else resolves to "" and no
        // tenant database is opened at all: the fallback client stays null and
        // the route answers with the built-in default content.
        const queryEmail = normalizeBindingEmail(
            req.nextUrl.searchParams.get("account_email") || req.headers.get("x-account-email") || ""
        );
        const publicTenant = resolvePublicStorefrontTenant(queryEmail);
        // One client per request, authenticated for the sanctioned tenant only.
        const client = publicTenant ? await createTenantClient(publicTenant) : null;

        const pb = new PocketBase(client?.baseUrl || getPocketBaseUrl());
        const authHeader = req.headers.get("authorization") || "";
        const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : authHeader.trim();
        
        let staffEmail = "";
        let staffAccountEmail = "";
        let isAuthorized = false;

        if (token) {
            try {
                pb.authStore.save(token, null);
                await pb.collection("users").authRefresh();
                isAuthorized = pb.authStore.isValid;
                staffEmail = pb.authStore.record?.email || pb.authStore.model?.email || "";
                staffAccountEmail = String(pb.authStore.record?.account_email || "").trim().toLowerCase();
            } catch {
                try {
                    pb.authStore.save(token, null);
                    await pb.collection("_superusers").authRefresh();
                    isAuthorized = pb.authStore.isValid;
                    staffEmail = pb.authStore.record?.email || pb.authStore.model?.email || "";
                    staffAccountEmail = String(pb.authStore.record?.account_email || "").trim().toLowerCase();
                } catch {
                    isAuthorized = false;
                }
            }
        }

        // W-13: an authenticated staff read must target the tenant row (the
        // same row the save writes), not the editor's personal email.
        const targetEmail = (isAuthorized && staffAccountEmail)
            ? staffAccountEmail
            : (normalizeBindingEmail(staffEmail) || publicTenant);

        let record = null;
        const readPb = isAuthorized ? pb : client;

        // Only the scoped row is readable. An unscoped `key = "storefront_content"`
        // fallback returns another tenant's CMS (A-08 / SF-05).
        if (readPb && targetEmail) {
            try {
                record = await readPb.collection("store_settings").getFirstListItem(
                    `key="${PB_KEY}" && account_email="${sanitizeFilter(targetEmail)}"`
                );
            } catch {}
        }

        let content = DEFAULT_CONTENT;
        if (record && record.value) {
            const parsed = typeof record.value === "string" ? JSON.parse(record.value) : record.value;
            content = {
                ...DEFAULT_CONTENT,
                ...parsed,
                // Section editors save partial blocks; merge them over the
                // defaults so an omitted nested field never blanks the page.
                niththigal: mergeNiththigal(NITHTHIGAL_DEFAULTS, parsed.niththigal),
            };
        }

        // Pentest M-01 remediation: Do not disclose operator internal bindings to unauthorized public callers
        if (!isAuthorized) {
            const sanitized = { ...content };
            delete (sanitized as Record<string, unknown>).adminBinding;
            return NextResponse.json(sanitized, { headers: CORS_HEADERS });
        }

        return NextResponse.json(content, { headers: CORS_HEADERS });
    } catch (err: unknown) {
        console.error("Failed to read storefront content:", err);
        return NextResponse.json(DEFAULT_CONTENT, { headers: CORS_HEADERS });
    }
}

export async function POST(req: Request) {
    try {
        const authHeader = req.headers.get("authorization") || "";
        const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : authHeader.trim();

        if (!token) {
            return NextResponse.json(
                { success: false, error: "Unauthorized: Valid staff authentication token is required." },
                { status: 401, headers: CORS_HEADERS }
            );
        }

        const body = await req.json();
        const hintEmail = (
            body?.adminBinding?.boundAdminEmail ||
            body?.account_email ||
            req.headers.get("x-account-email") ||
            ""
        ).trim().toLowerCase();

        // One client per request; the staff token is verified on its own
        // instance so it cannot replace the tenant session.
        const client = await createTenantClient(hintEmail || undefined);

        const pb = new PocketBase(client?.baseUrl || getPocketBaseUrl());
        let staffEmail = "";
        let isAuthorized = false;

        try {
            pb.authStore.save(token, null);
            await pb.collection("users").authRefresh();
            isAuthorized = pb.authStore.isValid;
            staffEmail = pb.authStore.record?.email || pb.authStore.model?.email || "";
        } catch {
            try {
                pb.authStore.save(token, null);
                await pb.collection("_superusers").authRefresh();
                isAuthorized = pb.authStore.isValid;
                staffEmail = pb.authStore.record?.email || pb.authStore.model?.email || "";
            } catch {
                isAuthorized = false;
            }
        }

        if (!isAuthorized || !staffEmail) {
            return NextResponse.json(
                { success: false, error: "Unauthorized: Invalid or expired staff authentication token." },
                { status: 401, headers: CORS_HEADERS }
            );
        }

        // Writing storefront content is a settings change, not a read: require
        // the capability instead of accepting any valid staff token.
        const staffSession = {
            ok: true,
            status: 200,
            email: staffEmail,
            // hasCapability short-circuits without a tenant scope (audit SK-10):
            // without it every non-superuser save was rejected with 403.
            accountEmail: String(pb.authStore.record?.account_email || staffEmail).trim().toLowerCase(),
            userId: pb.authStore.record?.id,
            isSuperuser: Boolean(pb.authStore.isSuperuser),
            client: pb,
        };
        if (!(await hasCapability(staffSession, "settings", "update"))) {
            return NextResponse.json(
                { success: false, error: "Your role cannot change storefront content." },
                { status: 403, headers: CORS_HEADERS }
            );
        }

        // W-13: scope the content row to the tenant owner, not the editor's
        // personal login. A manager with settings:update must edit the store's
        // row or the public site (which reads under the owner) never sees it.
        const tenant = staffSession.accountEmail;

        // PocketBase reserves this key for superuser writes. Reuse the server
        // client for the database that verified the staff token.
        const publisher = staffSession.isSuperuser ? pb : client;
        if (!publisher.authStore.isValid || !publisher.authStore.isSuperuser) {
            return NextResponse.json(
                { success: false, error: "Storefront publishing is unavailable." },
                { status: 503, headers: CORS_HEADERS }
            );
        }

        // Load existing tenant content from PocketBase
        let existingRecord = null;
        try {
            existingRecord = await publisher.collection("store_settings").getFirstListItem(
                `key="${PB_KEY}" && account_email="${sanitizeFilter(tenant)}"`
            );
        } catch {}

        let current = DEFAULT_CONTENT;
        if (existingRecord && existingRecord.value) {
            try {
                current = typeof existingRecord.value === "string" ? JSON.parse(existingRecord.value) : existingRecord.value;
            } catch {}
        }

        const safeAdminBinding = {
            ...(current.adminBinding || {}),
            ...(body.adminBinding || {}),
            // W-13: the public resolver follows this binding, so it must name
            // the tenant owner — not whichever staff account saved the content.
            boundAdminEmail: tenant,
        };

        const merged = {
            ...current,
            ...body,
            announcement: { ...current.announcement, ...(body.announcement || {}) },
            hero: { ...current.hero, ...(body.hero || {}) },
            layoutSections: Array.isArray(body.layoutSections) ? body.layoutSections : current.layoutSections,
            trustStrip: { ...current.trustStrip, ...(body.trustStrip || {}) },
            merchandising: { ...current.merchandising, ...(body.merchandising || {}) },
            reviews: { ...current.reviews, ...(body.reviews || {}) },
            brandStory: { ...current.brandStory, ...(body.brandStory || {}) },
            faq: { ...current.faq, ...(body.faq || {}) },
            stickyMobileBar: { ...current.stickyMobileBar, ...(body.stickyMobileBar || {}) },
            promoBanner: { ...current.promoBanner, ...(body.promoBanner || {}) },
            socialAndContact: { ...current.socialAndContact, ...(body.socialAndContact || {}) },
            vitrines: Array.isArray(body.vitrines) ? body.vitrines : current.vitrines,
            niththigal: mergeNiththigal(
                mergeNiththigal(NITHTHIGAL_DEFAULTS, current.niththigal),
                body.niththigal
            ),
            adminBinding: safeAdminBinding,
        };

        if (existingRecord) {
            // The owner was set at create time and the lookup is tenant scoped.
            await publisher.collection("store_settings").update(existingRecord.id, {
                value: merged,
                category: "storefront_content",
            });
        } else {
            await publisher.collection("store_settings").create({
                key: PB_KEY,
                value: merged,
                account_email: tenant,
                category: "storefront_content",
            });
        }

        return NextResponse.json({ success: true, data: merged }, { headers: CORS_HEADERS });
    } catch (err: unknown) {
        const errorMsg = err instanceof Error ? err.message : String(err);
        console.error("Failed to save storefront content:", err);
        return NextResponse.json({ success: false, error: errorMsg }, { status: 500, headers: CORS_HEADERS });
    }
}
