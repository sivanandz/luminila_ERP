/**
 * Campaign Conversion & Revenue Attribution Engine
 * Tracks WhatsApp marketing campaigns, 7-day multi-touch order attribution, funnel analytics, and ROI.
 */

import { pb, ensureAuth, getCurrentTenantEmail, getTenantStorageKey, sanitizeFilter } from "./pocketbase";
import { normalizeE164 } from "./whatsapp-crm";
import { pbBound } from "./analytics-v2/range";

export const ATTRIBUTION_WINDOW_DAYS = 7;
const CAMPAIGNS_COLLECTION = "whatsapp_campaigns";
const getStorageKey = () => getTenantStorageKey("luminila_marketing_campaigns_v1");

export type CampaignCategory =
    | "promotional"
    | "flash_drop"
    | "lifecycle"
    | "vip_concierge"
    | "clearance";

export interface MarketingCampaign {
    id: string;
    title: string;
    category: CampaignCategory;
    promo_code?: string;
    discount_percent?: number;
    target_segment: string;
    status: "draft" | "active" | "completed" | "paused";
    created_at: string;
    scheduled_at?: string;
    completed_at?: string;
    // Funnel Performance Metrics
    total_recipients: number;
    sent_count: number;
    delivered_count: number;
    read_count: number;
    replied_count: number;
    orders_converted: number;
    attributed_revenue: number;
    account_email?: string;
    notes?: string;
}

export interface FunnelStage {
    label: string;
    count: number;
    percentage: number;
    color: string;
}

export interface CampaignAnalyticsOverview {
    totalCampaigns: number;
    activeCampaigns: number;
    totalSent: number;
    totalDelivered: number;
    totalRead: number;
    totalOrders: number;
    totalRevenue: number;
    overallDeliveryRate: number;
    overallReadRate: number;
    overallConversionRate: number;
    funnel: FunnelStage[];
    campaigns: MarketingCampaign[];
}

// In-memory / LocalStorage cache fallback
let memoryCampaigns: MarketingCampaign[] = [];
// Switching accounts in one browser session must not reuse the previous
// tenant's campaign cache (CRM-19).
let memoryCampaignsTenant = "";

function ensureCampaignTenant(): void {
    const tenant = getCurrentTenantEmail();
    if (tenant !== memoryCampaignsTenant) {
        memoryCampaignsTenant = tenant;
        memoryCampaigns = [];
    }
}

function persistLocalCampaigns(campaigns: MarketingCampaign[]) {
    memoryCampaigns = [...campaigns];
    if (typeof window !== "undefined") {
        try {
            localStorage.setItem(getStorageKey(), JSON.stringify(campaigns));
        } catch {
            // ignore
        }
    }
}

/**
 * Fetch all marketing campaigns with live metrics
 */
export async function getMarketingCampaigns(): Promise<MarketingCampaign[]> {
    ensureAuth();
    ensureCampaignTenant();
    const userEmail = getCurrentTenantEmail();
    const storageKey = getStorageKey();

    try {
        // Attempt to fetch from PocketBase collection
        const records = await pb.collection(CAMPAIGNS_COLLECTION).getFullList<MarketingCampaign>({
            filter: `account_email = "${sanitizeFilter(userEmail)}"`,
            sort: "-created",
        });
        if (records.length > 0) {
            // FIN-1: map the stored select back onto the app's status names.
            const mapped = records.map((record) => ({
                ...record,
                status: fromPbStatus(String((record as { status?: string }).status || "")),
                title: String((record as { title?: string }).title || (record as { name?: string }).name || "Campaign"),
            }));
            persistLocalCampaigns(mapped);
            return mapped;
        }
    } catch (error) {
        // Only a missing collection may fall back to the local cache; an
        // outage/permission failure must not masquerade as an empty store and
        // resurface stale localStorage rows (ENG-10).
        if ((error as { status?: number } | null)?.status !== 404) {
            console.error("[campaigns] campaign fetch failed:", error);
            throw error;
        }
    }

    if (typeof window !== "undefined") {
        try {
            const cached = localStorage.getItem(storageKey);
            if (cached) {
                const parsed = JSON.parse(cached);
                if (Array.isArray(parsed)) {
                    memoryCampaigns = parsed;
                    return parsed;
                }
            }
        } catch {
            // ignore
        }
    }

    return memoryCampaigns;
}

/**
 * FIN-1: the PocketBase select is draft/running/completed/cancelled; the app
 * model uses active/paused. Map at the write and read boundaries.
 */
function toPbStatus(status: MarketingCampaign["status"]): string {
    if (status === "active") return "running";
    if (status === "paused") return "cancelled";
    return status;
}

function fromPbStatus(status?: string): MarketingCampaign["status"] {
    if (status === "running") return "active";
    if (status === "cancelled") return "paused";
    if (status === "completed") return "completed";
    return "draft";
}

/**
 * Create a new campaign entry
 */
export async function createMarketingCampaign(
    campaign: Omit<MarketingCampaign, "id" | "created_at" | "sent_count" | "delivered_count" | "read_count" | "replied_count" | "orders_converted" | "attributed_revenue">
): Promise<MarketingCampaign> {
    ensureAuth();
    const userEmail = getCurrentTenantEmail();
    const newRecord: MarketingCampaign = {
        ...campaign,
        id: `cmp_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
        created_at: new Date().toISOString(),
        sent_count: 0,
        delivered_count: 0,
        read_count: 0,
        replied_count: 0,
        orders_converted: 0,
        attributed_revenue: 0,
        account_email: userEmail,
    };

    try {
        // PocketBase ids are server-generated 15-char strings; sending a custom
        // `cmp_…` id fails validation and silently dropped the campaign to the
        // local cache (CRM-11).
        const { id: _clientId, created_at: _clientCreatedAt, ...rest } = newRecord;
        const payload = {
            ...rest,
            // FIN-1: `name` is required and the local status names are not in the select.
            name: rest.title || "Campaign",
            status: toPbStatus(rest.status),
        };
        const pbRecord = await pb.collection(CAMPAIGNS_COLLECTION).create(payload);
        newRecord.id = pbRecord.id;
        newRecord.created_at = String(pbRecord.created || newRecord.created_at);
    } catch (error) {
        // A missing collection is the only case where a local-only campaign is
        // acceptable; any other failure must be surfaced (ENG-10).
        if ((error as { status?: number } | null)?.status !== 404) {
            console.error("[campaigns] campaign create failed:", error);
            throw error;
        }
    }

    const updated = [newRecord, ...memoryCampaigns];
    persistLocalCampaigns(updated);
    return newRecord;
}

/**
 * Persist the number of recipients the broadcast engine actually queued.
 * Without this the campaign list reported 0 recipients forever (CRM-11).
 */
export async function updateCampaignQueueCounts(
    campaignId: string,
    totalRecipients: number
): Promise<void> {
    ensureCampaignTenant();
    const updated = memoryCampaigns.map((campaign) =>
        campaign.id === campaignId
            ? { ...campaign, total_recipients: totalRecipients }
            : campaign
    );
    persistLocalCampaigns(updated);
    if (!campaignId.startsWith("cmp_")) {
        try {
            await pb.collection(CAMPAIGNS_COLLECTION).update(campaignId, {
                total_recipients: totalRecipients,
            });
        } catch (error) {
            // The recipient count is reporting data, not order data: log it and
            // let the caller decide whether the broadcast should fail (ENG-11).
            console.error("[campaigns] recipient count update failed:", error);
            throw error;
        }
    }
}

/**
 * Attribute an order to campaigns using Hybrid Attribution
 * 1. Checks campaign promo code match
 * 2. Checks recipient phone dispatch within 7-day rolling window
 */
export async function attributeOrderToCampaign(order: {
    id: string;
    customerPhone?: string;
    total: number;
    promoCode?: string;
    created?: string;
}): Promise<{ attributed: boolean; campaignId?: string; campaignTitle?: string }> {
    if (!order.total || order.total <= 0) return { attributed: false };

    const campaigns = await getMarketingCampaigns();
    const orderPhone = order.customerPhone ? normalizeE164(order.customerPhone) : "";
    const orderDate = order.created ? new Date(order.created) : new Date();

    // 1. Direct Promo Code Match
    if (order.promoCode) {
        const matched = campaigns.find(
            (c) => c.promo_code && c.promo_code.trim().toUpperCase() === order.promoCode?.trim().toUpperCase()
        );
        if (matched) {
            await recordCampaignConversion(matched.id, order.total);
            return { attributed: true, campaignId: matched.id, campaignTitle: matched.title };
        }
    }

    // 2. 7-Day Window Phone Attribution Match
    if (orderPhone) {
        const windowStart = new Date(orderDate.getTime() - ATTRIBUTION_WINDOW_DAYS * 86400000);

        // Attribute on an actual dispatch inside the 7-day window, not on the
        // campaign row's creation date (W-10): a queued/failed message must not
        // count, and an old campaign that sent yesterday still attributes.
        for (const c of campaigns) {
            try {
                const hit = await pb.collection("broadcast_messages").getFirstListItem(
                    `campaign="${sanitizeFilter(c.title)}" && recipient_phone~"${orderPhone.slice(-10)}"` +
                    // AN-02: PB compares datetime bounds as strings, so a T-format
                    // bound silently excludes same-date boundary rows — both of
                    // this window's edges would misfire (a dispatch lost on the
                    // start date; a post-purchase dispatch wrongly counted).
                    ` && status="sent" && sent_at >= "${pbBound(windowStart.toISOString())}"` +
                    ` && sent_at <= "${pbBound(orderDate.toISOString())}"` +
                    ` && account_email="${sanitizeFilter(getCurrentTenantEmail())}"`
                );
                if (hit) {
                    await recordCampaignConversion(c.id, order.total);
                    return { attributed: true, campaignId: c.id, campaignTitle: c.title };
                }
            } catch (error) {
                // A 404 is "this campaign never dispatched to this phone in the window".
                // Anything else (outage, permission, bad filter) must not be
                // mistaken for "not attributed" (ENG-13).
                if ((error as { status?: number } | null)?.status !== 404) {
                    console.error("[campaigns] recipient lookup failed:", error);
                    throw error;
                }
            }
        }
    }

    return { attributed: false };
}

/**
 * Increment attributed conversions and revenue for a campaign.
 *
 * Uses PocketBase's atomic `+` operator: the previous read-modify-write lost
 * increments whenever two attributed orders settled concurrently (ENG-6).
 */
export async function recordCampaignConversion(campaignId: string, orderRevenue: number): Promise<void> {
    const revenue = Number(orderRevenue);
    if (!Number.isFinite(revenue) || revenue < 0) {
        throw new Error("Campaign conversion requires a finite, non-negative order revenue.");
    }

    const campaigns = await getMarketingCampaigns();
    const target = campaigns.find((c) => c.id === campaignId);
    if (!target) return;

    // Local-only campaigns (`cmp_…`) never reached PocketBase; keep their cache
    // counters consistent with the same rules.
    if (campaignId.startsWith("cmp_")) {
        target.orders_converted = (target.orders_converted || 0) + 1;
        target.attributed_revenue = (target.attributed_revenue || 0) + revenue;
        persistLocalCampaigns(campaigns);
        return;
    }

    try {
        await pb.collection(CAMPAIGNS_COLLECTION).update(campaignId, {
            "orders_converted+": 1,
            "attributed_revenue+": revenue,
        });
    } catch (error) {
        // Do not increment the local cache when the server rejected the write:
        // that was the source of permanent analytics drift (ENG-11).
        console.error("[campaigns] conversion increment failed; analytics are behind:", error);
        throw error;
    }

    target.orders_converted = (target.orders_converted || 0) + 1;
    target.attributed_revenue = (target.attributed_revenue || 0) + revenue;
    persistLocalCampaigns(campaigns);
}

/**
 * Aggregate Campaign Analytics Overview
 */
export async function getCampaignAnalyticsOverview(): Promise<CampaignAnalyticsOverview> {
    const campaigns = await getMarketingCampaigns();

    const totalCampaigns = campaigns.length;
    const activeCampaigns = campaigns.filter((c) => c.status === "active").length;

    const totalSent = campaigns.reduce((acc, c) => acc + (c.sent_count || 0), 0);
    const totalDelivered = campaigns.reduce((acc, c) => acc + (c.delivered_count || 0), 0);
    const totalRead = campaigns.reduce((acc, c) => acc + (c.read_count || 0), 0);
    const totalOrders = campaigns.reduce((acc, c) => acc + (c.orders_converted || 0), 0);
    const totalRevenue = campaigns.reduce((acc, c) => acc + (c.attributed_revenue || 0), 0);

    const overallDeliveryRate = totalSent > 0 ? Math.round((totalDelivered / totalSent) * 100) : 0;
    const overallReadRate = totalDelivered > 0 ? Math.round((totalRead / totalDelivered) * 100) : 0;
    const overallConversionRate = totalSent > 0 ? Math.round((totalOrders / totalSent) * 100 * 10) / 10 : 0;

    const funnel: FunnelStage[] = [
        {
            label: "Sent",
            count: totalSent,
            percentage: 100,
            color: "bg-primary",
        },
        {
            label: "Delivered",
            count: totalDelivered,
            percentage: totalSent > 0 ? Math.round((totalDelivered / totalSent) * 100) : 0,
            color: "bg-blue-500",
        },
        {
            label: "Read",
            count: totalRead,
            percentage: totalSent > 0 ? Math.round((totalRead / totalSent) * 100) : 0,
            color: "bg-emerald-500",
        },
        {
            label: "Replied",
            count: campaigns.reduce((acc, c) => acc + (c.replied_count || 0), 0),
            percentage: totalSent > 0 ? Math.round((campaigns.reduce((acc, c) => acc + (c.replied_count || 0), 0) / totalSent) * 100) : 0,
            color: "bg-purple-500",
        },
        {
            label: "Ordered (7d Attribution)",
            count: totalOrders,
            percentage: totalSent > 0 ? Math.round((totalOrders / totalSent) * 100 * 10) / 10 : 0,
            color: "bg-amber-500",
        },
    ];

    return {
        totalCampaigns,
        activeCampaigns,
        totalSent,
        totalDelivered,
        totalRead,
        totalOrders,
        totalRevenue,
        overallDeliveryRate,
        overallReadRate,
        overallConversionRate,
        funnel,
        campaigns,
    };
}
