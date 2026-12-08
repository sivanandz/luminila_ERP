/**
 * Automated Milestone & Customer Lifecycle Campaign Engine
 * Detects birthdays, wedding anniversaries, lapsed VIPs, and post-purchase followups,
 * and queues personalized messages into the staggered WhatsApp broadcast queue.
 */

import { pb, getCurrentTenantEmail, getTenantStorageKey, sanitizeFilter } from "./pocketbase";
import { pbBound } from "./analytics-v2/range";
import { Customer } from "./customers";
import { computeRFMAnalysis, getDaysUntilMilestone } from "./crm-rfm";
import { getHumanizedJitterDelayMs } from "./whatsapp-broadcast";
import { isWhatsAppOptedOut } from "./whatsapp-crm";
import { getConsentState } from "./consent-ledger";

export type LifecycleFlowId =
    | "birthday_reward"
    | "anniversary_gift"
    | "lapsed_vip_winback"
    | "post_delivery_review";

export interface LifecycleFlowConfig {
    id: LifecycleFlowId;
    name: string;
    description: string;
    enabled: boolean;
    triggerDaysOffset: number; // e.g. 3 days before birthday, 5 days after delivery
    promoCode: string;
    template: string;
    lastRunAt?: string;
    totalSentCount: number;
}

const getLifecycleStorageKey = () => getTenantStorageKey("luminila_crm_lifecycle_configs_v1");

export const DEFAULT_LIFECYCLE_FLOWS: LifecycleFlowConfig[] = [
    {
        id: "birthday_reward",
        name: "Birthday Celebration Voucher",
        description: "Sent 3 days before customer's birthday with a personalized birthday discount voucher.",
        enabled: true,
        triggerDaysOffset: 3,
        promoCode: "BDAY1000",
        template:
            "Dear {{customer_name}}, ✨ Wishing you a wonderful birthday in advance! Celebrate your special day with an exclusive gift voucher (Code: BDAY1000) on your favorite jewelry pieces. Valid for 7 days at our showroom or online.",
        totalSentCount: 0,
    },
    {
        id: "anniversary_gift",
        name: "Wedding Anniversary Concierge",
        description: "Sent 3 days before anniversary with a couple's jewelry curation and discount perk.",
        enabled: true,
        triggerDaysOffset: 3,
        promoCode: "ANNIV7",
        template:
            "Dear {{customer_name}}, 💍 Happy Wedding Anniversary! May your bond shine as brilliantly as fine jewelry. Enjoy a complimentary jewelry polishing service + 7% off your anniversary gift using code ANNIV7.",
        totalSentCount: 0,
    },
    {
        id: "lapsed_vip_winback",
        name: "Lapsed VIP Concierge Win-Back",
        description: "Automatically sent when a VIP or champion has not made a purchase in 60 days.",
        enabled: true,
        triggerDaysOffset: 60,
        promoCode: "VIPRENEW",
        template:
            "Hello {{customer_name}}, we've missed your visit! As one of our cherished VIP patrons, we've reserved an exclusive 10% private voucher (Code: VIPRENEW) on our latest handcrafted necklace and ring collections.",
        totalSentCount: 0,
    },
    {
        id: "post_delivery_review",
        name: "Post-Purchase Care & Review Request",
        description: "Sent 5 days after order delivery with jewelry maintenance advice and feedback request.",
        enabled: true,
        triggerDaysOffset: 5,
        promoCode: "CARE50",
        template:
            "Hello {{customer_name}}, we hope you love your jewelry! To keep your pieces shining for decades, store them in a velvet pouch away from moisture. Reply with any styling questions, or rate your experience for 50 bonus loyalty points!",
        totalSentCount: 0,
    },
];

let cachedFlowConfigs: LifecycleFlowConfig[] = [...DEFAULT_LIFECYCLE_FLOWS];
// Configuration is per tenant; switching accounts must not carry the previous
// tenant's toggles/templates into this session (CRM-19).
let cachedFlowConfigsTenant = "";

function ensureFlowTenant(): void {
    const tenant = getCurrentTenantEmail();
    if (tenant === cachedFlowConfigsTenant) return;
    cachedFlowConfigsTenant = tenant;
    cachedFlowConfigs = [...DEFAULT_LIFECYCLE_FLOWS];
    if (typeof window !== "undefined") {
        try {
            const stored = localStorage.getItem(getLifecycleStorageKey());
            if (stored) {
                const parsed = JSON.parse(stored);
                if (Array.isArray(parsed) && parsed.length > 0) cachedFlowConfigs = parsed;
            }
        } catch {
            // ignore
        }
    }
}

function persistFlowConfigs(configs: LifecycleFlowConfig[]) {
    cachedFlowConfigs = [...configs];
    if (typeof window !== "undefined") {
        try {
            localStorage.setItem(getLifecycleStorageKey(), JSON.stringify(configs));
        } catch {
            // ignore
        }
    }
}

export function getLifecycleConfigs(): LifecycleFlowConfig[] {
    ensureFlowTenant();
    if (typeof window !== "undefined") {
        try {
            const stored = localStorage.getItem(getLifecycleStorageKey());
            if (stored) {
                const parsed = JSON.parse(stored);
                if (Array.isArray(parsed) && parsed.length > 0) {
                    cachedFlowConfigs = parsed;
                    return [...cachedFlowConfigs];
                }
            }
        } catch {
            // ignore
        }
    }
    return [...DEFAULT_LIFECYCLE_FLOWS];
}

export function updateLifecycleConfig(
    flowId: LifecycleFlowId,
    patch: Partial<LifecycleFlowConfig>
): LifecycleFlowConfig[] {
    // Refresh the tenant's configs before writing: the cached array may still
    // belong to the previous account after a tenant switch (CUS-13).
    ensureFlowTenant();
    const updated = cachedFlowConfigs.map((flow) =>
        flow.id === flowId ? { ...flow, ...patch } : flow
    );
    persistFlowConfigs(updated);
    return updated;
}

export interface EligibleRecipient {
    customer: Customer;
    reason: string;
    daysDelta: number;
    phone: string;
    personalizedMessage: string;
}

/**
 * Identify all customers eligible for an automated lifecycle flow today
 */
export async function getEligibleRecipientsForFlow(
    flowId: LifecycleFlowId
): Promise<EligibleRecipient[]> {
    ensureFlowTenant();
    const flow = cachedFlowConfigs.find((f) => f.id === flowId);
    if (!flow) return [];

    const { customers } = await computeRFMAnalysis();
    const results: EligibleRecipient[] = [];
    const tenant = getCurrentTenantEmail();

    // A post-delivery review is triggered by a delivered order, not by an RFM
    // cohort. Preload the phones with a delivery inside the flow's window so
    // the branch below can match them without an N+1 query (CRM-13).
    let deliveredPhones = new Set<string>();
    if (flowId === "post_delivery_review") {
        const since = pbBound(new Date(
            Date.now() - Math.max(1, flow.triggerDaysOffset) * 24 * 60 * 60 * 1000
        ).toISOString());
        const delivered = await pb
            .collection("sales_orders")
            .getFullList<{ customer_phone?: string }>({
                filter: `status="delivered" && account_email="${sanitizeFilter(tenant)}" && updated>="${since}"`,
                fields: "customer_phone",
            })
            .catch(() => []);
        deliveredPhones = new Set(
            delivered
                .map((order) => String(order.customer_phone || "").replace(/\D/g, "").slice(-10))
                .filter(Boolean)
        );
    }

    for (const c of customers) {
        if (!c.phone || (c.opt_in_marketing === false)) continue;

        let isEligible = false;
        let reason = "";
        let daysDelta = 0;

        const legacyDates = c as { birthday_date?: string; anniversary_date?: string };

        if (flowId === "birthday_reward") {
            const days = getDaysUntilMilestone(c.date_of_birth || legacyDates.birthday_date);
            if (days >= 0 && days <= flow.triggerDaysOffset) {
                isEligible = true;
                daysDelta = days;
                reason = days === 0 ? "Birthday is TODAY!" : `Birthday in ${days} days`;
            }
        } else if (flowId === "anniversary_gift") {
            const days = getDaysUntilMilestone(c.anniversary || legacyDates.anniversary_date);
            if (days >= 0 && days <= flow.triggerDaysOffset) {
                isEligible = true;
                daysDelta = days;
                reason = days === 0 ? "Anniversary is TODAY!" : `Anniversary in ${days} days`;
            }
        } else if (flowId === "lapsed_vip_winback") {
            if ((c.segment === "champions" || c.segment === "at_risk") && c.recencyDays >= flow.triggerDaysOffset) {
                isEligible = true;
                daysDelta = c.recencyDays;
                reason = `Last purchase was ${c.recencyDays} days ago`;
            }
        } else if (flowId === "post_delivery_review") {
            const phone10 = c.phone.replace(/\D/g, "").slice(-10);
            if (phone10 && deliveredPhones.has(phone10)) {
                isEligible = true;
                daysDelta = 0;
                reason = "Order delivered recently";
            }
        }

        if (isEligible) {
            // Respect explicit opt-outs in the WhatsApp ledger, DPDP consent
            // ledger, or customer profile flag while allowing CRM-created
            // customers without an explicit withdrawal event.
            if (await isWhatsAppOptedOut(c.phone)) continue;
            const consent = await getConsentState(pb, { customerId: c.id, phone: c.phone });
            if (consent.marketing === false || (c as unknown as { opt_in_marketing?: boolean }).opt_in_marketing === false) {
                continue;
            }
            const msg = flow.template
                .replace(/\{\{customer_name\}\}/gi, c.name || "Valued Customer")
                .replace(/\{\{first_name\}\}/gi, (c.name || "Customer").split(" ")[0])
                .replace(/\{\{loyalty_points\}\}/gi, String(c.loyalty_points || 0))
                .replace(/\{\{promo_code\}\}/gi, flow.promoCode);

            results.push({
                customer: c,
                reason,
                daysDelta,
                phone: c.phone,
                personalizedMessage: msg,
            });
        }
    }

    return results;
}

/**
 * Scan all enabled lifecycle flows and queue personalized messages into the staggered queue
 */
export async function scanAndDispatchLifecycleTriggers(): Promise<{
    flowsEvaluated: number;
    queuedCount: number;
    skippedCount: number;
}> {
    let queuedCount = 0;
    let skippedCount = 0;

    ensureFlowTenant();
    const enabledFlows = cachedFlowConfigs.filter((f) => f.enabled);
    const tenant = getCurrentTenantEmail();
    // Birthday and anniversary flows must be allowed to fire again next year,
    // so the duplicate window is 30 days, not "ever" (CRM-09).
    const dedupeSince = pbBound(new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString());

    for (const flow of enabledFlows) {
        const recipients = await getEligibleRecipientsForFlow(flow.id);
        let slotOffset = 0;
        // Per-flow counter: accumulating into the outer variable added every
        // previous flow's sends to this flow's total (CRM-14).
        let flowQueuedCount = 0;

        for (const r of recipients) {
            // Verify opt-out
            if (await isWhatsAppOptedOut(r.phone)) {
                skippedCount++;
                continue;
            }

            // Check if already sent recently to prevent duplicate notifications
            const campaignTag = `Lifecycle: ${flow.name}`;
            try {
                const recent = await pb.collection("broadcast_messages").getFirstListItem(
                    `campaign="${sanitizeFilter(campaignTag)}" && recipient_phone~"${sanitizeFilter(r.phone.slice(-10))}"` +
                    ` && account_email="${sanitizeFilter(tenant)}" && created>="${dedupeSince}"`
                );
                if (recent) {
                    skippedCount++;
                    continue;
                }
            } catch {
                // Not sent recently
            }

            // Queue message with staggered humanized jitter
            slotOffset += getHumanizedJitterDelayMs();
            try {
                await pb.collection("broadcast_messages").create({
                    account_email: tenant,
                    campaign: campaignTag,
                    customer: r.customer.id,
                    recipient_phone: r.phone,
                    body: r.personalizedMessage + "\n\n_Reply STOP to opt out._",
                    status: "queued",
                    scheduled_at: new Date(Date.now() + slotOffset).toISOString(),
                    created_by: "system_lifecycle_automation",
                });
                queuedCount++;
                flowQueuedCount++;
            } catch (err) {
                console.warn("[lifecycle-trigger] Failed to queue entry:", err);
            }
        }

        // Update flow stats
        flow.lastRunAt = new Date().toISOString();
        flow.totalSentCount = (flow.totalSentCount || 0) + flowQueuedCount;
    }

    persistFlowConfigs(cachedFlowConfigs);
    return {
        flowsEvaluated: enabledFlows.length,
        queuedCount,
        skippedCount,
    };
}

/**
 * Dispatch specifically reviewed and edited recipient messages into the anti-ban queue
 */
export async function dispatchCustomRecipientsMessages(
    flowId: LifecycleFlowId,
    recipients: { customerId: string; phone: string; message: string }[]
): Promise<{ queuedCount: number; skippedCount: number }> {
    let queuedCount = 0;
    let skippedCount = 0;
    let slotOffset = 0;

    // Tenant refresh before reading the module-level config cache (CUS-12).
    ensureFlowTenant();
    const flow = cachedFlowConfigs.find((f) => f.id === flowId);
    const campaignTag = flow ? `Lifecycle: ${flow.name}` : `Lifecycle: Custom Trigger`;
    const tenant = getCurrentTenantEmail();
    const dedupeSince = pbBound(new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString());

    for (const r of recipients) {
        if (!r.phone || !r.message.trim()) {
            skippedCount++;
            continue;
        }

        if (await isWhatsAppOptedOut(r.phone)) {
            skippedCount++;
            continue;
        }

        // 30-day per-campaign dedupe (same guard as the automatic flow path)
        // and the tenant stamp without which the row is invisible to scoped
        // queue reads and bypasses the daily quota (audit N-D2/CRM-09).
        try {
            const recent = await pb.collection("broadcast_messages").getFirstListItem(
                `campaign="${sanitizeFilter(campaignTag)}" && recipient_phone~"${sanitizeFilter(r.phone.slice(-10))}"` +
                (tenant ? ` && account_email="${sanitizeFilter(tenant)}"` : '') +
                ` && created>="${dedupeSince}"`
            );
            if (recent) {
                skippedCount++;
                continue;
            }
        } catch {
            // Not sent recently
        }

        slotOffset += getHumanizedJitterDelayMs();
        try {
            await pb.collection("broadcast_messages").create({
                account_email: tenant,
                campaign: campaignTag,
                customer: r.customerId,
                recipient_phone: r.phone,
                body: r.message.trim() + "\n\n_Reply STOP to opt out._",
                status: "queued",
                scheduled_at: new Date(Date.now() + slotOffset).toISOString(),
                created_by: "reviewed_lifecycle_dispatch",
            });
            queuedCount++;
        } catch (err) {
            console.warn("[lifecycle-trigger] Failed to queue entry:", err);
            skippedCount++;
        }
    }

    if (flow && queuedCount > 0) {
        flow.lastRunAt = new Date().toISOString();
        flow.totalSentCount = (flow.totalSentCount || 0) + queuedCount;
        persistFlowConfigs(cachedFlowConfigs);
    }

    return { queuedCount, skippedCount };
}
