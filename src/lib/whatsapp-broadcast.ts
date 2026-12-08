/**
 * Smart Staggered Broadcast Queue (spec §11 — Marketing Campaigns & Anti-Ban Safeguards)
 *
 * Engineering rules enforced by this engine:
 *  1. Humanized jitter — every queued message gets a randomized 8–22s dispatch slot.
 *  2. Personalized merge tags — {{customer_name}}, {{first_name}}, {{loyalty_points}}, {{tier}}, {{total_spent}}.
 *  3. Audience segmentation — opted-in cohorts only (loyalty tier / point balance / wholesale / all).
 *  4. Daily volume quota — hard stop at 150 marketing messages per day;
 *     transactional receipts and customer-initiated replies are unaffected.
 *  5. Opt-out compliance — `whatsapp_opt_outs` registry + customer profile flag; "STOP" replies auto-register.
 *
 * The queue drains via `processBroadcastQueue()`, which sends due messages one at a
 * time and re-schedules the rest — call it on an interval from a long-lived surface.
 */

import { pb, accountScopeEmail, sanitizeFilter } from './pocketbase';
import { pbBound } from './analytics-v2/range';
import { whatsappManager } from './whatsapp';
import {
    normalizeE164,
    isWhatsAppOptedOut,
    withTenantFilter,
    tenantScopeEmail,
} from './whatsapp-crm';

export const DAILY_MARKETING_QUOTA = 150;
export const JITTER_MIN_MS = 8_000;
export const JITTER_MAX_MS = 22_000;

export type AudienceSegment =
    | 'all_active'
    | 'vip_tiers'
    | 'points_over_500'
    | 'wholesale';

export interface BroadcastAudienceMember {
    id: string;
    name: string;
    phone: string;
    loyalty_points: number;
    total_spent: number;
    customer_type: string;
}

export interface CampaignQueueResult {
    campaign: string;
    queued: number;
    skippedOptOut: number;
    skippedNoPhone: number;
    /** Recipients already queued in this campaign run (WA-11). */
    skippedDuplicate: number;
}

interface CustomerRow {
    id: string;
    name: string;
    phone?: string;
    loyalty_points?: number;
    total_spent?: number;
    customer_type?: string;
    whatsapp_opt_out?: boolean;
    opt_in_marketing?: boolean;
}

/** Explicit cohort entry supplied by an RFM/customer-list surface (CRM-18). */
export interface CustomBroadcastRecipient {
    id: string;
    phone: string;
    name?: string;
}

export interface AudienceResolutionResult {
    members: BroadcastAudienceMember[];
    skippedOptOut: number;
    skippedNoPhone: number;
}

export interface CachedTier {
    name: string;
    min_points: number;
}

let cachedLoyaltyTiers: CachedTier[] | null = null;
let cachedLoyaltyTiersTenant = '';
let isProcessingQueue = false;

export async function loadLoyaltyTiers(): Promise<CachedTier[]> {
    // WA-03: the tier ladder is tenant data; a module-level cache keyed by
    // nothing served tenant A's tiers to tenant B after an account switch.
    const tenant = tenantScopeEmail();
    if (cachedLoyaltyTiers && cachedLoyaltyTiersTenant === tenant) return cachedLoyaltyTiers;
    cachedLoyaltyTiers = null;
    cachedLoyaltyTiersTenant = tenant;
    try {
        const records = await pb.collection('loyalty_tiers').getFullList<CachedTier>({
            filter: withTenantFilter(undefined, tenant),
            sort: '-min_points',
        });
        if (records.length > 0) {
            cachedLoyaltyTiers = records.map((r) => ({
                name: r.name,
                min_points: r.min_points || 0,
            }));
            return cachedLoyaltyTiers;
        }
    } catch {
        // fallback to standard ladder
    }
    return [
        { name: 'Platinum', min_points: 2000 },
        { name: 'Gold', min_points: 1000 },
        { name: 'Silver', min_points: 300 },
        { name: 'Bronze', min_points: 0 },
    ];
}

export function resolveTierName(points: number, configuredTiers?: CachedTier[]): string {
    const tiers = configuredTiers && configuredTiers.length > 0 ? configuredTiers : [
        { name: 'Platinum', min_points: 2000 },
        { name: 'Gold', min_points: 1000 },
        { name: 'Silver', min_points: 300 },
        { name: 'Bronze', min_points: 0 },
    ];
    const match = tiers.find(t => points >= t.min_points);
    return match ? match.name : 'Bronze';
}

/** Resolve an audience segment into opted-in customers with valid phone numbers and detailed metrics. */
export async function resolveAudienceDetailed(segment: AudienceSegment): Promise<AudienceResolutionResult> {
    // CRM-10: marketing audiences are opt-in only. `whatsapp_opt_out` is the
    // STOP registry flag; `opt_in_marketing` is the consent ledger's grant.
    // PocketBase stores an unset bool as false, so a customer who never opted
    // in is excluded rather than treated as consenting.
    const filters: Record<AudienceSegment, string> = {
        all_active: 'opt_in_marketing != false',
        vip_tiers: 'loyalty_points>=1000 && opt_in_marketing != false',
        points_over_500: 'loyalty_points>500 && opt_in_marketing != false',
        wholesale: 'customer_type="wholesale" && opt_in_marketing != false',
    };

    let rows: CustomerRow[] = [];
    try {
        rows = await pb.collection('customers').getFullList({
            filter: withTenantFilter(filters[segment]),
            sort: '-total_spent',
        }) as unknown as CustomerRow[];
    } catch {
        // Fallback: fetch without filter and filter in memory if PB syntax differs
        try {
            const allRows = await pb.collection('customers').getFullList({
                filter: withTenantFilter(),
                sort: '-total_spent',
            }) as unknown as CustomerRow[];

            if (segment === 'vip_tiers') {
                rows = allRows.filter((r) => (r.loyalty_points || 0) >= 1000 && r.opt_in_marketing !== false);
            } else if (segment === 'points_over_500') {
                rows = allRows.filter((r) => (r.loyalty_points || 0) > 500 && r.opt_in_marketing !== false);
            } else if (segment === 'wholesale') {
                rows = allRows.filter((r) => r.customer_type === 'wholesale' && r.opt_in_marketing !== false);
            } else {
                rows = allRows.filter((r) => r.opt_in_marketing !== false);
            }
        } catch (fallbackErr) {
            console.error('[broadcast] resolveAudience failed completely:', fallbackErr);
            return { members: [], skippedOptOut: 0, skippedNoPhone: 0 };
        }
    }

    const members: BroadcastAudienceMember[] = [];
    let skippedNoPhone = 0;
    let skippedOptOut = 0;

    for (const row of rows) {
        const rawPhone = row.phone || '';
        const digits = rawPhone.replace(/\D/g, '');
        if (!rawPhone || digits.length < 10) {
            skippedNoPhone++;
            continue;
        }

        // Verify consent via both direct customer flags and the global registry.
        // CRM-10: an explicit marketing opt-out excludes the customer even when
        // they never sent STOP.
        if (row.whatsapp_opt_out) {
            skippedOptOut++;
            continue;
        }
        if (row.opt_in_marketing === false) {
            skippedOptOut++;
            continue;
        }
        if (await isWhatsAppOptedOut(rawPhone)) {
            skippedOptOut++;
            continue;
        }

        members.push({
            id: row.id,
            name: row.name || 'Customer',
            phone: normalizeE164(rawPhone),
            loyalty_points: row.loyalty_points || 0,
            total_spent: row.total_spent || 0,
            customer_type: row.customer_type || 'retail',
        });
    }

    return { members, skippedOptOut, skippedNoPhone };
}

/** Resolve an audience segment into opted-in customers with valid phone numbers. */
export async function resolveAudience(segment: AudienceSegment): Promise<BroadcastAudienceMember[]> {
    const res = await resolveAudienceDetailed(segment);
    return res.members;
}

/** Render merge tags for a specific customer (spec §11.2) using canonical tiers. */
export function renderMergeTags(
    template: string,
    member: Pick<BroadcastAudienceMember, 'name' | 'loyalty_points' | 'total_spent' | 'customer_type'>,
    configuredTiers?: CachedTier[]
): string {
    const tier = resolveTierName(member.loyalty_points || 0, configuredTiers);
    const firstName = (member.name || '').trim().split(/\s+/)[0] || 'Customer';

    return template
        .replace(/\{\{\s*customer_name\s*\}\}/gi, member.name || 'Valued Customer')
        .replace(/\{\{\s*first_name\s*\}\}/gi, firstName)
        .replace(/\{\{\s*loyalty_points\s*\}\}/gi, String(member.loyalty_points || 0))
        .replace(/\{\{\s*tier\s*\}\}/gi, tier)
        .replace(/\{\{\s*total_spent\s*\}\}/gi, `₹${(member.total_spent || 0).toLocaleString('en-IN')}`);
}

/**
 * Marketing messages already sent today (quota guard, spec §11.4).
 *
 * Throws when the count cannot be read (WA-6): returning 0 turned a failed
 * quota read into "nothing sent today", silently lifting the 150/day anti-ban
 * cap. Callers that can afford to miss the number must catch explicitly.
 */
export async function sentTodayCount(): Promise<number> {
    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);
    try {
        const records = await pb.collection('broadcast_messages').getList(1, 1, {
            filter: withTenantFilter(`status="sent" && sent_at>="${pbBound(startOfDay.toISOString())}"`),
        });
        return records.totalItems;
    } catch (err) {
        console.error('[broadcast] sentTodayCount failed; the daily marketing quota cannot be verified:', err);
        throw err;
    }
}

/** Compute a cryptographically sound humanized delay between 8,000ms and 22,000ms. */
export function getHumanizedJitterDelayMs(): number {
    const range = JITTER_MAX_MS - JITTER_MIN_MS;
    if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
        const buf = new Uint32Array(1);
        crypto.getRandomValues(buf);
        return JITTER_MIN_MS + (buf[0] % range);
    }
    return JITTER_MIN_MS + Math.floor(Math.random() * range);
}

/**
 * Resolve an explicit cohort (RFM segment, hand-picked list) to audience
 * members. The ids are re-read under the tenant scope, so a caller cannot queue
 * a message to another account's customer by passing a foreign id (CRM-18).
 */
export async function resolveCustomRecipients(
    recipients: CustomBroadcastRecipient[]
): Promise<AudienceResolutionResult> {
    const unique = new Map<string, CustomBroadcastRecipient>();
    for (const recipient of recipients || []) {
        const id = String(recipient?.id || '').trim();
        if (id) unique.set(id, recipient);
    }
    if (unique.size === 0) return { members: [], skippedOptOut: 0, skippedNoPhone: 0 };

    const ids = Array.from(unique.keys());
    let rows: CustomerRow[] = [];
    try {
        const idFilter = ids.map((id) => `id = "${sanitizeFilter(id)}"`).join(' || ');
        rows = await pb.collection('customers').getFullList({
            filter: withTenantFilter(idFilter),
        }) as unknown as CustomerRow[];
    } catch {
        return { members: [], skippedOptOut: 0, skippedNoPhone: 0 };
    }

    const members: BroadcastAudienceMember[] = [];
    let skippedNoPhone = 0;
    let skippedOptOut = 0;
    for (const row of rows) {
        const requested = unique.get(row.id);
        // WA-7: never fall back to a caller-supplied phone. The tenant row is
        // the authority; a recipient with no number on file is skipped.
        const rawPhone = row.phone || '';
        const digits = rawPhone.replace(/\D/g, '');
        if (!rawPhone || digits.length < 10) {
            skippedNoPhone++;
            continue;
        }
        if (row.whatsapp_opt_out) {
            skippedOptOut++;
            continue;
        }
        // WA-7: same marketing-consent gate as the segment path (CRM-10).
        if (row.opt_in_marketing === false) {
            skippedOptOut++;
            continue;
        }
        if (await isWhatsAppOptedOut(rawPhone)) {
            skippedOptOut++;
            continue;
        }
        members.push({
            id: row.id,
            name: row.name || requested?.name || 'Customer',
            phone: normalizeE164(rawPhone),
            loyalty_points: row.loyalty_points || 0,
            total_spent: row.total_spent || 0,
            customer_type: row.customer_type || 'retail',
        });
    }
    return { members, skippedOptOut, skippedNoPhone };
}

/**
 * Queue a campaign: resolves the audience, renders merge tags, registers
 * opt-outs, and assigns each message a randomized 8–22s staggered slot.
 *
 * `customRecipients` lets an RFM/cohort surface queue its exact list instead of
 * mapping every cohort onto one of the coarse `AudienceSegment` buckets. The
 * segment path is unchanged when the list is omitted.
 */
export async function queueCampaign(input: {
    campaign: string;
    template: string;
    segment: AudienceSegment;
    createdBy?: string;
    /** Explicit cohort (ids are re-validated against the tenant). */
    customRecipients?: CustomBroadcastRecipient[];
    /**
     * WA-11: a caller fanning out over several segments in one campaign passes
     * the same set so a customer in `all_active` and `vip_tiers` is queued once.
     */
    seenRecipients?: Set<string>;
}): Promise<CampaignQueueResult> {
    const resolved = input.customRecipients && input.customRecipients.length > 0
        ? await resolveCustomRecipients(input.customRecipients)
        : await resolveAudienceDetailed(input.segment);
    const { members, skippedOptOut, skippedNoPhone } = resolved;
    const result: CampaignQueueResult = {
        campaign: input.campaign,
        queued: 0,
        skippedOptOut,
        skippedNoPhone,
        skippedDuplicate: 0,
    };
    const tiers = await loadLoyaltyTiers();
    const seen = input.seenRecipients ?? new Set<string>();

    let slotOffset = 0;
    for (const member of members) {
        // WA-11: dedupe by customer id and by phone within the campaign run;
        // overlapping segments used to send the same message twice.
        const idKey = member.id ? `id:${member.id}` : '';
        const phoneKey = member.phone ? `phone:${member.phone}` : '';
        if ((idKey && seen.has(idKey)) || (phoneKey && seen.has(phoneKey))) {
            result.skippedDuplicate++;
            continue;
        }
        if (idKey) seen.add(idKey);
        if (phoneKey) seen.add(phoneKey);

        const body = renderMergeTags(input.template, member, tiers) + '\n\n_Reply STOP to opt out._';
        slotOffset += getHumanizedJitterDelayMs();

        try {
            await pb.collection('broadcast_messages').create({
                campaign: input.campaign,
                customer: member.id,
                recipient_phone: member.phone,
                body,
                status: 'queued',
                scheduled_at: new Date(Date.now() + slotOffset).toISOString(),
                created_by: input.createdBy || '',
                account_email: tenantScopeEmail(),
            });
            result.queued++;
        } catch (err) {
            console.warn('[broadcast] queue entry failed for customer', member.id, (err as Error)?.message);
        }
    }

    return result;
}

/** Stable 15-char id for a broadcast dispatch claim (W-12). */
function broadcastClaimId(entryId: string): string {
    let hash = 2166136261 >>> 0;
    for (let index = 0; index < entryId.length; index += 1) {
        hash ^= entryId.charCodeAt(index);
        hash = Math.imul(hash, 16777619) >>> 0;
    }
    return `bcl${hash.toString(36).padStart(12, '0').slice(0, 12)}`;
}

/** PocketBase reports a client-supplied id clash as a 400 validation_not_unique. */
function isDuplicateIdError(error: unknown): boolean {
    const candidate = error as { status?: number; data?: { data?: Record<string, { code?: string }> } };
    return candidate?.status === 400
        && candidate?.data?.data?.id?.code === 'validation_not_unique';
}

/**
 * WA-6 / W-12: claim a queued row before sending it. The deterministic-id row
 * create is PocketBase-atomic — exactly one of two concurrent drains can create
 * it; the loser sees a duplicate-id conflict and backs off, so a message is
 * never sent twice. The claim is a lease: the drain releases it after the send
 * attempt settles, so a failed send can be retried.
 */
async function claimQueuedMessage(entryId: string): Promise<boolean> {
    try {
        const before = await pb.collection('broadcast_messages').getOne<{ status?: string }>(
            entryId,
            { fields: 'status' }
        );
        if (String(before.status) !== 'queued') return false;

        await pb.collection('broadcast_messages').update(entryId, {
            status: 'sending',
            error: '',
        });
        await pb.collection('activity_logs').create({
            id: broadcastClaimId(entryId),
            account_email: accountScopeEmail(),
            entity_type: 'broadcast_claim',
            entity_id: entryId,
            action: 'send',
            description: `Idempotency claim: broadcast send for ${entryId}`,
        });
        return true;
    } catch (err) {
        if (isDuplicateIdError(err)) return false;
        console.warn('[broadcast] could not claim queued message', entryId, (err as Error)?.message);
        return false;
    }
}

/** Release the dispatch lease so a failed or interrupted send can be retried. */
async function releaseQueuedMessageClaim(entryId: string): Promise<void> {
    await pb.collection('activity_logs').delete(broadcastClaimId(entryId)).catch((err) =>
        console.warn('[broadcast] could not release send claim', entryId, (err as Error)?.message)
    );
}

/**
 * Drain the broadcast queue: sends every queued message whose jittered slot
 * is due, one at a time, respecting the daily quota and opt-out registry.
 * Call repeatedly (e.g. every 10–15s) from a long-lived surface.
 */
export async function processBroadcastQueue(): Promise<{
    sent: number;
    skipped: number;
    failed: number;
    quotaRemaining: number;
}> {
    const stats = { sent: 0, skipped: 0, failed: 0, quotaRemaining: 0 };
    if (isProcessingQueue) return stats;
    isProcessingQueue = true;

    try {
        let quotaUsed: number;
        try {
            quotaUsed = await sentTodayCount();
        } catch (err) {
            // WA-6: an unverifiable quota must block sending, not lift the cap.
            console.error('[broadcast] Queue drain blocked: the daily quota could not be verified:', err);
            stats.quotaRemaining = 0;
            return stats;
        }
        const quotaRemaining = Math.max(0, DAILY_MARKETING_QUOTA - quotaUsed);
        stats.quotaRemaining = quotaRemaining;
        if (quotaRemaining <= 0) return stats;

        // W-12 crash recovery: a drain that died mid-send leaves rows stuck in
        // 'sending' with a live claim. Requeue any untouched for 5 minutes and
        // release their leases so a later drain retries them exactly once.
        try {
            const staleCutoff = pbBound(new Date(Date.now() - 5 * 60_000).toISOString());
            const stale = await pb.collection('broadcast_messages').getList(1, 50, {
                filter: withTenantFilter(`status="sending" && updated<="${staleCutoff}"`),
            });
            for (const row of stale.items as unknown as { id: string }[]) {
                await pb.collection('broadcast_messages').update(row.id, { status: 'queued' }).catch(() => {});
                await releaseQueuedMessageClaim(row.id);
            }
        } catch (err) {
            console.warn('[broadcast] stale send recovery failed:', (err as Error)?.message);
        }

        let due;
        try {
            due = await pb.collection('broadcast_messages').getList(1, Math.min(quotaRemaining, 20), {
                filter: withTenantFilter('status="queued" && scheduled_at<="' + pbBound(new Date().toISOString()) + '"'),
                sort: 'scheduled_at',
            });
        } catch (err) {
            console.warn('[broadcast] queue fetch failed:', (err as Error)?.message);
            return stats;
        }

        let itemIndex = 0;
        for (const entry of due.items as unknown as {
            id: string;
            recipient_phone: string;
            body?: string;
            customer?: string;
        }[]) {
            if (stats.sent >= quotaRemaining) break;

            // Enforce humanized 3-6s anti-ban pacing between batch sends
            if (itemIndex > 0) {
                const batchJitter = 3000 + Math.floor(Math.random() * 3000);
                await new Promise((r) => setTimeout(r, batchJitter));
            }
            itemIndex++;

            // Opt-outs are re-checked at dispatch time (new STOPs are honored mid-campaign)
            if (await isWhatsAppOptedOut(entry.recipient_phone)) {
                await pb.collection('broadcast_messages').update(entry.id, {
                    status: 'skipped',
                    error: 'opted out before dispatch',
                }).catch(() => {});
                stats.skipped++;
                continue;
            }

            // WA-6: flip queued→sending only after the re-read/compare, so a
            // concurrent drain cannot also send this row.
            if (!(await claimQueuedMessage(entry.id))) {
                stats.skipped++;
                continue;
            }

            try {
                const ok = await whatsappManager.sendMessage(entry.recipient_phone, entry.body || '');
                if (ok) {
                    await pb.collection('broadcast_messages').update(entry.id, {
                        status: 'sent',
                        sent_at: new Date().toISOString(),
                        error: '',
                    });
                    stats.sent++;
                } else {
                    await pb.collection('broadcast_messages').update(entry.id, {
                        status: 'failed',
                        error: 'WPPConnect sidecar returned false',
                    });
                    stats.failed++;
                }
            } catch (err) {
                await pb.collection('broadcast_messages').update(entry.id, {
                    status: 'failed',
                    error: (err as Error)?.message || 'send error',
                }).catch(() => {});
                stats.failed++;
            } finally {
                // W-12: the lease only guards the in-flight send; the row's own
                // status decides what a later drain does with it.
                await releaseQueuedMessageClaim(entry.id);
            }
        }

        return stats;
    } finally {
        isProcessingQueue = false;
    }
}

/** Register a STOP opt-out for a customer (inbound "STOP" handler). Returns false when a leg failed. */
export async function registerStopOptOut(phoneOrChatId: string, customerId?: string): Promise<boolean> {
    const { setWhatsAppOptOut } = await import('./whatsapp-crm');
    const ok = await setWhatsAppOptOut(phoneOrChatId, customerId, 'stop');
    if (!ok) console.error('[broadcast] STOP opt-out was only partially recorded for', phoneOrChatId);
    return ok;
}

/** Campaign queue snapshot for the composer UI. */
export async function getCampaignQueueSnapshot(campaign?: string): Promise<{ queued: number; sentToday: number }> {
    try {
        const base = campaign
            ? `campaign="${sanitizeFilter(campaign)}" && status="queued"`
            : 'status="queued"';
        const [queued, sentToday] = await Promise.all([
            pb.collection('broadcast_messages').getList(1, 1, {
                filter: withTenantFilter(base),
            }),
            sentTodayCount(),
        ]);
        return { queued: queued.totalItems, sentToday };
    } catch (err) {
        console.warn('[broadcast] campaign snapshot failed:', (err as Error)?.message);
        return { queued: 0, sentToday: 0 };
    }
}

// ============================================================================
// Multi-Product Catalog Broadcasting (Groups, Communities, Channels & Status)
// ============================================================================

export interface BroadcastProductItem {
    id: string;
    name: string;
    sku: string;
    price: number;
    stock?: number;
    category?: string;
    image?: string | null;
    hsn_code?: string;
}

export interface BroadcastProductDestinations {
    status?: boolean; // WhatsApp Status / Stories
    channelIds?: string[]; // WhatsApp Channels (...@newsletter)
    groupIds?: string[]; // Groups & Community Announcements (...@g.us)
    customerSegments?: AudienceSegment[]; // Safe customer cohort queue
}

export interface BroadcastProductOptions {
    products: BroadcastProductItem[];
    destinations: BroadcastProductDestinations;
    campaignTitle?: string;
    announcementNote?: string;
    callToAction?: string;
    customMessage?: string;
    includeImages?: boolean;
    createdBy?: string;
}

export interface BroadcastProductResult {
    statusPosted: boolean;
    channelsSent: number;
    groupsSent: number;
    customersQueued: number;
    totalRecipients: number;
    errors: string[];
}

/** Formats a rich multi-product showcase message for WhatsApp */
export function formatProductCatalogBroadcastMessage(
    products: BroadcastProductItem[],
    options?: {
        title?: string;
        note?: string;
        callToAction?: string;
    }
): string {
    const title = options?.title?.trim() || "✨ *Luminila — New Arrivals & Inventory Update* ✨";
    const note = options?.note?.trim() ? `\n📢 *Note:* ${options.note.trim()}\n` : "";
    const cta = options?.callToAction?.trim() || "💬 *To order or reserve, reply with the SKU or product name!*";

    const itemsText = products.map((p, index) => {
        const priceStr = `₹${p.price.toLocaleString("en-IN")}`;
        const stockStr = typeof p.stock === 'number'
            ? (p.stock > 0 ? `In Stock (${p.stock} units)` : "Made to Order")
            : "Available";
        const catStr = p.category ? ` | ${p.category}` : "";
        return `*${index + 1}. ${p.name}*
🏷️ SKU: \`${p.sku}\`${catStr}
💰 Price: *${priceStr}*
📦 Availability: ${stockStr}`;
    }).join("\n\n");

    return `${title}
${note}
${itemsText}

${cta}

📍 *Luminila Jewelry ERP*`;
}

/**
 * Broadcast multiple inventory products simultaneously to:
 * 1. WhatsApp Status (Ephemeral 24-hr Story)
 * 2. WhatsApp Channels (@newsletter)
 * 3. WhatsApp Groups & Community Announcements (@g.us)
 * 4. Opted-in Customer Broadcast Queues (with humanized anti-ban jitter)
 */
export async function broadcastProductsToDestinations(
    options: BroadcastProductOptions
): Promise<BroadcastProductResult> {
    const result: BroadcastProductResult = {
        statusPosted: false,
        channelsSent: 0,
        groupsSent: 0,
        customersQueued: 0,
        totalRecipients: 0,
        errors: [],
    };

    const { products, destinations } = options;
    if (!products || products.length === 0) {
        result.errors.push("No products selected for broadcasting");
        return result;
    }

    const messageText = options.customMessage?.trim() || formatProductCatalogBroadcastMessage(products, {
        title: options.campaignTitle,
        note: options.announcementNote,
        callToAction: options.callToAction,
    });

    const primaryProductWithImage = products.find((p) => !!p.image);
    const primaryImage = primaryProductWithImage?.image || null;

    // 1. POST TO WHATSAPP STATUS (STORIES)
    if (destinations.status) {
        try {
            let anyStatusSuccess = false;
            // If images should be included, post individual product story images
            if (options.includeImages !== false) {
                const productsWithImages = products.filter((p) => !!p.image);
                for (const prod of productsWithImages) {
                    try {
                        const caption = `✨ *${prod.name}*\n🏷️ SKU: ${prod.sku} | 💰 ₹${prod.price.toLocaleString("en-IN")}\n${options.announcementNote ? options.announcementNote + '\n' : ''}Reply to order!`;
                        const ok = await whatsappManager.sendStatusImage(prod.image!, caption);
                        if (ok) anyStatusSuccess = true;
                    } catch (storyImgErr) {
                        console.warn('[broadcast] failed to send status image:', storyImgErr);
                    }
                }
            }

            // Always post the comprehensive catalog text summary as a status story
            const summarySnippet = `${options.campaignTitle || '✨ New Arrivals Update ✨'}\n${products.length} fresh designs just landed:\n${products.map(p => `• ${p.name} (₹${p.price.toLocaleString('en-IN')})`).slice(0, 5).join('\n')}${products.length > 5 ? `\n+ ${products.length - 5} more pieces` : ''}\n\nReply to view or reserve!`;
            const okText = await whatsappManager.sendStatusText(summarySnippet);
            if (okText || anyStatusSuccess) {
                result.statusPosted = true;
                result.totalRecipients += 1;
            }
        } catch (err) {
            result.errors.push(`Status post failed: ${(err as Error)?.message}`);
        }
    }

    // 2. BROADCAST TO WHATSAPP CHANNELS (@newsletter)
    if (destinations.channelIds && destinations.channelIds.length > 0) {
        for (const channelId of destinations.channelIds) {
            try {
                let sent = false;
                if (options.includeImages !== false && primaryImage) {
                    sent = await whatsappManager.sendImage(channelId, primaryImage, messageText, 'catalog.jpg');
                }
                if (!sent) {
                    sent = await whatsappManager.sendMessage(channelId, messageText);
                }
                if (sent) {
                    result.channelsSent++;
                    result.totalRecipients++;
                } else {
                    result.errors.push(`Channel ${channelId} delivery failed`);
                }
            } catch (err) {
                result.errors.push(`Channel ${channelId} error: ${(err as Error)?.message}`);
            }
        }
    }

    // 3. BROADCAST TO WHATSAPP GROUPS & COMMUNITY ANNOUNCEMENTS (@g.us)
    if (destinations.groupIds && destinations.groupIds.length > 0) {
        for (const groupId of destinations.groupIds) {
            try {
                let sent = false;
                if (options.includeImages !== false && primaryImage) {
                    sent = await whatsappManager.sendImage(groupId, primaryImage, messageText, 'catalog.jpg');
                }
                if (!sent) {
                    sent = await whatsappManager.sendMessage(groupId, messageText);
                }
                if (sent) {
                    result.groupsSent++;
                    result.totalRecipients++;
                } else {
                    result.errors.push(`Group ${groupId} delivery failed`);
                }
            } catch (err) {
                result.errors.push(`Group ${groupId} error: ${(err as Error)?.message}`);
            }
        }
    }

    // 4. QUEUE TO CUSTOMER BROADCAST LISTS (if requested)
    if (destinations.customerSegments && destinations.customerSegments.length > 0) {
        // WA-11: one campaign run, one message per customer — segments overlap.
        const seenRecipients = new Set<string>();
        for (const segment of destinations.customerSegments) {
            try {
                const queueRes = await queueCampaign({
                    campaign: `${options.campaignTitle || 'Product Catalog'} (${segment})`,
                    template: messageText,
                    segment,
                    createdBy: options.createdBy,
                    seenRecipients,
                });
                result.customersQueued += queueRes.queued;
                result.totalRecipients += queueRes.queued;
            } catch (err) {
                result.errors.push(`Segment ${segment} queue failed: ${(err as Error)?.message}`);
            }
        }
    }

    return result;
}
