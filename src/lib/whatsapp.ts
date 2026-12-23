/**
 * WhatsApp Service Layer
 * Manages connection to WPPConnect-Server sidecar
 * 
 * WPPConnect runs as a local Node.js server bundled with Tauri.
 * It provides REST API for WhatsApp Web automation.
 */

import { issueMessageGrant, messageGrantKey } from "../../wppconnect-sidecar/message-authorization";
import SHA256 from "crypto-js/sha256";
import { pb, getTenantStorageKey, accountScopeEmail } from "./pocketbase";
import { isSingleAccountMode } from "./deployment-mode";

const DEFAULT_WPPCONNECT_URL = process.env.NEXT_PUBLIC_WPPCONNECT_URL || "http://127.0.0.1:21465";

declare global {
    interface Window {
        /** Injected by the desktop shell at launch; never compiled into the bundle. */
        __WPPCONNECT_SECRET__?: string;
    }
}

/**
 * Resolve the sidecar bearer token, in trust order:
 * 1. the desktop shell's per-launch value injected at runtime,
 * 2. a value the operator stored for this browser.
 *
 * `callerValue` is an explicit caller-supplied token (also used by the unit
 * test); production call sites must NOT pass a build-time environment value —
 * `NEXT_PUBLIC_*` values are inlined into the shipped client bundle, which
 * exposed the sidecar bearer token to anyone reading the JS (WA-9).
 *
 * A token shorter than 16 characters is ignored, because the sidecar refuses to
 * start with one.
 */
export function resolveWppSecret(
    runtimeValue?: string | null,
    storedValue?: string | null,
    callerValue?: string | null
): string {
    for (const candidate of [runtimeValue, storedValue, callerValue]) {
        const value = (candidate || "").trim();
        if (value.length >= 16) return value;
    }
    return "";
}

function readSidecarSecret(): string {
    if (typeof window === "undefined") {
        // C-04: server callers (OTP, paid-order/shipping notifications) have no
        // window/localStorage, so use the server-only WPPCONNECT_SECRET. It is
        // not NEXT_PUBLIC_*, so it is never inlined into the client bundle.
        return resolveWppSecret(undefined, undefined, process.env.WPPCONNECT_SECRET);
    }
    let stored: string | null = null;
    try {
        // WA-16: the token is tenant-scoped. Legacy rows are only adopted in
        // single-account mode; in multi-tenant mode inheriting an unscoped
        // token would let one store reach another store's sidecar.
        stored = window.localStorage.getItem(getTenantStorageKey("WA_SIDECAR_TOKEN"));
        if (!stored && isSingleAccountMode()) {
            const legacy = window.localStorage.getItem("WA_SIDECAR_TOKEN");
            if (legacy) {
                stored = legacy;
                try {
                    window.localStorage.setItem(getTenantStorageKey("WA_SIDECAR_TOKEN"), legacy);
                } catch { /* storage disabled */ }
            }
        }
    } catch {
        stored = null;
    }
    return resolveWppSecret(window.__WPPCONNECT_SECRET__, stored);
}

/**
 * Bearer token the sidecar expects; empty when no token is configured.
 * Read per call (WA-13): a module-load constant stayed "" during SSR and never
 * picked up a token the desktop shell injected after boot.
 */
export function getWppConnectSecret(): string {
    return readSidecarSecret();
}

/** False when no token is available, which means WhatsApp calls cannot authenticate. */
export function isWhatsAppConfigured(): boolean {
    return readSidecarSecret().length >= 16;
}

/** True when `url` targets the configured sidecar origin. */
function isSidecarUrl(urlStr: string): boolean {
    const base = getWhatsAppUrl().replace(/\/+$/, "");
    if (!base) return false;
    return urlStr === base || urlStr.startsWith(`${base}/`);
}

// Wrap global fetch for WhatsApp sidecar requests to automatically attach Bearer authentication
const _nativeFetch = typeof window !== "undefined" ? window.fetch.bind(window) : globalThis.fetch;
const fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : (input as Request).url;
    // WA-13: only the sidecar origin gets the bearer token. The old
    // `.includes("/api/")` test attached it to every same-origin ERP API call
    // (and to any absolute URL that happened to contain "/api/").
    const secret = isSidecarUrl(urlStr) ? readSidecarSecret() : "";

    if (secret) {
        init = init || {};
        const headers = new Headers(init.headers || {});
        if (!headers.has("Authorization")) {
            headers.set("Authorization", `Bearer ${secret}`);
        }
        init.headers = headers;
    }
    return _nativeFetch(input, init);
};

/**
 * Ask the ERP to authorize browser sends. Server notification jobs sign their
 * own grants using the same private key, without an operator session.
 */
export async function fetchWhatsAppMessage(
    session: string,
    action: string,
    init: RequestInit,
    baseUrl = getWhatsAppUrl()
): Promise<Response> {
    let grant: string;
    const headers = new Headers(init.headers);
    if (typeof window === "undefined") {
        const key = messageGrantKey(process.env.WPP_CATALOG_GRANT_KEY, process.env.WPPCONNECT_SECRET);
        if (!key) {
            return Response.json({ success: false, error: "WhatsApp send authorization is not configured" }, { status: 503 });
        }
        grant = await issueMessageGrant(key, session, action);
    } else {
        const token = pb.authStore.token;
        if (!token) {
            return Response.json({ success: false, error: "Sign in to send WhatsApp messages" }, { status: 401 });
        }
        const authorization = await _nativeFetch("/api/whatsapp/message-authorization", {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
            body: JSON.stringify({ session, action, accountEmail: accountScopeEmail() }),
            signal: init.signal,
            redirect: "error",
        });
        if (!authorization.ok) return authorization;
        ({ grant } = await authorization.json());
    }

    const sidecarSecret = readSidecarSecret();
    if (sidecarSecret) headers.set("Authorization", `Bearer ${sidecarSecret}`);
    headers.set("X-WPP-Message-Grant", grant);
    return _nativeFetch(`${baseUrl.replace(/\/+$/, "")}/api/${encodeURIComponent(session)}/${encodeURIComponent(action)}`, {
        ...init, method: "POST", headers, redirect: "error",
    });
}

/**
 * Get active WhatsApp Sidecar URL
 * Checks localStorage (WA_CUSTOM_URL), emulator/LAN detection, or fallback
 */
export function getWhatsAppUrl(): string {
    if (typeof window !== "undefined") {
        // WA-16: a sidecar URL is tenant configuration, not a global setting.
        let customUrl = localStorage.getItem(getTenantStorageKey("WA_CUSTOM_URL"));
        if (!customUrl && isSingleAccountMode()) {
            const legacy = localStorage.getItem("WA_CUSTOM_URL");
            if (legacy) {
                customUrl = legacy;
                try {
                    localStorage.setItem(getTenantStorageKey("WA_CUSTOM_URL"), legacy);
                } catch { /* storage disabled */ }
            }
        }
        if (customUrl && customUrl.trim()) {
            return customUrl.trim().replace(/\/+$/, "");
        }
        const host = window.location.hostname;
        const isTunnelHost = host.includes("trycloudflare.com") || host.includes("cloudflare");
        if (host === "tauri.localhost") {
            const isAndroid = typeof navigator !== "undefined" && navigator.userAgent.toLowerCase().includes("android");
            return isAndroid ? "http://10.0.2.2:21465" : "http://127.0.0.1:21465";
        }
        if (host && host !== "localhost" && host !== "127.0.0.1" && !isTunnelHost) {
            return `http://${host}:21465`;
        }
    }
    return DEFAULT_WPPCONNECT_URL.replace(/\/+$/, "");
}

/**
 * Update the WhatsApp Sidecar URL at runtime (safeguarded to trusted hosts)
 */
export function setWhatsAppUrl(url: string): string {
    const sanitized = url.trim().replace(/\/+$/, "");
    if (typeof window !== "undefined") {
        const isSafe = /^https?:\/\/(localhost|127\.0\.0\.1|tauri\.localhost|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+)(:\d+)?$/i.test(sanitized);
        if (sanitized && isSafe && sanitized !== DEFAULT_WPPCONNECT_URL) {
            localStorage.setItem(getTenantStorageKey("WA_CUSTOM_URL"), sanitized);
        } else {
            localStorage.removeItem(getTenantStorageKey("WA_CUSTOM_URL"));
        }
        window.dispatchEvent(new CustomEvent("wa:server-changed", { detail: { url: sanitized || DEFAULT_WPPCONNECT_URL } }));
    }
    return sanitized || DEFAULT_WPPCONNECT_URL;
}

/**
 * Check if the WhatsApp sidecar is reachable
 */
export async function checkWhatsAppStatus(targetUrl?: string): Promise<{ ok: boolean; url: string; isTunnel: boolean; latencyMs?: number; error?: string }> {
    const urlToCheck = (targetUrl || getWhatsAppUrl()).replace(/\/+$/, "");
    const isTunnel = urlToCheck.includes("trycloudflare.com") || urlToCheck.includes("cloudflare") || urlToCheck.startsWith("https://");
    const startTime = Date.now();
    try {
        const res = await fetch(`${urlToCheck}/health`, { method: "GET" });
        return {
            ok: res.ok,
            url: urlToCheck,
            isTunnel,
            latencyMs: Date.now() - startTime
        };
    } catch (err) {
        return {
            ok: false,
            url: urlToCheck,
            isTunnel,
            error: (err instanceof Error ? err.message : String(err)) || "Connection refused"
        };
    }
}

// Dynamic string coercion for backwards compatibility across existing service functions
const WPPCONNECT_URL = {
    toString() { return getWhatsAppUrl(); },
    valueOf() { return getWhatsAppUrl(); }
} as unknown as string;


interface WPPSession {
    id: string;
    status: "CONNECTED" | "DISCONNECTED" | "INITIALIZING" | "QR_CODE";
    qrCode?: string;
}

export interface WPPMessage {
    id: string;
    from: string;
    to: string;
    body: string;
    timestamp: number;
    isGroupMsg: boolean;
    fromMe: boolean;
    /** WhatsApp acknowledgement level: 0 pending, 1 sent, 2 delivered, 3 read, 4 played. */
    ack?: number;
    type: string; // chat, image, video, document, ptt, audio, sticker, link
    caption?: string;
    mediaUrl?: string;
    mimetype?: string;
    filename?: string;
    sender: {
        name: string;
        pushname: string;
        phone: string;
    };
    /** True when the message is starred (as reported by the sidecar transcript). */
    star?: boolean;
    /** Structured payloads for the message types WhatsApp renders natively. */
    location?: { lat: number; lng: number; name?: string; address?: string };
    vcard?: { name?: string; vcard?: string };
    poll?: { name: string; options: string[]; isEnded?: boolean };
    /** Inbound cart/order message summary (items arrive via getOrderbyMsg when needed). */
    order?: { title?: string; itemCount?: number; total?: number; currency?: string };
    /** Product message card data. */
    product?: { name?: string; price?: number; currency?: string; image?: string };
    // Quoted/reply message support
    quotedMsg?: {
        id: string;
        body: string;
        type: string;
        caption?: string;
        sender?: string;
        mediaUrl?: string;
        thumbnail?: string;
        mimetype?: string;
    };
}

/**
 * Normalize a WhatsApp message ID from various representation forms (string or object)
 */
export function normalizeMessageId(id: unknown): string {
    if (!id) return '';
    if (typeof id === 'string') return id;
    if (typeof id === 'object' && id !== null) {
        const obj = id as Record<string, unknown>;
        if (typeof obj._serialized === 'string') return obj._serialized;
        if (typeof obj.id === 'string') return String(obj.id);
    }
    return String(id);
}

/**
 * Extract the stanza ID (the unique hash/ID component) from a WhatsApp message ID
 */
export function getMessageStanzaId(id: unknown): string {
    const raw = normalizeMessageId(id);
    if (!raw) return '';
    if (raw.includes('_')) {
        const parts = raw.split('_');
        return parts[parts.length - 1];
    }
    return raw;
}

interface WPPContact {
    id: string;
    name: string;
    pushname: string;
    phone: string;
    isMyContact: boolean;
    isGroup: boolean;
}

/**
 * Check if WPPConnect server is running
 */
export async function checkWPPConnectStatus(): Promise<boolean> {
    try {
        const response = await fetch(`${WPPCONNECT_URL}/api/status`);
        return response.ok;
    } catch {
        return false;
    }
}

/**
 * Start a new WhatsApp session
 */
export async function startSession(sessionId: string, forceNew = false): Promise<WPPSession | null> {
    try {
        const response = await fetch(`${WPPCONNECT_URL}/api/${sessionId}/start`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ forceNew }),
        });

        if (!response.ok) throw new Error("Failed to start session");

        const data = await response.json();
        return {
            id: sessionId,
            status: data.status,
            qrCode: data.qrcode,
        };
    } catch (err) {
        console.error("Failed to start WhatsApp session:", err);
        return null;
    }
}

/**
 * Reset and clear WhatsApp session tokens completely
 */
export async function resetSession(sessionId: string): Promise<boolean> {
    try {
        const response = await fetch(`${WPPCONNECT_URL}/api/${sessionId}/reset`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
        });
        return response.ok;
    } catch (err) {
        console.error("Failed to reset WhatsApp session:", err);
        return false;
    }
}

/**
 * Get QR code for session authentication
 */
export async function getSessionQR(sessionId: string): Promise<string | null> {
    try {
        const response = await fetch(`${WPPCONNECT_URL}/api/${sessionId}/qrcode`);
        if (!response.ok) return null;

        const data = await response.json();
        return data.qrCode || null;
    } catch {
        return null;
    }
}

/** WhatsApp id object as serialized by WPPConnect (WhatsApp Web "Wid" shape) */
interface WPPApiId {
    _serialized?: string;
    user?: string;
    fromMe?: boolean;
}

/** Host device info returned by the WPPConnect /status endpoint */
interface WPPHostDevice {
    wid?: WPPApiId;
    phone?: string;
    device_manufacture?: string;
    device_model?: string;
    os_version?: string;
    wa_version?: string;
    battery?: number;
    plugged?: boolean;
    pushname?: string;
    locales?: string[];
}

export interface DetailedSessionStatus {
    status: WPPSession["status"];
    connected: boolean;
    connectedNumber: string | null;
    pushname: string | null;
    hostDevice?: WPPHostDevice | null;
    pairingCode?: string | null;
    qrReady?: boolean;
}

/**
 * Check detailed session status including connected phone and pushname
 */
export async function getDetailedSessionStatus(sessionId = "luminila"): Promise<DetailedSessionStatus> {
    try {
        const response = await fetch(`${WPPCONNECT_URL}/api/${sessionId}/status`);
        if (!response.ok) {
            return { status: "DISCONNECTED", connected: false, connectedNumber: null, pushname: null };
        }
        const data = await response.json();
        const status: WPPSession["status"] = data.connected
            ? "CONNECTED"
            : (data.linkingPhone || data.pairingCode || data.qrReady)
            ? "QR_CODE"
            : data.exists
            ? "INITIALIZING"
            : "DISCONNECTED";

        return {
            status,
            connected: Boolean(data.connected),
            connectedNumber: data.connectedNumber || null,
            pushname: data.pushname || null,
            hostDevice: data.hostDevice || null,
            pairingCode: data.pairingCode || null,
            qrReady: Boolean(data.qrReady),
        };
    } catch {
        return { status: "DISCONNECTED", connected: false, connectedNumber: null, pushname: null };
    }
}

/**
 * Check session status
 */
export async function getSessionStatus(sessionId: string): Promise<WPPSession["status"]> {
    try {
        const response = await fetch(`${WPPCONNECT_URL}/api/${sessionId}/status`);
        if (!response.ok) return "DISCONNECTED";

        const data = await response.json();
        if (data.connected) return "CONNECTED";
        if (data.linkingPhone || data.pairingCode) return "QR_CODE";
        if (data.qrReady) return "QR_CODE";
        if (data.exists) return "INITIALIZING";
        return "DISCONNECTED";
    } catch {
        return "DISCONNECTED";
    }
}

/**
 * Close/logout WhatsApp session
 */
export async function closeSession(sessionId: string): Promise<boolean> {
    try {
        // First try the logout endpoint for clean disconnect
        const logoutResponse = await fetch(`${WPPCONNECT_URL}/api/${sessionId}/logout`, {
            method: "POST",
        });
        if (logoutResponse.ok) return true;

        // Fallback to close endpoint
        const response = await fetch(`${WPPCONNECT_URL}/api/${sessionId}/close`, {
            method: "POST",
        });
        return response.ok;
    } catch {
        return false;
    }
}

/**
 * Send an image message
 */
export async function sendImage(
    sessionId: string,
    chatId: string,
    base64OrUrl: string,
    caption?: string,
    filename?: string
): Promise<boolean> {
    try {
        const isUrl = base64OrUrl.startsWith('http://') || base64OrUrl.startsWith('https://') || base64OrUrl.startsWith('/');
        const payload = isUrl
            ? { phone: chatId, imageUrl: base64OrUrl, filename: filename || "image.jpg", caption: caption || "" }
            : { phone: chatId, base64: base64OrUrl, filename: filename || "image.jpg", caption: caption || "" };

        const response = await fetchWhatsAppMessage(sessionId, "send-image", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload)
        });
        const data = await response.json();
        return data.success;
    } catch {
        return false;
    }
}

/**
 * Send text status / story (24hr ephemeral post)
 */
export async function sendStatusText(
    sessionId: string,
    text: string,
    options?: { backgroundColor?: string; font?: number }
): Promise<boolean> {
    try {
        const response = await fetchWhatsAppMessage(sessionId, "send-text-storie", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                text,
                backgroundColor: options?.backgroundColor || '#1f2937',
                font: options?.font || 1
            })
        });
        const data = await response.json();
        return !!data.success;
    } catch {
        return false;
    }
}

/**
 * Send image status / story (24hr ephemeral post)
 */
export async function sendStatusImage(
    sessionId: string,
    base64OrUrl: string,
    caption?: string
): Promise<boolean> {
    try {
        const isUrl = base64OrUrl.startsWith('http://') || base64OrUrl.startsWith('https://') || base64OrUrl.startsWith('/');
        const payload = isUrl
            ? { imageUrl: base64OrUrl, caption: caption || "" }
            : { base64: base64OrUrl, caption: caption || "" };

        const response = await fetchWhatsAppMessage(sessionId, "send-image-storie", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload)
        });
        const data = await response.json();
        return !!data.success;
    } catch {
        return false;
    }
}

/**
 * Send a file/document
 */
export async function sendFile(
    sessionId: string,
    chatId: string,
    base64File: string,
    filename: string,
    caption?: string
): Promise<boolean> {
    try {
        const response = await fetchWhatsAppMessage(sessionId, "send-file", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                phone: chatId,
                base64: base64File,
                filename,
                caption: caption || ""
            })
        });
        const data = await response.json();
        return data.success;
    } catch {
        return false;
    }
}

/**
 * Send a voice note (PTT) or plain audio.
 *
 * `ptt: true` posts to `/send-audio` so WhatsApp renders a proper push-to-talk
 * bubble with a waveform instead of a document attachment. Prefer OGG/Opus
 * (`audio/ogg;codecs=opus` in MediaRecorder where the browser supports it);
 * WhatsApp expects OGG/Opus — webm/Opus is sent as a fallback with the .webm
 * name so at least the container stays honest.
 */
export async function sendAudio(
    sessionId: string,
    chatId: string,
    base64Audio: string,
    options?: { ptt?: boolean; filename?: string; mimetype?: string }
): Promise<boolean> {
    try {
        const filename = options?.filename || (options?.ptt ? "voice.oga" : "audio.mp3");
        const response = await fetchWhatsAppMessage(sessionId, "send-audio", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                phone: chatId,
                base64: base64Audio,
                ptt: options?.ptt ?? false,
                mimetype: options?.mimetype,
                filename
            })
        });
        const data = await response.json();
        return !!data.success;
    } catch {
        return false;
    }
}

/**
 * Send a video so it lands as a native video bubble rather than a document.
 */
export async function sendVideo(
    sessionId: string,
    chatId: string,
    base64Video: string,
    filename?: string,
    caption?: string
): Promise<boolean> {
    try {
        const response = await fetchWhatsAppMessage(sessionId, "send-video", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                phone: chatId,
                base64: base64Video,
                filename: filename || "video.mp4",
                caption: caption || ""
            })
        });
        const data = await response.json();
        return !!data.success;
    } catch {
        return false;
    }
}

/**
 * Mark chat as read
 */
export async function markAsRead(sessionId: string, chatId: string): Promise<boolean> {
    try {
        const response = await fetch(`${WPPCONNECT_URL}/api/${sessionId}/mark-as-read/${encodeURIComponent(chatId)}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ chatId })
        });
        if (!response.ok) return false;
        const data = await response.json();
        return !!data.success;
    } catch {
        return false;
    }
}

/**
 * Set presence/typing indicator
 */
export async function setTyping(sessionId: string, chatId: string, isTyping: boolean): Promise<boolean> {
    try {
        const response = await fetch(`${WPPCONNECT_URL}/api/${sessionId}/set-presence`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                chatId,
                typing: isTyping
            })
        });
        const data = await response.json();
        return data.success;
    } catch {
        return false;
    }
}

/**
 * Reply to a specific message
 */
export async function replyToMessage(
    sessionId: string,
    chatId: string,
    message: string,
    replyToMessageId: string
): Promise<boolean> {
    try {
        const response = await fetchWhatsAppMessage(sessionId, "reply-message", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                phone: chatId,
                message,
                messageId: replyToMessageId
            })
        });
        const data = await response.json();
        return data.success;
    } catch {
        return false;
    }
}

/**
 * Forward a message to another chat
 */
export async function forwardMessage(
    sessionId: string,
    messageId: string,
    toChatId: string
): Promise<boolean> {
    try {
        const response = await fetchWhatsAppMessage(sessionId, "forward-message", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                messageId,
                to: toChatId
            })
        });
        const data = await response.json();
        return data.success;
    } catch {
        return false;
    }
}

/**
 * Delete a message
 */
export async function deleteMessage(
    sessionId: string,
    messageId: string,
    forEveryone: boolean = false
): Promise<boolean> {
    try {
        const response = await fetch(`${WPPCONNECT_URL}/api/${sessionId}/delete-message`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                messageId,
                forEveryone
            })
        });
        const data = await response.json();
        return data.success;
    } catch {
        return false;
    }
}

/**
 * Star/unstar a message
 */
export async function starMessage(
    sessionId: string,
    messageId: string,
    star: boolean = true
): Promise<boolean> {
    try {
        const response = await fetch(`${WPPCONNECT_URL}/api/${sessionId}/star-message`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                messageId,
                star
            })
        });
        const data = await response.json();
        return data.success;
    } catch {
        return false;
    }
}

/**
 * Archive/unarchive a chat
 */
export async function archiveChat(
    sessionId: string,
    chatId: string,
    archive: boolean = true
): Promise<boolean> {
    try {
        const response = await fetch(`${WPPCONNECT_URL}/api/${sessionId}/archive-chat`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                chatId,
                archive
            })
        });
        const data = await response.json();
        return data.success;
    } catch {
        return false;
    }
}

// ==============================
// CHAT MANAGEMENT FUNCTIONS
// (pin, mute, clear, delete, block — all implemented on the sidecar)
// ==============================

/** Pin or unpin a chat to the top of the list. */
export async function pinChat(
    sessionId: string,
    chatId: string,
    pin: boolean = true
): Promise<boolean> {
    try {
        const response = await fetch(`${WPPCONNECT_URL}/api/${sessionId}/pin-chat`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ chatId, pin })
        });
        if (!response.ok) return false;
        const data = await response.json();
        return !!data.success;
    } catch {
        return false;
    }
}

/**
 * Mute or unmute a chat.
 *
 * `duration` is a count and `unit` its unit, matching the WPPConnect
 * `sendMute(id, time, type)` signature (`'hours' | 'minutes' | 'year'`).
 * Unmuting is a separate call — WhatsApp has no negative duration.
 */
export async function muteChat(
    sessionId: string,
    chatId: string,
    options?: { duration?: number; unit?: "hours" | "minutes" | "year" }
): Promise<boolean> {
    try {
        const response = await fetch(`${WPPCONNECT_URL}/api/${sessionId}/send-mute`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                chatId,
                duration: options?.duration ?? 8,
                unit: options?.unit ?? "hours"
            })
        });
        if (!response.ok) return false;
        const data = await response.json();
        return !!data.success;
    } catch {
        return false;
    }
}

/** Clear all messages in a chat, optionally keeping starred ones. */
export async function clearChatMessages(
    sessionId: string,
    chatId: string,
    keepStarred: boolean = true
): Promise<boolean> {
    try {
        const response = await fetch(`${WPPCONNECT_URL}/api/${sessionId}/clear-chat`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ chatId, keepStarred })
        });
        if (!response.ok) return false;
        const data = await response.json();
        return !!data.success;
    } catch {
        return false;
    }
}

/** Delete a chat entirely (messages and the thread entry). */
export async function deleteChat(
    sessionId: string,
    chatId: string
): Promise<boolean> {
    try {
        const response = await fetch(`${WPPCONNECT_URL}/api/${sessionId}/delete-chat`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ chatId })
        });
        if (!response.ok) return false;
        const data = await response.json();
        return !!data.success;
    } catch {
        return false;
    }
}

/** Block (or unblock) a contact. */
export async function setContactBlocked(
    sessionId: string,
    contactId: string,
    blocked: boolean
): Promise<boolean> {
    try {
        const response = await fetch(
            `${WPPCONNECT_URL}/api/${sessionId}/${blocked ? "block-contact" : "unblock-contact"}`,
            {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ contactId })
            }
        );
        if (!response.ok) return false;
        const data = await response.json();
        return !!data.success;
    } catch {
        return false;
    }
}

// ==============================
// MESSAGE-LEVEL ACTIONS
// ==============================

/**
 * React to a message. An empty emoji removes the reaction.
 */
export async function sendReaction(
    sessionId: string,
    messageId: string,
    emoji: string
): Promise<boolean> {
    try {
        const response = await fetchWhatsAppMessage(sessionId, "react-message", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ messageId, reaction: emoji || "" })
        });
        if (!response.ok) return false;
        const data = await response.json();
        return !!data.success;
    } catch {
        return false;
    }
}

/**
 * Reject an incoming WhatsApp call. `callId` comes from the sidecar's
 * `incoming_call` socket event; omit it to reject every pending call.
 */
export async function rejectCall(
    sessionId: string,
    callId?: string
): Promise<boolean> {
    try {
        const response = await fetch(`${WPPCONNECT_URL}/api/${sessionId}/reject-call`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(callId ? { callId } : {})
        });
        if (!response.ok) return false;
        const data = await response.json();
        return !!data.success;
    } catch {
        return false;
    }
}

// ==============================
// GROUP ADMINISTRATION
// ==============================

export interface WPPGroupMember {
    id: string;
    name: string;
    isAdmin: boolean;
    isSuperAdmin: boolean;
}

export interface WPPGroupInfo {
    id: string;
    name?: string;
    description?: string;
    participants: WPPGroupMember[];
}

/** Fetch a group's member list with admin flags. */
export async function getGroupMembers(
    sessionId: string,
    groupId: string
): Promise<WPPGroupMember[]> {
    try {
        const response = await fetch(
            `${WPPCONNECT_URL}/api/${sessionId}/group-members/${encodeURIComponent(groupId)}`
        );
        if (!response.ok) return [];
        const data = await response.json();
        return Array.isArray(data.members) ? data.members : [];
    } catch {
        return [];
    }
}

/** Fetch a group's metadata (name, description, participants). */
export async function getGroupInfo(
    sessionId: string,
    groupId: string
): Promise<WPPGroupInfo | null> {
    try {
        const response = await fetch(
            `${WPPCONNECT_URL}/api/${sessionId}/group/${encodeURIComponent(groupId)}`
        );
        if (!response.ok) return null;
        const data = await response.json();
        return data.group || null;
    } catch {
        return null;
    }
}

/** Promote / demote a group member's admin role. */
export async function setGroupMemberRole(
    sessionId: string,
    groupId: string,
    participantId: string,
    promote: boolean
): Promise<boolean> {
    try {
        const response = await fetch(
            `${WPPCONNECT_URL}/api/${sessionId}/${promote ? "group-promote-participant" : "group-demote-participant"}`,
            {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ groupId, participantId })
            }
        );
        if (!response.ok) return false;
        const data = await response.json();
        return !!data.success;
    } catch {
        return false;
    }
}

/** Rename a group. */
export async function setGroupSubject(
    sessionId: string,
    groupId: string,
    subject: string
): Promise<boolean> {
    try {
        const response = await fetch(`${WPPCONNECT_URL}/api/${sessionId}/set-group-subject`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ groupId, subject })
        });
        if (!response.ok) return false;
        const data = await response.json();
        return !!data.success;
    } catch {
        return false;
    }
}

/** Change a group's description. */
export async function setGroupDescription(
    sessionId: string,
    groupId: string,
    description: string
): Promise<boolean> {
    try {
        const response = await fetch(`${WPPCONNECT_URL}/api/${sessionId}/set-group-description`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ groupId, description })
        });
        if (!response.ok) return false;
        const data = await response.json();
        return !!data.success;
    } catch {
        return false;
    }
}

/** Toggle whether only group admins can send messages. */
export async function setGroupAdminsOnly(
    sessionId: string,
    groupId: string,
    value: boolean
): Promise<boolean> {
    try {
        const response = await fetch(`${WPPCONNECT_URL}/api/${sessionId}/set-group-admins-only`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ groupId, value })
        });
        if (!response.ok) return false;
        const data = await response.json();
        return !!data.success;
    } catch {
        return false;
    }
}

/** Add a participant to a group. */
export async function addGroupParticipant(
    sessionId: string,
    groupId: string,
    participantPhone: string
): Promise<boolean> {
    try {
        const response = await fetch(`${WPPCONNECT_URL}/api/${sessionId}/group-add-participant`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ groupId, participantPhone })
        });
        if (!response.ok) return false;
        const data = await response.json();
        return !!data.success;
    } catch {
        return false;
    }
}

/** Remove a participant from a group. */
export async function removeGroupParticipant(
    sessionId: string,
    groupId: string,
    participantPhone: string
): Promise<boolean> {
    try {
        const response = await fetch(`${WPPCONNECT_URL}/api/${sessionId}/group-remove-participant`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ groupId, participantPhone })
        });
        if (!response.ok) return false;
        const data = await response.json();
        return !!data.success;
    } catch {
        return false;
    }
}

/** Get the group's join link (requires the session to be a group admin). */
export async function getGroupInviteLink(
    sessionId: string,
    groupId: string
): Promise<string | null> {
    try {
        const response = await fetch(
            `${WPPCONNECT_URL}/api/${sessionId}/group-invite-link/${encodeURIComponent(groupId)}`
        );
        if (!response.ok) return null;
        const data = await response.json();
        return data.link || null;
    } catch {
        return null;
    }
}

/** Leave a group. */
export async function leaveGroup(
    sessionId: string,
    groupId: string
): Promise<boolean> {
    try {
        const response = await fetch(`${WPPCONNECT_URL}/api/${sessionId}/leave-group`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ groupId })
        });
        if (!response.ok) return false;
        const data = await response.json();
        return !!data.success;
    } catch {
        return false;
    }
}

// ==============================
// CATALOG COLLECTIONS / CART / PRODUCT IMAGES
// ==============================

/** Raw collection record as returned by the /catalog/collections endpoint. */
export interface WPPCollection {
    id?: string | { id?: string; _serialized?: string };
    name?: string;
    products?: unknown[];
    [key: string]: unknown;
}

/**
 * Use the operator session only with the ERP. The sidecar receives a short
 * lived grant for one product capability and one WhatsApp session.
 */
export async function mutateWhatsAppCatalog(
    session: string,
    action: "create" | "update" | "delete",
    path: string,
    init: RequestInit
): Promise<Response> {
    const token = pb.authStore.token;
    if (!token) {
        return Response.json({ success: false, error: "Sign in to change the WhatsApp catalog" }, { status: 401 });
    }
    const authorization = await _nativeFetch("/api/whatsapp/catalog-authorization", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ session, action, accountEmail: accountScopeEmail() }),
        redirect: "error",
    });
    if (!authorization.ok) return authorization;
    const { grant } = await authorization.json();
    const headers = new Headers(init.headers);
    headers.set("X-WPP-Catalog-Grant", grant);
    return fetch(`${WPPCONNECT_URL}/api/${encodeURIComponent(session)}/catalog${path}`, {
        ...init, headers, redirect: "error",
    });
}

/** List catalog collections (each carries its product ids). */
export async function getCatalogCollections(
    sessionId: string
): Promise<WPPCollection[]> {
    try {
        const response = await fetch(`${WPPCONNECT_URL}/api/${sessionId}/catalog/collections`);
        if (!response.ok) return [];
        const data = await response.json();
        return Array.isArray(data.collections) ? data.collections : [];
    } catch {
        return [];
    }
}

/** Create a catalog collection from a set of product ids. */
export async function createCatalogCollection(
    sessionId: string,
    name: string,
    productIds: string[]
): Promise<boolean> {
    try {
        const response = await mutateWhatsAppCatalog(sessionId, "update", `/collections`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name, productIds })
        });
        if (!response.ok) return false;
        const data = await response.json();
        return !!data.success;
    } catch {
        return false;
    }
}

/** Rename a catalog collection and/or move products in or out of it. */
export async function editCatalogCollection(
    sessionId: string,
    collectionId: string,
    options: { name?: string; productsToAdd?: string[]; productsToRemove?: string[] }
): Promise<boolean> {
    try {
        const response = await mutateWhatsAppCatalog(
            sessionId, "update", `/collections/${encodeURIComponent(collectionId)}`,
            {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(options)
            }
        );
        if (!response.ok) return false;
        const data = await response.json();
        return !!data.success;
    } catch {
        return false;
    }
}

/** Delete a catalog collection. */
export async function deleteCatalogCollection(
    sessionId: string,
    collectionId: string
): Promise<boolean> {
    try {
        const response = await mutateWhatsAppCatalog(
            sessionId, "update", `/collections/${encodeURIComponent(collectionId)}`,
            { method: "DELETE" }
        );
        if (!response.ok) return false;
        const data = await response.json();
        return !!data.success;
    } catch {
        return false;
    }
}

/** Toggle the WhatsApp cart on the business catalog. */
export async function setCatalogCartEnabled(
    sessionId: string,
    enabled: boolean
): Promise<boolean> {
    try {
        const response = await mutateWhatsAppCatalog(sessionId, "update", `/cart-enabled`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ enabled })
        });
        if (!response.ok) return false;
        const data = await response.json();
        return !!data.success;
    } catch {
        return false;
    }
}

/** Add an extra image to a catalog product (the main image uses changeProductImage). */
export async function addCatalogProductImage(
    sessionId: string,
    productId: string,
    base64OrUrl: string
): Promise<boolean> {
    try {
        const isUrl = base64OrUrl.startsWith("http://") || base64OrUrl.startsWith("https://") || base64OrUrl.startsWith("/");
        const response = await mutateWhatsAppCatalog(
            sessionId, "update", `/products/${encodeURIComponent(productId)}/image`,
            {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(isUrl ? { imageUrl: base64OrUrl } : { base64: base64OrUrl })
            }
        );
        if (!response.ok) return false;
        const data = await response.json();
        return !!data.success;
    } catch {
        return false;
    }
}

/** Remove an extra catalog product image by its index. */
export async function removeCatalogProductImage(
    sessionId: string,
    productId: string,
    imageIndex: string
): Promise<boolean> {
    try {
        const response = await mutateWhatsAppCatalog(
            sessionId, "update", `/products/${encodeURIComponent(productId)}/image/${encodeURIComponent(imageIndex)}`,
            { method: "DELETE" }
        );
        if (!response.ok) return false;
        const data = await response.json();
        return !!data.success;
    } catch {
        return false;
    }
}

/** Raw contact record as returned by the WPPConnect /contacts endpoint */
interface WPPApiContact {
    id?: WPPApiId;
    name?: string;
    pushname?: string;
    isMyContact?: boolean;
    isGroup?: boolean;
}

/**
 * Get all contacts
 */
export async function getAllContacts(sessionId: string): Promise<WPPContact[]> {
    try {
        const response = await fetch(`${WPPCONNECT_URL}/api/${sessionId}/contacts`);
        if (!response.ok) return [];

        const data = await response.json();
        return (data.contacts || []).map((contact: WPPApiContact) => ({
            id: contact.id?._serialized || contact.id || '',
            name: contact.name || contact.pushname || '',
            pushname: contact.pushname || '',
            phone: contact.id?.user || '',
            isMyContact: contact.isMyContact || false,
            isGroup: contact.isGroup || false
        }));
    } catch {
        return [];
    }
}

/**
 * Check if a phone number is registered on WhatsApp
 */
export async function checkNumberStatus(
    sessionId: string,
    phone: string
): Promise<{ exists: boolean; jid?: string }> {
    try {
        const formattedPhone = phone.replace(/\D/g, '');
        const response = await fetch(`${WPPCONNECT_URL}/api/${sessionId}/check-number/${formattedPhone}`);
        if (!response.ok) return { exists: false };

        const data = await response.json();
        return {
            exists: data.exists || data.numberExists || false,
            jid: data.jid || data.id?._serialized || undefined
        };
    } catch {
        return { exists: false };
    }
}

// ==============================
// LABELS (CRM) FUNCTIONS
// ==============================

export interface WPPLabel {
    id: string;
    name: string;
    color: number;
    count?: number;
}

/**
 * Get all labels
 */
export async function getAllLabels(sessionId: string): Promise<WPPLabel[]> {
    try {
        const response = await fetch(`${WPPCONNECT_URL}/api/${sessionId}/labels`);
        if (!response.ok) return [];

        const data = await response.json();
        return data.labels || [];
    } catch {
        return [];
    }
}

/**
 * Get the chat ids a WhatsApp label is attached to
 * (used to show which labels are already on the open chat).
 */
export async function getLabelChatIds(
    sessionId: string,
    labelId: string
): Promise<string[]> {
    try {
        const response = await fetch(
            `${WPPCONNECT_URL}/api/${sessionId}/labels/${encodeURIComponent(labelId)}/chats`
        );
        if (!response.ok) return [];
        const data = await response.json();
        return Array.isArray(data.chats) ? data.chats.map(String) : [];
    } catch {
        return [];
    }
}

/**
 * Add a new label
 */
export async function addLabel(
    sessionId: string,
    name: string,
    color?: number
): Promise<boolean> {
    try {
        const response = await fetch(`${WPPCONNECT_URL}/api/${sessionId}/labels`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name, color })
        });
        const data = await response.json();
        return data.success;
    } catch {
        return false;
    }
}

/**
 * Add or remove a label from a chat
 */
export async function addOrRemoveLabel(
    sessionId: string,
    labelId: string,
    chatIds: string[],
    action: 'add' | 'remove' = 'add'
): Promise<boolean> {
    try {
        const response = await fetch(`${WPPCONNECT_URL}/api/${sessionId}/labels/${labelId}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ chatIds, action })
        });
        const data = await response.json();
        return data.success;
    } catch {
        return false;
    }
}

/**
 * Delete a label
 */
export async function deleteLabel(sessionId: string, labelId: string): Promise<boolean> {
    try {
        const response = await fetch(`${WPPCONNECT_URL}/api/${sessionId}/labels/${labelId}`, {
            method: "DELETE"
        });
        const data = await response.json();
        return data.success;
    } catch {
        return false;
    }
}

// ==============================
// BUSINESS PROFILE FUNCTIONS
// ==============================

export interface BusinessProfile {
    description?: string;
    email?: string;
    website?: string[];
    address?: string;
    categories?: string[];
}

/**
 * Get business profile (own or another contact's)
 */
export async function getBusinessProfile(
    sessionId: string = "luminila",
    chatId?: string
): Promise<BusinessProfile | null> {
    try {
        const url = chatId
            ? `${WPPCONNECT_URL}/api/${sessionId}/business-profile?chatId=${encodeURIComponent(chatId)}`
            : `${WPPCONNECT_URL}/api/${sessionId}/business-profile`;
        const response = await fetch(url);
        if (!response.ok) return null;

        const data = await response.json();
        return data.profile || null;
    } catch {
        return null;
    }
}

/**
 * Edit own business profile
 */
export async function editBusinessProfile(
    sessionId: string,
    profile: BusinessProfile
): Promise<boolean> {
    try {
        const response = await fetch(`${WPPCONNECT_URL}/api/${sessionId}/business-profile`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(profile)
        });
        const data = await response.json();
        return data.success;
    } catch {
        return false;
    }
}

// ==============================
// CATALOG FUNCTIONS
// ==============================

export interface CatalogProduct {
    id: string;
    name: string;
    description?: string;
    price?: number;
    priceAmount1000?: number;
    currency?: string;
    imageUrl?: string;
    url?: string;
    isHidden?: boolean;
    retailerId?: string;
    availability?: string;
    reviewStatus?: string;
}

/**
 * Get products from catalog
 */
export async function getCatalogProducts(
    sessionId: string,
    chatId?: string
): Promise<CatalogProduct[]> {
    try {
        const url = chatId
            ? `${WPPCONNECT_URL}/api/${sessionId}/catalog/products?chatId=${encodeURIComponent(chatId)}`
            : `${WPPCONNECT_URL}/api/${sessionId}/catalog/products`;
        const response = await fetch(url);
        if (!response.ok) return [];

        const data = await response.json();
        return data.products || [];
    } catch {
        return [];
    }
}

/**
 * Create a new product in catalog
 */
export async function createCatalogProduct(
    sessionId: string,
    product: {
        name: string;
        description?: string;
        price?: number;
        currency?: string;
        image?: string;
        imageBase64?: string;
        imageUrl?: string;
        url?: string;
        retailerId?: string;
        isHidden?: boolean;
    }
): Promise<{ success: boolean; productId?: string; error?: string }> {
    try {
        const payload = {
            ...product,
            image: product.image || product.imageBase64 || product.imageUrl || "",
        };
        const response = await mutateWhatsAppCatalog(sessionId, "create", `/products`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload)
        });
        const data = await response.json();
        const rawId = data.productId || data.result?.id;
        const resolvedId = typeof rawId === "object" && rawId !== null
            ? (rawId._serialized || rawId.id || String(rawId))
            : (rawId ? String(rawId) : undefined);
        return {
            success: !!data.success,
            productId: resolvedId,
            error: data.error,
        };
    } catch (err) {
        return { success: false, error: (err as Error)?.message || "Failed to create catalog product" };
    }
}

/**
 * Edit an existing product in WhatsApp Catalog
 */
export async function editCatalogProduct(
    sessionId: string,
    productId: string,
    options: {
        name?: string;
        description?: string;
        price?: number;
        currency?: string;
        isHidden?: boolean;
        url?: string;
        retailerId?: string;
        image?: string;
        imageBase64?: string;
        imageUrl?: string;
    }
): Promise<{ success: boolean; result?: unknown; error?: string }> {
    try {
        const response = await mutateWhatsAppCatalog(sessionId, "update", `/products/${encodeURIComponent(productId)}`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ options })
        });
        const data = await response.json();
        return { success: !!data.success, result: data.result, error: data.error };
    } catch (err) {
        return { success: false, error: (err as Error)?.message || "Failed to update catalog product" };
    }
}

/**
 * Delete a product from catalog
 */
export async function deleteCatalogProduct(
    sessionId: string,
    productId: string
): Promise<boolean> {
    try {
        const response = await mutateWhatsAppCatalog(sessionId, "delete", `/products/${encodeURIComponent(productId)}`, {
            method: "DELETE"
        });
        const data = await response.json();
        return !!data.success;
    } catch {
        return false;
    }
}

/**
 * Send an order message
 */
export async function sendCatalogOrder(
    sessionId: string,
    phone: string,
    items: { productId: string; quantity: number }[],
    options?: { orderText?: string }
): Promise<boolean> {
    try {
        const response = await fetchWhatsAppMessage(sessionId, "send-order", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ phone, items, options })
        });
        const data = await response.json();
        return data.success;
    } catch {
        return false;
    }
}


/**
 * Get all chats/conversations
 */
export interface WPPChat {
    id: string;
    name: string;
    isGroup: boolean;
    isCommunity?: boolean;
    isCommunityAnnounce?: boolean;
    isNewsletter?: boolean;
    parentGroup?: string | null;
    timestamp: number;
    unreadCount: number;
    profilePic?: string | null;
    lastMessage?: {
        body: string;
        timestamp: number;
    };
}

/** Raw chat record as returned by the WPPConnect /chats endpoint */
interface WPPApiChat {
    id?: WPPApiId;
    name?: string;
    isGroup?: boolean;
    isParentGroup?: boolean;
    isCommunity?: boolean;
    isCommunityAnnounce?: boolean;
    isNewsletter?: boolean;
    parentGroup?: string | null;
    t?: number;
    timestamp?: number;
    unreadCount?: number;
    lastMessage?: {
        type?: string;
        body?: string;
        t?: number;
        timestamp?: number;
    };
    contact?: {
        name?: string;
        pushname?: string;
        profilePicThumbObj?: { eurl?: string; img?: string; imgFull?: string };
    };
    profilePicThumbObj?: { eurl?: string; img?: string; imgFull?: string };
}

export async function getAllChats(sessionId: string): Promise<WPPChat[]> {
    try {
        const response = await fetch(`${WPPCONNECT_URL}/api/${sessionId}/chats`);
        if (!response.ok) return [];

        const data = await response.json();
        return (data.chats || []).map((chat: WPPApiChat) => {
            let lastMsgBody = "";
            if (chat.lastMessage) {
                if (chat.lastMessage.type === 'image') lastMsgBody = "📷 Photo";
                else if (chat.lastMessage.type === 'video') lastMsgBody = "🎥 Video";
                else if (chat.lastMessage.type === 'ptt' || chat.lastMessage.type === 'audio') lastMsgBody = "🎤 Voice message";
                else if (chat.lastMessage.type === 'document') lastMsgBody = "📄 Document";
                else if (chat.lastMessage.type === 'sticker') lastMsgBody = "💟 Sticker";
                else lastMsgBody = chat.lastMessage.body || "";
            }

            const idStr = chat.id?._serialized || (typeof chat.id === 'string' ? chat.id : '');
            const isGrp = Boolean(chat.isGroup || idStr.includes('@g.us'));
            const isNewsletter = Boolean(chat.isNewsletter || idStr.includes('@newsletter'));
            const nameLower = (chat.name || '').toLowerCase();
            const isComm = Boolean(chat.isCommunity || chat.isParentGroup || nameLower.includes('community'));
            const isCommAnnounce = Boolean(
                chat.isCommunityAnnounce ||
                (isGrp && (nameLower.includes('announcement') || nameLower.includes('announcements')))
            );
            const rawPic = chat.profilePicThumbObj?.eurl ||
                chat.profilePicThumbObj?.img ||
                chat.contact?.profilePicThumbObj?.eurl ||
                chat.contact?.profilePicThumbObj?.img ||
                (chat as Record<string, unknown>).icon ||
                (chat as { groupMetadata?: { icon?: string } }).groupMetadata?.icon ||
                (chat as { newsletterMetadata?: { icon?: string } }).newsletterMetadata?.icon ||
                null;

            return {
                id: idStr,
                name: chat.name || chat.contact?.pushname || chat.contact?.name || "Unknown",
                isGroup: isGrp,
                isCommunity: isComm,
                isCommunityAnnounce: isCommAnnounce,
                isNewsletter,
                parentGroup: chat.parentGroup || null,
                timestamp: chat.t || chat.timestamp || 0,
                unreadCount: chat.unreadCount || 0,
                profilePic: typeof rawPic === 'string' ? rawPic : null,
                lastMessage: chat.lastMessage ? {
                    body: lastMsgBody,
                    timestamp: chat.lastMessage.t || chat.lastMessage.timestamp || 0
                } : undefined
            };
        });
    } catch {
        return [];
    }
}

// Profile pictures are requested for every chat in the list. Without a cache
// and a concurrency cap a 100-chat load fires ~200 sidecar calls at once, trips
// the 300/min limiter, and those 429s also hit /api/status — which flips the UI
// to "WPPConnect Server Offline". Cache + a 4-way gate keeps it under.
const PROFILE_PIC_TTL_MS = 10 * 60 * 1000;
const PROFILE_PIC_MISS_TTL_MS = 60 * 1000;
const PROFILE_PIC_CONCURRENCY = 4;
const profilePicCache = new Map<string, { at: number; value: string | null }>();
let profilePicActive = 0;
const profilePicWaiters: Array<() => void> = [];

function acquireProfilePicSlot(): Promise<void> {
    if (profilePicActive < PROFILE_PIC_CONCURRENCY) {
        profilePicActive += 1;
        return Promise.resolve();
    }
    return new Promise((resolve) => profilePicWaiters.push(() => { profilePicActive += 1; resolve(); }));
}

function releaseProfilePicSlot(): void {
    const next = profilePicWaiters.shift();
    if (next) next();
    else if (profilePicActive > 0) profilePicActive -= 1;
}

/**
 * Get profile picture for a contact, group, community, or newsletter
 * Returns the direct URL (eurl) or data URI
 */
export async function getProfilePicture(sessionId: string, contactId: string): Promise<string | null> {
    const cacheKey = `${sessionId}:${contactId}`;
    const hit = profilePicCache.get(cacheKey);
    if (hit && Date.now() - hit.at < (hit.value ? PROFILE_PIC_TTL_MS : PROFILE_PIC_MISS_TTL_MS)) return hit.value;

    await acquireProfilePicSlot();
    let value: string | null = null;
    try {
        value = await fetchProfilePictureUncached(sessionId, contactId);
    } finally {
        releaseProfilePicSlot();
    }
    profilePicCache.set(cacheKey, { at: Date.now(), value });
    return value;
}

async function fetchProfilePictureUncached(sessionId: string, contactId: string): Promise<string | null> {
    try {
        const response = await fetch(`${WPPCONNECT_URL}/api/${sessionId}/profile-pic/${encodeURIComponent(contactId)}`);
        if (!response.ok) return null;

        const data = await response.json();
        if (!data.success || !data.profilePic) return null;

        // ProfilePicThumbObj has eurl (external URL) or img (base64)
        const pic = data.profilePic;
        let url: string | null = null;
        if (typeof pic === 'string') {
            url = pic;
        } else if (typeof pic === 'object' && pic !== null) {
            url = pic.eurl || pic.img || pic.imgFull || null;
        }

        if (url && typeof url === 'string') {
            const trimmed = url.trim();
            if (trimmed.startsWith('data:') || trimmed.startsWith('http')) {
                return trimmed;
            }
            if (/^[A-Za-z0-9+/=]{50,}$/.test(trimmed)) {
                return `data:image/jpeg;base64,${trimmed}`;
            }
            return trimmed;
        }
        return null;
    } catch (e) {
        console.error('Error fetching profile pic:', e);
        return null;
    }
}

/**
 * Download media from a message
 * Returns data URI (data:mimetype;base64,...)
 */
export async function downloadMedia(sessionId: string, messageId: string): Promise<string | null> {
    try {
        const response = await fetch(`${WPPCONNECT_URL}/api/${sessionId}/download-media`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ messageId })
        });

        if (!response.ok) {
            // Media expired, removed, or not available from WhatsApp servers
            return null;
        }

        const data = await response.json().catch(() => null);
        if (!data || !data.success) {
            return null;
        }

        return data.mediaUrl || null;
    } catch {
        return null;
    }
}

/** Raw message record as returned by the WPPConnect /messages endpoint */
interface WPPApiMessage {
    id?: WPPApiId;
    from?: string;
    to?: string;
    body?: string;
    caption?: string;
    type: string; // always present on WPPConnect message payloads
    t?: number;
    timestamp?: number;
    isGroupMsg?: boolean;
    fromMe?: boolean;
    /** WhatsApp acknowledgement level: 0 pending, 1 sent, 2 delivered, 3 read, 4 played. */
    ack?: number;
    notifyName?: string;
    stanzaId?: string;
    text?: string;
    participant?: string;
    deprecatedMms3Url?: string;
    mediaUrl?: string;
    mimetype?: string;
    filename?: string;
    thumbnail?: string;
    preview?: string;
    mediaData?: {
        preview?: string;
        thumbnail?: string;
    };
    sender?: {
        name?: string;
        pushname?: string;
        id?: WPPApiId;
    };
    quotedMsg?: WPPApiMessage;
    quotedMsgObj?: WPPApiMessage;
    /** True on the star field of starred transcripts. */
    star?: boolean;
    // Runtime-only fields on location / vcard / poll / order / product messages
    lat?: number;
    lng?: number;
    locationName?: string;
    address?: string;
    vcard?: string;
    vcardFormattedName?: string;
    vcardList?: Array<{ vcard?: string; displayName?: string }>;
    pollName?: string;
    pollOptions?: unknown;
    isEnded?: boolean;
    /** Order/cart message payload (title/item count/total). */
    total?: number;
    itemCount?: number;
    catalogProductId?: string;
    productData?: { name?: string; priceAmount1000?: number; currency?: string; pictureUrl?: string; productImage?: string };
    productImage?: string;
    productImageInitialDigest?: unknown;
}

/**
 * Get messages from a specific chat
 */
export async function getChatMessages(
    sessionId: string,
    chatId: string,
    count = 20,
    beforeId?: string
): Promise<WPPMessage[]> {
    try {
        // `before` pages backwards through history: count messages older than
        // the given id (sidecar forwards it as direction:'before').
        const query = beforeId
            ? `count=${count}&before=${encodeURIComponent(beforeId)}`
            : `count=${count}`;
        const response = await fetch(`${WPPCONNECT_URL}/api/${sessionId}/messages/${encodeURIComponent(chatId)}?${query}`);
        if (!response.ok) return [];

        const data = await response.json();
        return (data.messages || [])
            // Filter out system/notification messages that don't have readable content
            .filter((msg: WPPApiMessage) => {
                const systemTypes = ['e2e_notification', 'notification_template', 'gp2', 'protocol', 'ciphertext', 'revoked'];
                // Keep message if it's not a system type, or if it has actual body content
                if (systemTypes.includes(msg.type)) {
                    // Check if body is just an internal ID (like 277798686064737@lid)
                    const bodyIsInternalId = typeof msg.body === 'string' && /^\d+@\w+$/.test(msg.body);
                    return !bodyIsInternalId;
                }
                return true;
            })
            .map((msg: WPPApiMessage) => {
                const isMediaType = ['image', 'sticker', 'video', 'ptt', 'audio', 'document'].includes(msg.type);

                // Helper to detect if content is base64 data (should not be displayed as text)
                const isBase64Content = (str: string) => {
                    if (!str || typeof str !== 'string') return false;
                    const clean = str.trim();
                    // Base64 image/media content is usually long or has common base64 prefixes/character sets
                    return clean.length > 500 || clean.startsWith('data:') || clean.startsWith('/9j/') || clean.startsWith('UklGR') || clean.startsWith('iVBOR') || /^[A-Za-z0-9+/=]{100,}$/.test(clean);
                };

                // Get body - filter out base64 content and internal IDs
                let body = '';
                if (isMediaType) {
                    body = msg.caption || '';
                } else {
                    const candidateBody = msg.body || msg.caption || '';
                    body = isBase64Content(candidateBody) ? '' : candidateBody;
                }

                // Parse quoted message if present
                let quotedMsg = undefined;
                const quoted = msg.quotedMsg || msg.quotedMsgObj;
                if (quoted) {
                    const quotedIsMedia = ['image', 'sticker', 'video', 'ptt', 'audio', 'document'].includes(quoted.type);

                    // Extract inline thumbnail for media quotes (WhatsApp Web includes base64 preview in body/preview/thumbnail)
                    let thumbnail = '';
                    if (quotedIsMedia) {
                        const rawThumb = quoted.thumbnail ||
                            quoted.preview ||
                            quoted.mediaData?.preview ||
                            quoted.mediaData?.thumbnail ||
                            (quoted.type === 'image' || quoted.type === 'sticker' || quoted.type === 'video' ? quoted.body : '');

                        if (typeof rawThumb === 'string' && rawThumb.length > 20) {
                            const trimmed = rawThumb.trim();
                            if (trimmed.startsWith('data:')) {
                                thumbnail = trimmed;
                            } else if (trimmed.startsWith('/9j/')) {
                                thumbnail = `data:image/jpeg;base64,${trimmed}`;
                            } else if (trimmed.startsWith('UklGR')) {
                                thumbnail = `data:image/webp;base64,${trimmed}`;
                            } else if (trimmed.startsWith('iVBOR')) {
                                thumbnail = `data:image/png;base64,${trimmed}`;
                            } else if (/^[A-Za-z0-9+/=]{20,}$/.test(trimmed)) {
                                const mime = quoted.mimetype || (quoted.type === 'sticker' ? 'image/webp' : 'image/jpeg');
                                thumbnail = `data:${mime};base64,${trimmed}`;
                            }
                        }
                    }

                    // Get the quoted body, filtering out internal IDs and base64
                    let quotedBody = '';
                    if (quotedIsMedia) {
                        quotedBody = quoted.caption || `[${quoted.type}]`;
                    } else {
                        const candidateBody = quoted.body || quoted.caption || quoted.text || '';
                        // Filter out WhatsApp internal IDs (contain @lid, @c.us, @g.us, etc.) and base64
                        const isQuotedInternalId = typeof candidateBody === 'string' &&
                            (candidateBody.includes('@lid') || candidateBody.includes('@c.us') || candidateBody.includes('@g.us') ||
                                /^\d+@\w+$/.test(candidateBody));
                        quotedBody = (isQuotedInternalId || isBase64Content(candidateBody)) ? '' : candidateBody;
                    }

                    // Resolve quoted message ID safely as a clean string (prevent [object Object])
                    let resolvedQuotedId = '';
                    if (typeof quoted.id === 'string') {
                        resolvedQuotedId = quoted.id;
                    } else if (quoted.id && typeof quoted.id === 'object') {
                        const qIdObj = quoted.id as Record<string, unknown>;
                        resolvedQuotedId = (typeof qIdObj._serialized === 'string' ? qIdObj._serialized : (typeof qIdObj.id === 'string' ? qIdObj.id : ''));
                    }
                    if (!resolvedQuotedId && quoted.stanzaId) {
                        resolvedQuotedId = String(quoted.stanzaId);
                    }

                    // Avoid encrypted whatsapp.net CDN URLs that reject browser GET requests with 403
                    const validMediaUrl = thumbnail || (typeof quoted.mediaUrl === 'string' && quoted.mediaUrl.startsWith('http') && !quoted.mediaUrl.includes('whatsapp.net') ? quoted.mediaUrl : '');

                    quotedMsg = {
                        id: resolvedQuotedId,
                        body: quotedBody || (quotedIsMedia ? `[${quoted.type}]` : '[Message]'),
                        type: quoted.type || 'chat',
                        caption: quoted.caption || '',
                        sender: quoted.sender?.pushname || quoted.sender?.name || quoted.notifyName ||
                            quoted.participant?.split('@')[0] || '',
                        mediaUrl: validMediaUrl,
                        thumbnail: thumbnail || '',
                        mimetype: quoted.mimetype || ''
                    };
                }

                return {
                    id: msg.id?._serialized || msg.id,
                    from: msg.from,
                    to: msg.to,
                    body,
                    timestamp: msg.t || msg.timestamp || 0,
                    isGroupMsg: msg.isGroupMsg || false,
                    fromMe: msg.fromMe || msg.id?.fromMe || false,
                    ack: typeof msg.ack === 'number' ? msg.ack : 0,
                    type: msg.type || 'chat',
                    caption: msg.caption || '',
                    // DON'T use msg.body as fallback - it contains raw base64 for images
                    // Let the frontend call downloadMedia instead
                    mediaUrl: msg.deprecatedMms3Url || (typeof msg.mediaUrl === 'string' && msg.mediaUrl.startsWith('http') ? msg.mediaUrl : ''),
                    mimetype: msg.mimetype || '',
                    filename: msg.filename || '',
                    sender: {
                        name: msg.sender?.name || msg.notifyName || '',
                        pushname: msg.sender?.pushname || msg.notifyName || '',
                        phone: msg.sender?.id?.user || ''
                    },
                    quotedMsg,
                    star: !!msg.star,
                    // Structured payloads: keep them on the projection so the
                    // transcript can render location pins, contacts, polls,
                    // orders and product cards natively instead of blank text.
                    location: msg.type === 'location'
                        ? {
                            lat: Number(msg.lat) || 0,
                            lng: Number(msg.lng) || 0,
                            name: msg.locationName || '',
                            address: msg.address || '',
                        }
                        : undefined,
                    vcard: (msg.type === 'vcard' || msg.type === 'multi_vcard')
                        ? {
                            name: msg.vcardFormattedName || msg.vcardList?.[0]?.displayName || '',
                            vcard: msg.vcard || msg.vcardList?.[0]?.vcard || '',
                        }
                        : undefined,
                    poll: msg.type === 'poll_creation'
                        ? {
                            name: msg.pollName || msg.caption || msg.body || 'Poll',
                            options: Array.isArray(msg.pollOptions) ? msg.pollOptions.map(String) : [],
                            isEnded: !!msg.isEnded,
                        }
                        : undefined,
                    order: msg.type === 'order'
                        ? {
                            title: msg.pollName || msg.caption || '',
                            itemCount: Number(msg.itemCount) || 0,
                            total: Number(msg.total) || 0,
                            currency: 'INR',
                        }
                        : undefined,
                    product: msg.type === 'product'
                        ? {
                            name: msg.productData?.name || msg.caption || '',
                            price: msg.productData?.priceAmount1000 ? msg.productData.priceAmount1000 / 1000 : Number(msg.total) || 0,
                            currency: msg.productData?.currency || 'INR',
                            image: msg.productData?.pictureUrl || msg.productImage || '',
                        }
                        : undefined,
                };
            });
    } catch {
        return [];
    }
}

/**
 * Send a text message
 */
export async function sendMessage(
    sessionId: string,
    phone: string,
    message: string
): Promise<boolean> {
    return (await sendMessageDetailed(sessionId, phone, message)).ok;
}

/**
 * Send a text message and return the server message id when the sidecar reports
 * one. The chat view uses the id to attach the delivery/read receipts that the
 * sidecar pushes for that message.
 */
export async function sendMessageDetailed(
    sessionId: string,
    phone: string,
    message: string
): Promise<{ ok: boolean; id: string | null }> {
    try {
        // If phone is already a chat ID (contains @), use it as-is
        // Otherwise, format as phone number (remove non-digits)
        const chatIdOrPhone = phone.includes('@')
            ? phone
            : phone.replace(/\D/g, "");

        const response = await fetchWhatsAppMessage(sessionId, "send-message", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                phone: chatIdOrPhone,
                message,
                isGroup: phone.includes('@g.us'),
            }),
        });

        if (!response.ok) return { ok: false, id: null };

        let id: string | null = null;
        try {
            const data = await response.json();
            const result = (data as { result?: unknown })?.result;
            if (typeof result === 'string') {
                id = result;
            } else if (result && typeof result === 'object') {
                const rawId = (result as { id?: unknown }).id as { _serialized?: string } | string | undefined;
                id = typeof rawId === 'string' ? rawId : rawId?._serialized || null;
            }
        } catch {
            /* a body without a result is still a successful send */
        }
        return { ok: true, id };
    } catch (err) {
        console.error("Failed to send message:", err);
        return { ok: false, id: null };
    }
}

/**
 * Send order confirmation message
 */
export async function sendOrderConfirmation(
    sessionId: string,
    phone: string,
    orderDetails: {
        orderId: string;
        items: { name: string; quantity: number; price: number }[];
        total: number;
    }
): Promise<boolean> {
    const itemsList = orderDetails.items
        .map((item) => `• ${item.name} x${item.quantity} - ₹${item.price.toLocaleString("en-IN")}`)
        .join("\n");

    const message = `🛍️ *Order Confirmation*

Order ID: *${orderDetails.orderId}*

*Items:*
${itemsList}

*Total: ₹${orderDetails.total.toLocaleString("en-IN")}*

Thank you for your order! We'll update you when it ships.`;

    return sendMessage(sessionId, phone, message);
}

/**
 * Send shipping update message
 */
export async function sendShippingUpdate(
    sessionId: string,
    phone: string,
    orderDetails: {
        orderId: string;
        trackingId?: string;
        estimatedDelivery?: string;
    }
): Promise<boolean> {
    const message = `📦 *Shipping Update*

Your order *${orderDetails.orderId}* has been shipped!

${orderDetails.trackingId ? `Tracking ID: ${orderDetails.trackingId}` : ""}
${orderDetails.estimatedDelivery ? `Expected Delivery: ${orderDetails.estimatedDelivery}` : ""}`;

    return sendMessage(sessionId, phone, message);
}

/**
 * Get unread messages
 */
export async function getUnreadMessages(sessionId: string): Promise<WPPMessage[]> {
    try {
        const response = await fetch(`${WPPCONNECT_URL}/api/${sessionId}/unread-messages`);
        if (!response.ok) return [];

        const data = await response.json();
        return data.messages || [];
    } catch {
        return [];
    }
}

/**
 * Parse order from message text
 * Looks for patterns like "order: item1, item2" or product SKUs
 */
export function parseOrderFromMessage(message: string): {
    isOrder: boolean;
    items: string[];
    customerIntent: string;
} {
    const lowerMessage = message.toLowerCase();

    // Check for order keywords
    const orderKeywords = ["order", "buy", "purchase", "want", "need", "book", "interested"];
    const hasOrderIntent = orderKeywords.some((kw) => lowerMessage.includes(kw));

    // Extract potential SKUs
    const skuPattern = /[A-Z0-9]{2,4}-[A-Z0-9]{2,4}-\d{2,4}(-[A-Z0-9]+)?/gi;
    const skus = message.match(skuPattern) || [];

    // Extract product mentions
    const productKeywords = ["earring", "necklace", "bracelet", "ring", "anklet", "chain", "pendant"];
    const mentionedProducts = productKeywords.filter((pk) => lowerMessage.includes(pk));

    const items = [...skus, ...mentionedProducts];

    return {
        isOrder: hasOrderIntent && items.length > 0,
        items,
        customerIntent: hasOrderIntent ? "purchase" : "inquiry",
    };
}

/**
 * Generate auto-reply based on message content
 */
export function generateAutoReply(
    message: string,
    products: { name: string; price: number; sku: string }[]
): string | null {
    const lowerMessage = message.toLowerCase();

    // Price inquiry
    if (lowerMessage.includes("price") || lowerMessage.includes("cost") || lowerMessage.includes("rate")) {
        const priceList = products
            .slice(0, 5)
            .map((p) => `• ${p.name}: ₹${p.price.toLocaleString("en-IN")}`)
            .join("\n");

        return `Here are our popular items:\n\n${priceList}\n\nReply with the product name to order!`;
    }

    // Availability check
    if (lowerMessage.includes("available") || lowerMessage.includes("stock") || lowerMessage.includes("have")) {
        return "Yes, we have these items in stock! Would you like to place an order? Reply with the product name.";
    }

    // Greeting
    if (lowerMessage.match(/^(hi|hello|hey|good morning|good evening)/)) {
        return "Hello! 👋 Welcome! How can I help you today?\n\nReply with 'catalog' to see our collection.";
    }

    // Catalog request
    if (lowerMessage.includes("catalog") || lowerMessage.includes("collection") || lowerMessage.includes("products")) {
        return "Reply with what you are looking for, or ask for our latest collection! 🛍️";
    }

    return null;
}

/**
 * WhatsApp session state management
 */
/**
 * Request Pairing Code for Phone Login
 */
export async function requestPairingCode(sessionId: string, phone: string): Promise<{ code: string; session: string } | null> {
    try {
        const response = await fetch(`${WPPCONNECT_URL}/api/${sessionId}/pair-phone`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ phone })
        });
        const data = await response.json();
        return data.success ? { code: data.code, session: data.session || data.phoneSession || sessionId } : null;
    } catch {
        return null;
    }
}

/**
 * Generate a tenant-scoped WPPConnect session identifier based on admin ID or email.
 * Uses the full normalized identity when deriving the multi-account profile name.
 */
export function getTenantWhatsAppSessionId(adminIdentifier?: string): string {
    // Single-account mode has exactly one WhatsApp session: the legacy
    // `luminila` profile the sidecar auto-restores on boot. Deriving a
    // per-identifier name there orphaned that linked session (the UI fell back
    // to a fresh QR), and call sites disagreed on the identifier (user id vs
    // email), so they polled different sessions for the same account.
    if (isSingleAccountMode()) {
        return "luminila";
    }
    if (!adminIdentifier || !adminIdentifier.trim()) {
        return "luminila";
    }
    // Use a new namespace so a tenant cannot adopt an ambiguous legacy profile.
    const ident = adminIdentifier.trim().toLowerCase();
    return `wpp2_${SHA256(ident).toString().slice(0, 56)}`;
}

export class WhatsAppManager {
    private sessionId: string = "";
    private pollInterval: NodeJS.Timeout | null = null;
    private messageCallback: ((messages: WPPMessage[]) => void) | null = null;

    constructor(sessionId: string = "") {
        this.sessionId = sessionId || "";
    }

    setSessionId(id: string) {
        this.sessionId = id || "";
    }

    /** Public read access to the active session id, auto-resolving tenant when unset. */
    getSessionIdSafe(): string {
        if (this.sessionId && this.sessionId !== "luminila" && this.sessionId !== "wpp_default") {
            return this.sessionId;
        }
        try {
            const tenant = typeof accountScopeEmail === "function" ? accountScopeEmail() : "";
            return getTenantWhatsAppSessionId(tenant);
        } catch {
            return this.sessionId || "luminila";
        }
    }

    async connect(forceNew = false): Promise<boolean> {
        const session = await startSession(this.getSessionIdSafe(), forceNew);
        return !!session;
    }

    async disconnect(): Promise<void> {
        await closeSession(this.getSessionIdSafe());
        this.stopPolling();
    }

    async resetSession(): Promise<boolean> {
        const ok = await resetSession(this.getSessionIdSafe());
        this.stopPolling();
        return ok;
    }

    async getStatus(): Promise<WPPSession["status"]> {
        return getSessionStatus(this.getSessionIdSafe());
    }

    async getDetailedStatus(): Promise<DetailedSessionStatus> {
        return getDetailedSessionStatus(this.getSessionIdSafe());
    }

    async getQR(): Promise<string | null> {
        return getSessionQR(this.getSessionIdSafe());
    }

    async requestPairingCode(phone: string): Promise<{ code: string; session: string } | null> {
        return requestPairingCode(this.getSessionIdSafe(), phone);
    }

    async sendMessage(phone: string, message: string): Promise<boolean> {
        return sendMessage(this.getSessionIdSafe(), phone, message);
    }

    async sendMessageDetailed(phone: string, message: string): Promise<{ ok: boolean; id: string | null }> {
        return sendMessageDetailed(this.getSessionIdSafe(), phone, message);
    }

    async getChats(): Promise<WPPChat[]> {
        return getAllChats(this.getSessionIdSafe());
    }

    async getMessages(chatId: string, count = 20, beforeId?: string): Promise<WPPMessage[]> {
        return getChatMessages(this.getSessionIdSafe(), chatId, count, beforeId);
    }

    async downloadMedia(messageId: string): Promise<string | null> {
        return downloadMedia(this.getSessionIdSafe(), messageId);
    }

    async getProfilePic(contactId: string): Promise<string | null> {
        return getProfilePicture(this.getSessionIdSafe(), contactId);
    }

    async sendOrderConfirmation(
        phone: string,
        order: Parameters<typeof sendOrderConfirmation>[2]
    ): Promise<boolean> {
        return sendOrderConfirmation(this.getSessionIdSafe(), phone, order);
    }

    async sendImage(chatId: string, base64OrUrl: string, caption?: string, filename?: string): Promise<boolean> {
        return sendImage(this.getSessionIdSafe(), chatId, base64OrUrl, caption, filename);
    }

    async sendStatusText(text: string, options?: { backgroundColor?: string; font?: number }): Promise<boolean> {
        return sendStatusText(this.getSessionIdSafe(), text, options);
    }

    async sendStatusImage(base64OrUrl: string, caption?: string): Promise<boolean> {
        return sendStatusImage(this.getSessionIdSafe(), base64OrUrl, caption);
    }

    async sendFile(chatId: string, base64: string, filename: string, caption?: string): Promise<boolean> {
        return sendFile(this.getSessionIdSafe(), chatId, base64, filename, caption);
    }

    async sendAudio(
        chatId: string,
        base64Audio: string,
        options?: { ptt?: boolean; filename?: string; mimetype?: string }
    ): Promise<boolean> {
        return sendAudio(this.getSessionIdSafe(), chatId, base64Audio, options);
    }

    async sendVideo(chatId: string, base64Video: string, filename?: string, caption?: string): Promise<boolean> {
        return sendVideo(this.getSessionIdSafe(), chatId, base64Video, filename, caption);
    }

    async markAsRead(chatId: string): Promise<boolean> {
        return markAsRead(this.getSessionIdSafe(), chatId);
    }

    async setTyping(chatId: string, isTyping: boolean): Promise<boolean> {
        return setTyping(this.getSessionIdSafe(), chatId, isTyping);
    }

    async replyToMessage(chatId: string, message: string, replyToMessageId: string): Promise<boolean> {
        return replyToMessage(this.getSessionIdSafe(), chatId, message, replyToMessageId);
    }

    async forwardMessage(messageId: string, toChatId: string): Promise<boolean> {
        return forwardMessage(this.getSessionIdSafe(), messageId, toChatId);
    }

    async deleteMessage(messageId: string, forEveryone: boolean = false): Promise<boolean> {
        return deleteMessage(this.getSessionIdSafe(), messageId, forEveryone);
    }

    startPolling(callback: (messages: WPPMessage[]) => void, intervalMs = 5000): void {
        this.messageCallback = callback;
        this.pollInterval = setInterval(async () => {
            const messages = await getUnreadMessages(this.getSessionIdSafe());
            if (messages.length > 0 && this.messageCallback) {
                this.messageCallback(messages);
            }
        }, intervalMs);
    }

    stopPolling(): void {
        if (this.pollInterval) {
            clearInterval(this.pollInterval);
            this.pollInterval = null;
        }
    }
}

// Singleton instance
export const whatsappManager = new WhatsAppManager();
