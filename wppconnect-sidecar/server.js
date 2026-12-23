/**
 * WPPConnect Sidecar Server
 * Lightweight WhatsApp API server for Luminila
 */

const express = require('express');
const cors = require('cors');
const http = require('http');
const { Server } = require('socket.io');
const QRCode = require('qrcode');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const dns = require('dns').promises;
const { execSync } = require('child_process');
const { MESSAGE_ACTIONS, verifyMessageGrant } = require('./message-authorization');
const { catalogGrantKey, verifyCatalogGrant } = require('./catalog-authorization');

// Configuration
const PORT = process.env.WPPCONNECT_PORT || 21465;
// No default token: a shipped literal would be readable by anyone with the app.
// The desktop shell generates one per launch; developer runs must set it.
const SECRET_KEY = (process.env.WPPCONNECT_SECRET || '').trim();
if (SECRET_KEY.length < 16) {
    console.error('[sidecar] WPPCONNECT_SECRET must be set to at least 16 characters. Refusing to start with a default or short token.');
    process.exit(1);
}

const CATALOG_GRANT_KEY = catalogGrantKey(process.env.WPP_CATALOG_GRANT_KEY, SECRET_KEY);

function requireCatalogGrant(action) {
    return (req, res, next) => {
        if (!CATALOG_GRANT_KEY) {
            return res.status(503).json({ success: false, error: 'Catalog authorization is not configured' });
        }
        if (!verifyCatalogGrant(CATALOG_GRANT_KEY, req.params.session, action, req.get('X-WPP-Catalog-Grant'))) {
            return res.status(403).json({ success: false, error: 'Catalog authorization denied' });
        }
        next();
    };
}

function safeEqual(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
    let diff = 0;
    for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
    return diff === 0;
}

// --- In-process rate limiting (SIDE-5) --------------------------------------
// The sidecar listens on loopback, so any local process can reach it. Cap both
// HTTP requests and socket handshakes per source address; a Map of timestamps
// per bucket is enough and needs no dependency.
const RATE_WINDOW_MS = 60_000;
const RATE_MAX_REQUESTS = Number(process.env.WPP_RATE_LIMIT_MAX || 300);
const RATE_MAX_HANDSHAKES = Number(process.env.WPP_RATE_LIMIT_HANDSHAKE_MAX || 60);
const rateBuckets = new Map();

function rateLimitExceeded(bucketKey, max) {
    const now = Date.now();
    const recent = (rateBuckets.get(bucketKey) || []).filter((t) => now - t < RATE_WINDOW_MS);
    if (recent.length >= max) {
        rateBuckets.set(bucketKey, recent);
        return true;
    }
    recent.push(now);
    rateBuckets.set(bucketKey, recent);
    return false;
}

// Drop idle buckets so a long-running sidecar cannot grow the map without bound.
setInterval(() => {
    const now = Date.now();
    for (const [key, stamps] of rateBuckets) {
        if (!stamps.some((t) => now - t < RATE_WINDOW_MS)) rateBuckets.delete(key);
    }
}, RATE_WINDOW_MS).unref();

// Tokens directory: securely stored in user home to prevent git contamination and exFAT volume locks
const TOKENS_BASE_DIR = process.env.WPP_TOKENS_DIR || path.join(os.homedir(), '.luminila', 'wpp_tokens');
try {
    if (!fs.existsSync(TOKENS_BASE_DIR)) {
        fs.mkdirSync(TOKENS_BASE_DIR, { recursive: true });
    }
} catch (e) {
    console.error('Failed to initialize tokens directory:', e.message);
}

function getSessionTokenPath(sessionName) {
    return path.join(TOKENS_BASE_DIR, sessionName);
}

function killOrphanedSessionBrowsers(sessionName) {
    if (process.platform !== 'win32') return;
    try {
        const out = execSync('powershell "Get-WmiObject Win32_Process -Filter \\"Name=\'chrome.exe\'\\" | Select-Object ProcessId, CommandLine | ConvertTo-Json"', { encoding: 'utf-8', timeout: 5000 });
        const list = JSON.parse(out || '[]');
        const items = Array.isArray(list) ? list : [list];
        const sessionPath = path.resolve(getSessionTokenPath(sessionName));
        // Match the FULL --user-data-dir value with a boundary. Substring
        // matching on the session name killed unrelated Chrome windows whose
        // command line merely contained it (SIDE-13).
        const needles = [
            `--user-data-dir=${sessionPath}`,
            `--user-data-dir=${sessionPath.split(path.sep).join('/')}`,
        ].map((needle) => needle.toLowerCase());
        const ownsProfile = (commandLine) => {
            if (!commandLine) return false;
            const lower = String(commandLine).toLowerCase();
            return needles.some((needle) => {
                let index = lower.indexOf(needle);
                while (index !== -1) {
                    const next = lower[index + needle.length];
                    // End of the command line, a closing quote, or the next argument.
                    if (next === undefined || next === '"' || next === "'" || /\s/.test(next)) return true;
                    index = lower.indexOf(needle, index + 1);
                }
                return false;
            });
        };
        const orphaned = items.filter(i => ownsProfile(i.CommandLine));
        for (const item of orphaned) {
            try {
                process.kill(item.ProcessId, 'SIGKILL');
            } catch {}
        }
    } catch { /* ignore */ }
}

async function cleanSessionTokens(sessionName) {
    killOrphanedSessionBrowsers(sessionName);
    const sessionPath = getSessionTokenPath(sessionName);
    const dataJson = path.join(TOKENS_BASE_DIR, `${sessionName}.data.json`);
    const qrPng = path.join(TOKENS_BASE_DIR, `${sessionName}_qr.png`);
    for (let attempt = 0; attempt < 5; attempt++) {
        try {
            if (fs.existsSync(sessionPath)) {
                fs.rmSync(sessionPath, { recursive: true, force: true });
            }
            if (fs.existsSync(dataJson)) {
                fs.rmSync(dataJson, { force: true });
            }
            if (fs.existsSync(qrPng)) {
                fs.rmSync(qrPng, { force: true });
            }
            break;
        } catch (e) {
            await new Promise(r => setTimeout(r, 600));
        }
    }
}

function removeStaleProfileLocks(sessionName) {
    killOrphanedSessionBrowsers(sessionName);
    const sessionPath = getSessionTokenPath(sessionName);
    const lockFiles = [
        'SingletonLock', 'SingletonCookie', 'SingletonSocket', 'lockfile',
        path.join('Default', 'lockfile'),
        path.join('Default', 'SingletonLock'),
        path.join('Default', 'SingletonCookie'),
        path.join('Default', 'SingletonSocket')
    ];
    for (const lock of lockFiles) {
        const lockPath = path.join(sessionPath, lock);
        try {
            if (fs.existsSync(lockPath)) {
                fs.unlinkSync(lockPath);
            }
        } catch { /* ignore */ }
    }
}

const app = express();
const server = http.createServer(app);

// Origin allowlist: the sidecar controls a live WhatsApp account, so arbitrary
// websites open in the user's browser must not be able to drive it.
const EXTRA_ORIGINS = (process.env.WPP_ALLOWED_ORIGINS || '')
    .split(',').map(o => o.trim()).filter(Boolean);
const TRUSTED_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1|tauri\.localhost)(:\d+)?$/i;
function isAllowedOrigin(origin) {
    // Same-machine server-to-server calls (Next.js API routes, scripts) send no Origin
    if (!origin) return true;
    return TRUSTED_ORIGIN.test(origin) || origin === 'tauri://localhost' || EXTRA_ORIGINS.includes(origin);
}
const corsOrigin = (origin, cb) => cb(null, isAllowedOrigin(origin));

const io = new Server(server, {
    cors: { origin: corsOrigin, methods: ['GET', 'POST'] }
});

// Session-scoped event rooms (SIDE-14/WA-1). Every socket must name the
// sessions it cares about; the old all-sessions stream leaked every tenant's
// messages to any socket holding the shared sidecar token.
const SESSION_ROOM_PREFIX = 'wpp:session:';
const sessionRoom = (name) => `${SESSION_ROOM_PREFIX}${name}`;

function emitSessionEvent(names, event, data = {}) {
    for (const name of names) {
        const payload = { session: name, ...data };
        io.to(sessionRoom(name)).emit(event, payload);
    }
}

io.use((socket, next) => {
    const address = socket.handshake.address || 'unknown';
    if (rateLimitExceeded(`socket:${address}`, RATE_MAX_HANDSHAKES)) {
        return next(new Error('Too many connection attempts'));
    }
    // Header/token payload only: a query-string token (?token=) leaks into
    // logs and URLs (SIDE-4).
    const token = socket.handshake.auth?.token;
    if (!token || !safeEqual(String(token), SECRET_KEY)) {
        return next(new Error('Unauthorized: Invalid sidecar socket token'));
    }
    next();
});

app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin && !isAllowedOrigin(origin)) {
        return res.status(403).json({ success: false, error: 'Origin not allowed' });
    }
    if (origin && (origin.includes('localhost') || origin.includes('tauri'))) {
        res.header('Access-Control-Allow-Private-Network', 'true');
    }
    next();
});

app.use(cors({
    origin: corsOrigin,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'X-Api-Key', 'X-WPP-Catalog-Grant', 'X-WPP-Message-Grant'],
    // Auth is the Authorization/x-api-key header, never a cookie, so credentialed
    // CORS is not needed and only widens what a local page can do (SIDE-8).
    credentials: false
}));

// Require Bearer token authentication for all /api endpoints
function requireSidecarAuth(req, res, next) {
    if (req.method === 'OPTIONS') return next();

    const authHeader = req.headers.authorization || '';
    // Authorization / x-api-key only. Query-string tokens leak into URLs, logs
    // and browser history (SIDE-4).
    const token = authHeader.startsWith('Bearer ')
        ? authHeader.slice(7).trim()
        : req.headers['x-api-key'];

    if (!token || !safeEqual(String(token), SECRET_KEY)) {
        return res.status(401).json({ success: false, error: 'Unauthorized: Invalid or missing sidecar API token' });
    }
    next();
}

app.use('/api', (req, res, next) => {
    const address = req.socket.remoteAddress || 'unknown';
    if (rateLimitExceeded(`api:${address}`, RATE_MAX_REQUESTS)) {
        return res.status(429).json({ success: false, error: 'Too many requests' });
    }
    next();
});

app.use('/api', requireSidecarAuth);

// Register the guard on the same Express paths as the send handlers, before
// parsing their bodies. The shared browser token alone cannot send anything.
for (const action of MESSAGE_ACTIONS) {
    app.post(`/api/:session/${action}`, async (req, res, next) => {
        if (!CATALOG_GRANT_KEY) {
            return res.status(503).json({ success: false, error: 'WhatsApp send authorization is not configured' });
        }
        try {
            if (await verifyMessageGrant(CATALOG_GRANT_KEY, req.params.session, action, req.get('X-WPP-Message-Grant'))) {
                return next();
            }
        } catch {
            return res.status(503).json({ success: false, error: 'WhatsApp send authorization unavailable' });
        }
        return res.status(403).json({ success: false, error: 'WhatsApp send authorization denied' });
    });
}


// Session names become filesystem paths (token dirs are rm -rf'd on reset) - restrict strictly
const SESSION_NAME = /^[A-Za-z0-9_-]{1,64}$/;
app.param('session', (req, res, next, value) => {
    if (!SESSION_NAME.test(value)) {
        return res.status(400).json({ success: false, error: 'Invalid session name' });
    }
    next();
});

// Body limits: 5 MB globally. The media routes below carry base64-in-JSON
// payloads that legitimately exceed it, so only those get the larger cap — a
// global 50 MB parse limit was a loopback DoS lever (SIDE-12).
const MEDIA_ROUTE = /^\/api\/[A-Za-z0-9_-]+\/(send-image|send-video|send-file|send-audio|set-profile-pic|catalog\/products\/[^/]+\/image)$/;
const jsonDefault = express.json({ limit: '5mb' });
const jsonMedia = express.json({ limit: '25mb' });
app.use((req, res, next) => (MEDIA_ROUTE.test(req.path) ? jsonMedia : jsonDefault)(req, res, next));

// Session storage
const sessions = new Map();
let wppconnect = null;

// Lazy load wppconnect to reduce startup time
async function getWppConnect() {
    if (!wppconnect) {
        wppconnect = require('@wppconnect-team/wppconnect');
    }
    return wppconnect;
}

// Health check endpoint
app.get('/health', (req, res) => {
    res.json({
        status: 'ok',
        timestamp: new Date().toISOString(),
        sessions: sessions.size,
        uptime: process.uptime()
    });
});

// Get server status
app.get('/api/status', (req, res) => {
    const sessionList = [];
    sessions.forEach((session, name) => {
        sessionList.push({
            name,
            connected: (session.connected && !!session.client) || false,
            qrReady: session.qrReady || false
        });
    });
    res.json({ sessions: sessionList });
});

// ---------------------------------------------------------------------------
// Session lifecycle
// `client` is only set once WhatsApp is actually logged in (all API endpoints
// guard on it). `pendingClient` holds the pre-login handle so the Chromium
// instance can always be closed - otherwise retries leak browsers and lock the
// profile directory.
// ---------------------------------------------------------------------------
const QR_SCAN_TIMEOUT_MS = 10 * 60 * 1000;
const BROWSER_ARGS = [
    '--no-sandbox',
    '--disable-setuid-sandbox',
    '--disable-dev-shm-usage',
    '--disable-accelerated-2d-canvas',
    '--no-first-run',
    '--disable-gpu'
];

function newSessionData() {
    return {
        connected: false,
        qrReady: false,
        qrCode: null,
        linkingPhone: false,
        pairingCode: null,
        client: null,
        pendingClient: null,
        failed: false,
        closing: false
    };
}

const isCurrent = (name, data) => sessions.get(name) === data;

async function closeSessionData(data) {
    if (!data) return;
    data.closing = true;
    data.connected = false;
    const handle = data.client || data.pendingClient;
    if (handle) {
        let pid = null;
        try {
            const browser = handle.page?.browser?.() || handle.browser;
            pid = browser?.process?.()?.pid;
        } catch { /* ignore */ }

        try {
            // Allow Chromium enough time to flush SQLite/IndexedDB session cache cleanly
            await Promise.race([
                handle.close(),
                new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 8000))
            ]);
        } catch { /* browser already gone or timed out */ }

        if (pid) {
            try {
                process.kill(pid, 'SIGKILL');
            } catch { /* process exited */ }
        }
        await new Promise(r => setTimeout(r, 600));
    }
}

// --- Unattended STOP opt-out (H-27) -------------------------------------------
// The app's WhatsApp hub registers STOP only while an operator has it open.
// The sidecar sees every inbound message, so it reports STOP intents here and
// the ERP records the opt-out without any page being open.
const APP_INTERNAL_URL = (process.env.SIDECAR_APP_URL || process.env.APP_URL || '').replace(/\/+$/, '');
const APP_TENANT_EMAIL = (process.env.SIDECAR_TENANT_EMAIL || '').trim().toLowerCase();

function isStopIntent(body) {
    const text = String(body || '').trim().toLowerCase();
    return text === 'stop' || text.includes('opt out');
}

async function reportOptOut(from, sessionName) {
    if (!APP_INTERNAL_URL || !SECRET_KEY || !from) return;
    try {
        const res = await fetch(`${APP_INTERNAL_URL}/api/whatsapp/opt-out`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-sidecar-secret': SECRET_KEY },
            // WA-1: name the session so a STOP is recorded for the tenant that
            // received it, not for one global account.
            body: JSON.stringify({
                phone: from,
                session: sessionName || undefined,
                ...(APP_TENANT_EMAIL ? { tenant: APP_TENANT_EMAIL } : {}),
            }),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        console.log(`[sidecar] STOP reply from ${from} registered with the ERP`);
    } catch (err) {
        // Never break the message stream on a reporting failure; the ERP also
        // registers the STOP when an operator next opens the chat.
        console.warn(`[sidecar] could not report STOP from ${from}:`, err.message || err);
    }
}

function attachClientListeners(names, client) {
    const emit = (event, data) => emitSessionEvent(names, event, data);

    const handleMsg = (message) => {
        const payload = {
            id: message.id,
            from: message.from,
            to: message.to,
            body: message.body,
            type: message.type,
            timestamp: message.timestamp,
            isGroupMsg: message.isGroupMsg,
            fromMe: message.fromMe,
            sender: message.sender
        };
        emit('message', { message: payload });
        if (!message.fromMe && !message.isGroupMsg && isStopIntent(message.body)) {
            reportOptOut(message.from, names[0]);
        }
    };

    if (typeof client.onAnyMessage === 'function') {
        client.onAnyMessage(handleMsg);
    } else if (typeof client.onMessage === 'function') {
        client.onMessage(handleMsg);
    }

    if (typeof client.onAck === 'function') {
        client.onAck((ack) => emit('ack', { ack }));
    }
    if (typeof client.onRevokedMessage === 'function') {
        client.onRevokedMessage((revoked) => emit('message_revoked', { revoked }));
    }
    if (typeof client.onReactionMessage === 'function') {
        client.onReactionMessage((reaction) => emit('message_reaction', { reaction }));
    }
    if (typeof client.onMessageEdit === 'function') {
        client.onMessageEdit((edited) => emit('message_edit', { edited }));
    }
    if (typeof client.onPollResponse === 'function') {
        client.onPollResponse((poll) => emit('poll_response', { poll }));
    }
    // Incoming WhatsApp calls are otherwise invisible to the operator; surface
    // them so the UI can show a banner and offer reject (see /reject-call).
    if (typeof client.onIncomingCall === 'function') {
        client.onIncomingCall((call) => {
            console.log(`[${names[0]}] Incoming call from ${call?.peerJid || 'unknown'} (video: ${!!call?.isVideo})`);
            emit('incoming_call', { call });
        });
    }
}

/**
 * Boots a WPPConnect client and resolves once logged in (or rejects on failure).
 * Uses waitForLogin:false + manual client.waitForLogin() so the client handle
 * is available during the QR / pairing-code phase.
 */
async function bootSession({ session, sessionData, phoneNumber, onLinkCode, aliasOf }) {
    const names = aliasOf ? [session, aliasOf] : [session];
    const emit = (event, extra = {}) => emitSessionEvent(names, event, extra);

    const markConnected = (client) => {
        if (!isCurrent(session, sessionData)) return;
        sessionData.client = client;
        sessionData.connected = true;
        sessionData.qrReady = false;
        sessionData.qrCode = null;
        if (aliasOf) sessions.set(aliasOf, sessionData);
        try {
            fs.writeFileSync(path.join(getSessionTokenPath(session), '.authenticated'), new Date().toISOString(), 'utf-8');
        } catch {}
        console.log(`[${session}] Logged in`);
        emit('connected');
    };

    const markDisconnected = () => {
        if (!sessionData.connected) return;
        sessionData.connected = false;
        emit('disconnected');
    };

    try {
        removeStaleProfileLocks(session);
        const wpp = await getWppConnect();
        const client = await wpp.create({
            session,
            ...(phoneNumber ? { phoneNumber } : {}),
            folderNameToken: TOKENS_BASE_DIR,
            tokenStore: new wpp.tokenStore.FileTokenStore({ path: TOKENS_BASE_DIR }),
            catchQR: (base64Qr, asciiQR, attempts) => {
                if (!isCurrent(session, sessionData)) return;
                console.log(`[${session}] QR code generated (attempt ${attempts})`);
                sessionData.qrCode = base64Qr;
                sessionData.qrReady = true;
                sessionData.connected = false;
                emit('qrcode', { qrCode: base64Qr, attempts });
            },
            catchLinkCode: (code) => {
                console.log(`[${session}] Pairing code received: ${code}`);
                sessionData.pairingCode = code;
                sessionData.linkingPhone = true;
                sessionData.connected = false;
                sessionData.qrReady = false;
                if (onLinkCode) onLinkCode(code);
                emit('pairingCode', { code });
            },
            // statusFind is only used for teardown signals. NOTE: 'inChat' fires
            // before the QR is scanned, so it is NOT a reliable login signal.
            statusFind: (status) => {
                console.log(`[${session}] Status: ${status}`);
                if (!isCurrent(session, sessionData)) return;
                if (status === 'disconnectedMobile' || status === 'phoneNotConnected') {
                    markDisconnected();
                }
                if (status === 'browserClose' || status === 'autocloseCalled' || status === 'serverClose') {
                    sessionData.connected = false;
                    sessionData.failed = true;
                    sessions.delete(session);
                    if (aliasOf && sessions.get(aliasOf) === sessionData) sessions.delete(aliasOf);
                    emit('disconnected');
                }
            },
            headless: true,
            whatsappVersion: null,
            devtools: false,
            useChrome: true,
            debug: false,
            logQR: false,
            disableWelcome: true,
            updatesLog: false,
            browserArgs: BROWSER_ARGS,
            autoClose: 0, // 0 disables auto-closing the browser on idle or sync
            // A non-zero deviceSyncTimeout schedules startAutoClose(deviceSyncTimeout),
            // which closed the automation browser (and killed the sidecar) 5 minutes
            // after login. The dashboard keeps the session open, so keep it off.
            deviceSyncTimeout: 0,
            waitForLogin: false,
            puppeteerOptions: {
                headless: true,
                userDataDir: getSessionTokenPath(session),
                defaultViewport: { width: 1280, height: 800 },
            },
        });

        sessionData.pendingClient = client;
        if (sessionData.closing || !isCurrent(session, sessionData)) {
            await client.close().catch(() => {});
            return;
        }
        attachClientListeners(names, client);

        const isLogged = await client.waitForLogin();
        if (!isLogged) throw new Error('Not logged in');
        sessionData.linkingPhone = false;
        sessionData.pairingCode = null;
        markConnected(client);

        // Stabilized connection state watcher: avoids abrupt disconnects on temporary network pings
        client.onStateChange(async (state) => {
            if (!isCurrent(session, sessionData) || sessionData.closing) return;
            console.log(`[${session}] Connection state: ${state}`);
            // Wait 5 seconds to let WhatsApp Web stabilize before evaluating connection status
            await new Promise(r => setTimeout(r, 5000));
            if (!isCurrent(session, sessionData) || sessionData.closing) return;

            const registered = await client.page
                ?.evaluate(() => window.WPP?.conn?.isRegistered?.() ?? true)
                .catch(() => null);

            if (registered === false) {
                console.warn(`[${session}] Connection dropped / device unlinked`);
                markDisconnected();
            } else if (registered === true && !sessionData.connected) {
                markConnected(client);
            }
        });
    } catch (error) {
        console.error(`[${session}] Session failed:`, error?.message || error);
        if (isCurrent(session, sessionData)) {
            sessions.delete(session);
            sessionData.failed = true;
            emit('disconnected');
        }
        await closeSessionData(sessionData);
        throw error;
    }
}

// Start new session (idempotent: repeated calls never spawn a second browser)
app.post('/api/:session/start', async (req, res) => {
    const { session } = req.params;
    const forceNew = req.body?.forceNew === true || req.query?.forceNew === 'true';
    const existing = sessions.get(session);

    if (existing && !forceNew && !existing.failed) {
        if (existing.connected && existing.client) {
            return res.json({ success: true, status: 'CONNECTED', message: 'Session already connected' });
        }
        return res.json({
            success: true,
            status: existing.qrReady ? 'QR_CODE' : 'INITIALIZING',
            qrcode: existing.qrCode,
            message: 'Session already starting'
        });
    }

    if (existing) {
        sessions.delete(session);
        await closeSessionData(existing);
    }
    if (forceNew) {
        console.log(`[${session}] Force clean requested - purging tokens`);
        await cleanSessionTokens(session);
    }

    const sessionData = newSessionData();
    sessions.set(session, sessionData);
    bootSession({ session, sessionData }).catch(() => { /* logged in bootSession */ });
    res.json({ success: true, status: 'INITIALIZING', message: 'Session starting' });
});


// Get QR code
app.get('/api/:session/qrcode', async (req, res) => {
    const { session } = req.params;
    const sessionData = sessions.get(session);

    if (!sessionData) {
        return res.status(404).json({ success: false, error: 'Session not found' });
    }

    if (!sessionData.qrCode) {
        return res.status(202).json({ success: true, message: 'QR code not ready yet' });
    }

    res.json({ success: true, qrCode: sessionData.qrCode });
});

// Get QR code as image
app.get('/api/:session/qrcode/image', async (req, res) => {
    const { session } = req.params;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.qrCode) {
        return res.status(404).send('QR not ready');
    }

    res.type('png');
    // WA-10: a malformed QR payload used to throw inside the handler.
    const qrBase64 = typeof sessionData.qrCode === 'string' ? sessionData.qrCode.split(',')[1] : '';
    if (!qrBase64) {
        return res.status(502).json({ success: false, error: 'QR code is not readable yet' });
    }
    const qrBuffer = Buffer.from(qrBase64, 'base64');
    res.send(qrBuffer);
});

// Check session status (auto-boots from disk if profile exists)
const bootingSessions = new Set();

app.get('/api/:session/status', async (req, res) => {
    const { session } = req.params;
    let sessionData = sessions.get(session);

    if (!sessionData) {
        const tokenPath = getSessionTokenPath(session);
        // If an existing Chromium profile exists on disk and not already booting
        if (fs.existsSync(path.join(tokenPath, 'Default')) && !bootingSessions.has(session)) {
            console.log(`[${session}] Auto-restoring session from disk on status check...`);
            bootingSessions.add(session);
            sessionData = newSessionData();
            sessions.set(session, sessionData);
            bootSession({ session, sessionData })
                .catch(err => {
                    console.warn(`[${session}] Auto-start failed:`, err?.message || err);
                })
                .finally(() => {
                    bootingSessions.delete(session);
                });
            return res.json({
                exists: true,
                connected: false,
                status: 'INITIALIZING',
                qrReady: false,
                linkingPhone: false,
                pairingCode: null
            });
        }

        return res.json({
            exists: false,
            connected: false,
            status: 'DISCONNECTED',
            qrReady: false,
            linkingPhone: false,
            pairingCode: null
        });
    }

    let connectedNumber = null;
    let pushname = null;
    let hostDevice = null;
    if (sessionData.client && sessionData.connected) {
        try {
            hostDevice = await sessionData.client.getHostDevice().catch(() => null);
            pushname = hostDevice?.pushname || null;

            if (sessionData.client.getWid) {
                const wid = await sessionData.client.getWid().catch(() => null);
                if (wid?.user) connectedNumber = wid.user;
                else if (typeof wid === 'string') connectedNumber = wid.split('@')[0].split(':')[0];
            }
            if (!connectedNumber && sessionData.client.getMe) {
                const me = await sessionData.client.getMe().catch(() => null);
                if (me?.user) connectedNumber = me.user;
                else if (me?.id?.user) connectedNumber = me.id.user;
                else if (typeof me === 'string') connectedNumber = me.split('@')[0].split(':')[0];
            }
            if (!connectedNumber && sessionData.client.page) {
                const extracted = await sessionData.client.page.evaluate(() => {
                    const lsLastWid = window.localStorage ? (window.localStorage.getItem('last-wid-md') || window.localStorage.getItem('last-wid') || window.localStorage.getItem('WABrowserId')) : null;
                    const wppMe = window.WPP?.conn?.getMyUserId?.();
                    const connMe = window.WPP?.whatsapp?.Conn?.me?._serialized || window.WPP?.whatsapp?.Conn?.wid?._serialized;
                    const userMe = window.WPP?.whatsapp?.User?.getMaybeMeUser?.()?._serialized;
                    const myUserId = (typeof wppMe === 'string') ? wppMe : (wppMe?._serialized || wppMe?.user);
                    return { lsLastWid, myUserId, connMe, userMe };
                }).catch(() => null);
                if (extracted) {
                    const raw = extracted.myUserId || extracted.connMe || extracted.userMe || extracted.lsLastWid;
                    if (typeof raw === 'string') {
                        const matched = raw.match(/\d{8,15}/);
                        if (matched) connectedNumber = matched[0];
                    }
                }
            }
            if (!connectedNumber && hostDevice) {
                connectedNumber = hostDevice.wid?.user || hostDevice.id?.user || hostDevice.phone || null;
            }
        } catch (e) {
            // ignore
        }
    }

    if (connectedNumber) {
        sessionData.connectedNumber = connectedNumber;
    }

    res.json({
        exists: true,
        connected: (sessionData.connected && !!sessionData.client) || false,
        status: sessionData.connected ? 'CONNECTED' : (sessionData.qrReady ? 'QR_CODE' : (sessionData.linkingPhone ? 'LINKING_PHONE' : 'INITIALIZING')),
        qrReady: sessionData.qrReady || false,
        linkingPhone: sessionData.linkingPhone || false,
        pairingCode: sessionData.pairingCode || null,
        qrcode: sessionData.qrCode || null,
        connectedNumber,
        pushname,
        hostDevice
    });
});

app.get('/api/:session/host-device', async (req, res) => {
    const { session } = req.params;
    const sessionData = sessions.get(session);
    if (!sessionData?.client || !sessionData?.connected) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }
    try {
        const hostDevice = await sessionData.client.getHostDevice();
        const connectedNumber = hostDevice?.wid?.user || hostDevice?.id?.user || hostDevice?.phone || null;
        res.json({ success: true, hostDevice, connectedNumber });
    } catch (err) {
        res.status(500).json({ success: false, error: err?.message || 'Failed to get host device' });
    }
});

// Logout session
app.post('/api/:session/logout', async (req, res) => {
    const { session } = req.params;
    const phoneSession = `${session}_phone`;
    const sessionData = sessions.get(session) || sessions.get(phoneSession);

    console.log(`[${session}] Logging out...`);
    if (sessionData && sessionData.client) {
        try { await sessionData.client.logout(); } catch (e) { console.warn(`[${session}] Logout warning:`, e.message); }
    }
    if (sessionData) {
        await closeSessionData(sessionData);
    }

    sessions.delete(session);
    sessions.delete(phoneSession);

    await cleanSessionTokens(session);
    await cleanSessionTokens(phoneSession);

    emitSessionEvent([session], 'disconnected');
    emitSessionEvent([phoneSession], 'disconnected');

    console.log(`[${session}] Logged out and cleaned up successfully`);
    res.json({ success: true, message: 'Logged out successfully' });
});

// Reset session completely (force clean without waiting for client)
app.post('/api/:session/reset', async (req, res) => {
    const { session } = req.params;
    const phoneSession = `${session}_phone`;
    console.log(`[${session}] Resetting and purging session completely...`);

    const mainData = sessions.get(session);
    if (mainData) await closeSessionData(mainData);
    const phoneData = sessions.get(phoneSession);
    if (phoneData) await closeSessionData(phoneData);

    sessions.delete(session);
    sessions.delete(phoneSession);

    await cleanSessionTokens(session);
    await cleanSessionTokens(phoneSession);

    emitSessionEvent([session], 'disconnected');
    emitSessionEvent([phoneSession], 'disconnected');

    res.json({ success: true, message: 'Session reset and all stored tokens cleared' });
});

// Request Pairing Code (Phone Number Login)
app.post('/api/:session/pair-phone', async (req, res) => {
    const { session } = req.params;
    const { phone } = req.body;

    const cleanPhone = String(phone || '').replace(/\D/g, '');
    console.log(`[${session}] Link Phone Request: ${cleanPhone} (raw: ${phone})`);

    if (!cleanPhone || cleanPhone.length < 8) {
        return res.status(400).json({ success: false, error: 'Invalid phone number' });
    }

    // Clean up ANY existing session for this session (and legacy _phone)
    const existing = sessions.get(session);
    if (existing) {
        sessions.delete(session);
        await closeSessionData(existing);
    }
    const legacyPhone = sessions.get(`${session}_phone`);
    if (legacyPhone) {
        sessions.delete(`${session}_phone`);
        await closeSessionData(legacyPhone);
    }

    // Clean stored tokens so phone pairing starts completely clean without picking up stale locks
    await cleanSessionTokens(session);

    try {
        const sessionData = newSessionData();
        sessionData.linkingPhone = true;
        sessions.set(session, sessionData);

        let codeResolved = false;
        const codePromise = new Promise((resolve, reject) => {
            const timeout = setTimeout(() => {
                if (!codeResolved) reject(new Error("Timeout waiting for pairing code (90s)"));
            }, 90000);

            bootSession({
                session,
                sessionData,
                phoneNumber: cleanPhone,
                onLinkCode: (code) => {
                    codeResolved = true;
                    clearTimeout(timeout);
                    resolve(code);
                }
            }).catch(err => {
                if (!codeResolved) {
                    clearTimeout(timeout);
                    reject(err);
                }
            });
        });

        const code = await codePromise;
        res.json({ success: true, code, session });

    } catch (error) {
        console.error(`[${session}] Pairing request error:`, error);
        sessions.delete(session);
        res.status(500).json({ success: false, error: error.message || 'Failed to generate code' });
    }
});

// Close session (completely removes session)
app.post('/api/:session/close', async (req, res) => {
    const { session } = req.params;
    const sessionData = sessions.get(session);
    sessions.delete(session);
    if (sessionData) await closeSessionData(sessionData);
    res.json({ success: true, message: 'Session closed successfully' });
});


// Send text message
app.post('/api/:session/send-message', async (req, res) => {
    const { session } = req.params;
    const { phone, message, isGroup } = req.body;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        // Handle both full chat IDs (123@c.us) and plain phone numbers (123)
        let chatId = phone;
        if (!phone.includes('@')) {
            // Plain phone number - add suffix based on isGroup flag
            chatId = isGroup ? `${phone}@g.us` : `${phone}@c.us`;
        }

        const result = await sessionData.client.sendText(chatId, message);
        res.json({ success: true, result });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});


// Get all chats
app.get('/api/:session/chats', async (req, res) => {
    const { session } = req.params;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        console.log(`[${session}] Fetching chats...`);

        let chats = [];
        try {
            if (typeof sessionData.client.listChats === 'function') {
                console.log(`[${session}] Calling client.listChats()...`);
                const result = await sessionData.client.listChats({ count: 100 });
                if (Array.isArray(result)) {
                    chats = result;
                }
            }
        } catch (err) {
            console.warn(`[${session}] client.listChats error:`, err.message);
        }

        // Direct in-page fallback using WPP.chat.list() if listChats didn't return an array
        if (!Array.isArray(chats) || chats.length === 0) {
            try {
                if (sessionData.client.page && !sessionData.client.page.isClosed()) {
                    console.log(`[${session}] Trying WPP.chat.list() in browser context...`);
                    const evaluated = await sessionData.client.page.evaluate(async () => {
                        if (window.WPP && window.WPP.chat && typeof window.WPP.chat.list === 'function') {
                            const raw = await window.WPP.chat.list({ count: 100 });
                            return (raw || []).map(c => {
                                const idStr = c.id?._serialized || (typeof c.id === 'string' ? c.id : '');
                                const nameStr = c.name || c.formattedTitle || c.contact?.pushname || c.contact?.name || (idStr ? idStr.split('@')[0] : 'Unknown');
                                const isComm = !!(c.isParentGroup || c.isCommunity || (c.groupMetadata && c.groupMetadata.isParentGroup));
                                const isCommAnnounce = !!(c.isCommunityAnnounce || c.isDefaultSubgroup || (c.groupMetadata && c.groupMetadata.isCommunityAnnounce) || (c.isGroup && nameStr.toLowerCase().includes('announcement')));
                                return {
                                    id: { _serialized: idStr },
                                    name: nameStr,
                                    isGroup: !!c.isGroup,
                                    isParentGroup: isComm,
                                    isCommunity: isComm,
                                    isCommunityAnnounce: isCommAnnounce,
                                    isNewsletter: idStr.includes('@newsletter'),
                                    parentGroup: c.parentGroup?._serialized || c.parentGroup || null,
                                    timestamp: c.t || c.timestamp || Math.floor(Date.now() / 1000),
                                    unreadCount: c.unreadCount || 0,
                                    lastMessage: c.lastMessage ? {
                                        body: c.lastMessage.body || '',
                                        timestamp: c.lastMessage.t || c.lastMessage.timestamp || 0,
                                        type: c.lastMessage.type || 'chat'
                                    } : undefined
                                };
                            });
                        }
                        return [];
                    });
                    if (Array.isArray(evaluated) && evaluated.length > 0) {
                        chats = evaluated;
                    }
                }
            } catch (evalErr) {
                console.warn(`[${session}] Browser WPP.chat.list() error:`, evalErr.message);
            }
        }

        console.log(`[${session}] Retrieved ${chats.length} chats`);

        // Enrich the top 50 chats with lastMessage if missing
        const slicedChats = (chats || []).slice(0, 100);

        const enrichedChats = await Promise.all(slicedChats.map(async (chat) => {
            try {
                if (!chat.lastMessage || !chat.lastMessage.body) {
                    const chatId = chat.id?._serialized || (typeof chat.id === 'string' ? chat.id : null);
                    if (chatId && typeof sessionData.client.getMessages === 'function') {
                        const msgs = await sessionData.client.getMessages(chatId, { count: 1 });
                        if (msgs && msgs.length > 0) {
                            chat.lastMessage = msgs[msgs.length - 1];
                        }
                    }
                }
            } catch (err) {
                console.warn(`[${session}] Failed to enrich chat ${chat.id?._serialized || chat.id}: ${err.message}`);
            }

            const idStr = chat.id?._serialized || (typeof chat.id === 'string' ? chat.id : '');
            const nameStr = (chat.name || chat.formattedTitle || chat.contact?.pushname || chat.contact?.name || '').toLowerCase();
            const isComm = Boolean(chat.isParentGroup || chat.isCommunity || (chat.groupMetadata && chat.groupMetadata.isParentGroup) || nameStr.includes('community'));
            const isCommAnnounce = Boolean(
                chat.isCommunityAnnounce ||
                chat.isDefaultSubgroup ||
                (chat.groupMetadata && chat.groupMetadata.isCommunityAnnounce) ||
                ((chat.isGroup || idStr.includes('@g.us')) && (nameStr.includes('announcement') || nameStr.includes('announcements')))
            );

            chat.isParentGroup = isComm;
            chat.isCommunity = isComm;
            chat.isCommunityAnnounce = isCommAnnounce;
            chat.isNewsletter = idStr.includes('@newsletter');

            const readTime = sessionData.readChats?.get(idStr);
            const msgTime = chat.lastMessage?.timestamp || chat.lastMessage?.t || chat.t || chat.timestamp || 0;
            if (readTime && msgTime <= readTime) {
                chat.unreadCount = 0;
            }

            return chat;
        }));

        res.json({ success: true, chats: enrichedChats });
    } catch (error) {
        // WA-10: never echo the stack to the caller.
        console.error(`[${session}] Fetch chats Error:`, error);
        res.status(500).json({ success: false, error: 'Failed to fetch chats' });
    }
});

// Get messages from chat
// `before=<messageId>` pages backwards through history (count messages older
// than that id), which is what the transcript's "load older" button uses.
app.get('/api/:session/messages/:chatId', async (req, res) => {
    const { session, chatId } = req.params;
    const { count = 20 } = req.query;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        const params = { count: parseInt(count) || 20 };
        if (req.query.before) {
            params.id = String(req.query.before);
            params.direction = 'before';
        }
        const messages = await sessionData.client.getMessages(chatId, params);
        res.json({ success: true, messages });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Get profile picture (supports individual contacts, groups, communities, and newsletters)
app.get('/api/:session/profile-pic/:contactId', async (req, res) => {
    const { session, contactId } = req.params;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        let profilePic = null;

        // 1. In-browser evaluate via WPP functions (safely handles @c.us, @g.us, @newsletter)
        if (sessionData.client.page && !sessionData.client.page.isClosed()) {
            try {
                profilePic = await sessionData.client.page.evaluate(async (id) => {
                    try {
                        // A. Try WPP.contact.getProfilePictureUrl (supports contact, group, newsletter)
                        if (window.WPP?.contact?.getProfilePictureUrl) {
                            const url = await window.WPP.contact.getProfilePictureUrl(id);
                            if (url) return url;
                        }
                        // B. Check WPP.chat or Store.Chat models
                        const chat = window.WPP?.chat?.get ? window.WPP.chat.get(id) : window.Store?.Chat?.get(id);
                        if (chat) {
                            if (chat.profilePicThumbObj?.eurl) return chat.profilePicThumbObj.eurl;
                            if (chat.profilePicThumbObj?.img) return chat.profilePicThumbObj.img;
                            if (chat.contact?.profilePicThumbObj?.eurl) return chat.contact.profilePicThumbObj.eurl;
                            if (chat.contact?.profilePicThumbObj?.img) return chat.contact.profilePicThumbObj.img;
                            if (chat.groupMetadata?.icon) return chat.groupMetadata.icon;
                            if (chat.newsletterMetadata?.icon) return chat.newsletterMetadata.icon;
                        }
                        // C. Check Contact store
                        const contact = window.WPP?.contact?.get ? window.WPP.contact.get(id) : window.Store?.Contact?.get(id);
                        if (contact) {
                            if (contact.profilePicThumbObj?.eurl) return contact.profilePicThumbObj.eurl;
                            if (contact.profilePicThumbObj?.img) return contact.profilePicThumbObj.img;
                        }
                    } catch {
                        // ignore inside evaluate
                    }
                    return null;
                }, contactId);
            } catch {
                // ignore evaluate errors
            }
        }

        // 2. Fallback to client.getProfilePicFromServer if evaluate did not return
        if (!profilePic && typeof sessionData.client.getProfilePicFromServer === 'function') {
            try {
                profilePic = await sessionData.client.getProfilePicFromServer(contactId);
            } catch {
                // ignore
            }
        }

        res.json({ success: true, profilePic });
    } catch (error) {
        res.json({ success: true, profilePic: null });
    }
});

// Download media from message
app.post('/api/:session/download-media', async (req, res) => {
    const { session } = req.params;
    const { messageId } = req.body;
    const sessionData = sessions.get(session);

    if (!sessionData?.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    if (!messageId) {
        return res.status(400).json({ success: false, error: 'messageId is required' });
    }

    try {
        let base64Content = null;
        let downloadErr = null;

        try {
            base64Content = await sessionData.client.downloadMedia(messageId);
        } catch (err) {
            downloadErr = err;
        }

        // Secondary fallback: if client.downloadMedia threw, check if page is alive and try evaluate
        if (!base64Content && sessionData.client.page && !sessionData.client.page.isClosed()) {
            try {
                base64Content = await sessionData.client.page.evaluate(async (id) => {
                    try {
                        if (window.WPP?.chat?.downloadMedia) {
                            const blob = await window.WPP.chat.downloadMedia(id);
                            if (blob && window.WPP?.util?.blobToBase64) {
                                return await window.WPP.util.blobToBase64(blob);
                            }
                        }
                    } catch {
                        // ignore inside browser evaluate
                    }
                    return null;
                }, messageId);
            } catch {
                // ignore fallback error
            }
        }

        if (!base64Content) {
            const reason = downloadErr?.message || 'Media not found or expired on WhatsApp';
            console.log(`[${session}] Media unavailable for message ${messageId}: ${reason}`);
            return res.status(404).json({ success: false, error: reason });
        }

        // Get mimetype from message
        let mimetype = 'image/jpeg';
        try {
            const msg = await sessionData.client.getMessageById(messageId);
            if (msg?.mimetype) mimetype = msg.mimetype;
        } catch { /* use default */ }

        // Build data URI
        let dataUri;
        if (typeof base64Content === 'string') {
            if (base64Content.startsWith('data:')) {
                // Already a data URI
                dataUri = base64Content;
            } else {
                // Raw base64
                dataUri = `data:${mimetype};base64,${base64Content}`;
            }
        } else if (Buffer.isBuffer(base64Content)) {
            dataUri = `data:${mimetype};base64,${base64Content.toString('base64')}`;
        } else {
            return res.status(404).json({ success: false, error: 'Unknown media format' });
        }

        res.json({ success: true, mediaUrl: dataUri, mimetype });
    } catch (error) {
        const errorMsg = error?.message || 'Failed to download media';
        console.warn(`[${session}] Download media error:`, errorMsg);
        res.status(404).json({ success: false, error: errorMsg });
    }
});

// Send image (supports base64, data URI, or URL)
app.post('/api/:session/send-image', async (req, res) => {
    const { session } = req.params;
    const { phone, base64, imageUrl, filename, caption } = req.body;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        const to = phone.includes('@') ? phone : `${phone}@c.us`;
        const content = base64 || imageUrl;
        if (!content) {
            return res.status(400).json({ success: false, error: 'base64 or imageUrl is required' });
        }
        const result = await sessionData.client.sendImage(to, content, filename || 'image.jpg', caption || '');
        res.json({ success: true, result });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// WPPConnect treats strings outside its data URI branch as URLs or local paths.
const UPLOAD_MIME = /^[a-z0-9!#$&^_.+*-]+\/[a-z0-9!#$&^_.+*-]+(?:;[ \t]*[a-z0-9!#$&^_.+*-]+=(?:[a-z0-9!#$&^_.+*-]+|"[^"\r\n]*"))*(?![\s\S])/i;

function uploadedMediaDataUri(value, mimetype, fallbackMime) {
    if (typeof value !== 'string') return null;
    let encoded = value.trim();
    let uriMime = '';
    if (/^data:/i.test(encoded)) {
        const comma = encoded.indexOf(',');
        if (comma < 0) return null;
        const header = encoded.slice(5, comma);
        if (!/;base64$/i.test(header)) return null;
        uriMime = header.slice(0, -7);
        if (uriMime && !UPLOAD_MIME.test(uriMime)) return null;
        encoded = encoded.slice(comma + 1);
    }
    if (mimetype && (typeof mimetype !== 'string' || !UPLOAD_MIME.test(mimetype))) return null;

    // Buffer's decoder accepts stray characters, so require a round trip to
    // standard base64 (padding is optional on input).
    const canonical = Buffer.from(encoded, 'base64').toString('base64');
    if (!canonical || (encoded !== canonical && encoded !== canonical.replace(/=+$/, ''))) return null;

    const contentType = (mimetype || uriMime || fallbackMime).split(';', 1)[0].toLowerCase();
    return `data:${contentType};base64,${canonical}`;
}

// Send video
app.post('/api/:session/send-video', async (req, res) => {
    const { session } = req.params;
    const { phone, base64, filename, caption, mimetype } = req.body;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }
    const media = uploadedMediaDataUri(base64, mimetype, 'video/mp4');
    if (!media) {
        return res.status(400).json({ success: false, error: 'Valid base64 media is required' });
    }

    try {
        const to = typeof phone === 'string' && phone.includes('@') ? phone : `${phone}@c.us`;
        // type:'video' is what makes WhatsApp render a playable bubble instead
        // of a document chip; the mimetype comes from the client when it knows.
        const options = {
            type: 'video',
            filename: filename || 'video.mp4',
            caption: caption || '',
            ...(mimetype ? { mimetype } : {})
        };
        let result;
        try {
            result = await sessionData.client.sendFile(to, media, options);
        } catch (optionsErr) {
            // Older builds only expose the positional overload
            result = await sessionData.client.sendFile(to, media, options.filename, options.caption);
        }
        res.json({ success: true, result });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Send file/document
app.post('/api/:session/send-file', async (req, res) => {
    const { session } = req.params;
    const { phone, base64, filename, caption, mimetype } = req.body;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }
    const media = uploadedMediaDataUri(base64, mimetype, 'application/octet-stream');
    if (!media) {
        return res.status(400).json({ success: false, error: 'Valid base64 media is required' });
    }

    try {
        const to = typeof phone === 'string' && phone.includes('@') ? phone : `${phone}@c.us`;
        const safeName = filename || 'file';
        const withExt = /\.[A-Za-z0-9]{2,6}$/.test(safeName) ? safeName : `${safeName}.bin`;
        const options = {
            type: 'document',
            filename: withExt,
            caption: caption || '',
            ...(mimetype ? { mimetype } : {})
        };
        let result;
        try {
            result = await sessionData.client.sendFile(to, media, options);
        } catch (optionsErr) {
            result = await sessionData.client.sendFile(to, media, withExt, options.caption);
        }
        res.json({ success: true, result });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Send audio (plain audio, or `ptt: true` for a push-to-talk voice note)
app.post('/api/:session/send-audio', async (req, res) => {
    const { session } = req.params;
    const { phone, base64, ptt = false, mimetype, filename } = req.body;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }
    const media = uploadedMediaDataUri(base64, mimetype, ptt ? 'audio/ogg' : 'audio/mpeg');
    if (!media) {
        return res.status(400).json({ success: false, error: 'Valid base64 media is required' });
    }

    try {
        const to = typeof phone === 'string' && phone.includes('@') ? phone : `${phone}@c.us`;
        let result;
        try {
            // The options form carries isPtt/waveform, which is what turns a raw
            // audio payload into a voice-note bubble with a playable waveform.
            result = await sessionData.client.sendFile(to, media, {
                type: 'audio',
                isPtt: !!ptt,
                waveform: !!ptt,
                filename: filename || (ptt ? 'voice.oga' : 'audio.mp3'),
                ...(mimetype ? { mimetype } : {})
            });
        } catch (optionsErr) {
            // Fallback: legacy positional senders
            if (ptt && typeof sessionData.client.sendPttFromBase64 === 'function') {
                result = await sessionData.client.sendPttFromBase64(to, media, filename || 'voice.oga');
            } else {
                result = await sessionData.client.sendFile(to, media, filename || 'audio.mp3', '');
            }
        }
        res.json({ success: true, result });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Send location
app.post('/api/:session/send-location', async (req, res) => {
    const { session } = req.params;
    const { phone, lat, lng, title, address } = req.body;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        // Options overload supports name/address (the positional overload drops the address argument)
        const result = await sessionData.client.sendLocation(phone, {
            lat: lat,
            lng: lng,
            name: title || undefined,
            address: address || undefined
        });
        res.json({ success: true, result });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Send contact (vCard)
app.post('/api/:session/send-contact', async (req, res) => {
    const { session } = req.params;
    const { phone, contactPhone, name } = req.body;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        const result = await sessionData.client.sendContactVcard(phone, contactPhone, name);
        res.json({ success: true, result });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Get all contacts
app.get('/api/:session/contacts', async (req, res) => {
    const { session } = req.params;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        const contacts = await sessionData.client.getAllContacts();
        res.json({ success: true, contacts });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Get contact info
app.get('/api/:session/contact/:contactId', async (req, res) => {
    const { session, contactId } = req.params;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        const contact = await sessionData.client.getContact(contactId);
        res.json({ success: true, contact });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Check if number is registered on WhatsApp
app.get('/api/:session/check-number/:phone', async (req, res) => {
    const { session, phone } = req.params;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        const result = await sessionData.client.checkNumberStatus(phone);
        // Surface the fields clients read directly alongside the raw result
        res.json({
            success: true,
            result,
            exists: !!result?.numberExists,
            numberExists: !!result?.numberExists,
            jid: result?.id?._serialized || (typeof result?.id === 'string' ? result.id : null)
        });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Mark chat as read (supports both POST body and URL param)
app.post(['/api/:session/mark-as-read', '/api/:session/mark-as-read/:chatId'], async (req, res) => {
    const { session } = req.params;
    const chatId = req.params.chatId || req.body?.chatId;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    if (!chatId) {
        return res.status(400).json({ success: false, error: 'chatId is required' });
    }

    try {
        if (!sessionData.readChats) sessionData.readChats = new Map();
        sessionData.readChats.set(chatId, Date.now() / 1000);

        if (sessionData.client.page && !sessionData.client.page.isClosed()) {
            await sessionData.client.page.evaluate(async (id) => {
                try {
                    if (window.WPP?.chat?.sendSeen) {
                        await window.WPP.chat.sendSeen(id);
                    }
                    if (window.WPP?.chat?.markIsRead) {
                        await window.WPP.chat.markIsRead(id);
                    }
                    if (window.WPP?.chat?.openChatBottom) {
                        await window.WPP.chat.openChatBottom(id);
                    }
                    const chat = window.WPP?.chat?.get ? window.WPP.chat.get(id) : window.Store?.Chat?.get(id);
                    if (chat) {
                        chat.unreadCount = 0;
                        chat.markedUnread = false;
                        if (chat.msgUnreadCnt !== undefined) chat.msgUnreadCnt = 0;
                    }
                } catch { /* ignore in-browser error */ }
            }, chatId);
        }
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Archive/Unarchive chat
app.post('/api/:session/archive-chat', async (req, res) => {
    const { session } = req.params;
    const { chatId, archive = true } = req.body;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        await sessionData.client.archiveChat(chatId, !!archive);
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Delete chat
app.post('/api/:session/delete-chat', async (req, res) => {
    const { session } = req.params;
    const { chatId } = req.body;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        await sessionData.client.deleteChat(chatId);
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Block contact
app.post('/api/:session/block-contact', async (req, res) => {
    const { session } = req.params;
    const { contactId } = req.body;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        await sessionData.client.blockContact(contactId);
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Unblock contact
app.post('/api/:session/unblock-contact', async (req, res) => {
    const { session } = req.params;
    const { contactId } = req.body;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        await sessionData.client.unblockContact(contactId);
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Get blocked contacts
app.get('/api/:session/blocked-contacts', async (req, res) => {
    const { session } = req.params;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        const blocked = await sessionData.client.getBlockList();
        res.json({ success: true, blocked });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Set presence (online/offline/typing)
app.post('/api/:session/set-presence', async (req, res) => {
    const { session } = req.params;
    const { presence, chatId } = req.body; // 'composing', 'recording', 'available', 'unavailable'
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    // Normalize legacy { typing: boolean } clients
    let p = presence;
    if (p === undefined && req.body.typing === true) p = 'composing';
    if (p === undefined && req.body.typing === false) p = 'stop';

    try {
        if (p === 'composing') {
            await sessionData.client.startTyping(chatId);
        } else if (p === 'recording') {
            await sessionData.client.startRecording(chatId);
        } else if (p === 'stop') {
            await sessionData.client.stopTyping(chatId);
        } else if (p === 'available') {
            await sessionData.client.stopTyping(chatId).catch(() => {});
            await sessionData.client.setOnlinePresence(true);
        } else if (p === 'unavailable') {
            await sessionData.client.stopTyping(chatId).catch(() => {});
            await sessionData.client.setOnlinePresence(false);
        }
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Get device/battery info
app.get('/api/:session/device-info', async (req, res) => {
    const { session } = req.params;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        const hostDevice = await sessionData.client.getHostDevice();
        res.json({ success: true, device: hostDevice });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Get starred messages
app.get('/api/:session/starred-messages', async (req, res) => {
    const { session } = req.params;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        let starred = [];
        if (sessionData.client.page && !sessionData.client.page.isClosed()) {
            starred = await sessionData.client.page.evaluate(async () => {
                try {
                    if (window.WPP?.chat?.getStarredMessages) {
                        return await window.WPP.chat.getStarredMessages();
                    }
                    if (window.Store?.Msg?.models) {
                        return window.Store.Msg.models.filter(m => m.star).map(m => ({
                            id: m.id?._serialized || m.id,
                            from: m.from?._serialized || m.from,
                            to: m.to?._serialized || m.to,
                            body: m.body || '',
                            timestamp: m.t || m.timestamp || 0
                        }));
                    }
                } catch { /* ignore */ }
                return [];
            }).catch(() => []);
        }
        res.json({ success: true, messages: starred || [] });
    } catch (error) {
        res.json({ success: true, messages: [] });
    }
});

// Star/unstar message
app.post('/api/:session/star-message', async (req, res) => {
    const { session } = req.params;
    const { messageId, star = true } = req.body;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        await sessionData.client.starMessage(messageId, star);
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Delete message
app.post('/api/:session/delete-message', async (req, res) => {
    const { session } = req.params;
    const { chatId, messageId } = req.body;
    // Accept both flag spellings used by clients
    const deleteForEveryone = req.body.deleteForEveryone ?? req.body.forEveryone ?? false;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    let targetChatId = chatId;
    if (!targetChatId && messageId) {
        // Derive chat id from serialized message id: true_<chatId>_<stanzaId>
        const parts = String(messageId).split('_');
        if (parts.length >= 3) targetChatId = parts[1];
    }

    if (!targetChatId || !messageId) {
        return res.status(400).json({ success: false, error: 'messageId and chatId are required' });
    }

    try {
        // deleteMessage(chatId, messageId, onlyLocal) - onlyLocal must be false to delete for everyone
        await sessionData.client.deleteMessage(targetChatId, messageId, !deleteForEveryone);
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Forward message
app.post('/api/:session/forward-message', async (req, res) => {
    const { session } = req.params;
    const { messageId } = req.body;
    const to = req.body.toPhone || req.body.to || req.body.toChatId;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    if (!messageId || !to) {
        return res.status(400).json({ success: false, error: 'messageId and to (target chat) are required' });
    }

    try {
        const result = await sessionData.client.forwardMessage(to, messageId);
        res.json({ success: true, result });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Reply to message
app.post('/api/:session/reply-message', async (req, res) => {
    const { session } = req.params;
    const { messageId, phone, chatId } = req.body;
    const text = req.body.text || req.body.message;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    // client.reply signature: reply(to, content, quotedMsgId)
    let to = phone || chatId;
    if (!to && messageId) {
        // Message IDs embed the chat id: true_<chatId>_<stanzaId>
        const parts = String(messageId).split('_');
        if (parts.length >= 3) to = parts[1];
    }

    if (!to || !messageId || !text) {
        return res.status(400).json({ success: false, error: 'messageId, text and phone (or chatId) are required' });
    }

    try {
        const result = await sessionData.client.reply(to, text, messageId);
        res.json({ success: true, result });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Get groups
app.get('/api/:session/groups', async (req, res) => {
    const { session } = req.params;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        const groups = await sessionData.client.getAllGroups();
        res.json({ success: true, groups });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Get group info
app.get('/api/:session/group/:groupId', async (req, res) => {
    const { session, groupId } = req.params;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        let groupInfo = null;
        if (sessionData.client.page && !sessionData.client.page.isClosed()) {
            groupInfo = await sessionData.client.page.evaluate(async (id) => {
                try {
                    if (window.WPP?.group?.getGroupMetadata) {
                        return await window.WPP.group.getGroupMetadata(id);
                    }
                    const chat = window.Store?.Chat?.get(id);
                    if (chat) {
                        return {
                            id: chat.id?._serialized || chat.id,
                            name: chat.name,
                            description: chat.groupMetadata?.desc,
                            participants: chat.groupMetadata?.participants?.map(p => ({
                                id: p.id?._serialized || p.id,
                                isAdmin: p.isAdmin,
                                isSuperAdmin: p.isSuperAdmin
                            }))
                        };
                    }
                } catch { /* ignore */ }
                return null;
            }, groupId).catch(() => null);
        }
        if (!groupInfo) {
            const members = await sessionData.client.getGroupMembers(groupId).catch(() => []);
            const admins = await sessionData.client.getGroupAdmins(groupId).catch(() => []);
            groupInfo = {
                id: groupId,
                participants: members,
                admins: admins
            };
        }
        res.json({ success: true, group: groupInfo });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Create group
app.post('/api/:session/create-group', async (req, res) => {
    const { session } = req.params;
    const { name, participants } = req.body;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        const result = await sessionData.client.createGroup(name, participants);
        res.json({ success: true, result });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Add participant to group
app.post('/api/:session/group-add-participant', async (req, res) => {
    const { session } = req.params;
    const { groupId, participantPhone } = req.body;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        await sessionData.client.addParticipant(groupId, participantPhone);
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Remove participant from group
app.post('/api/:session/group-remove-participant', async (req, res) => {
    const { session } = req.params;
    const { groupId, participantPhone } = req.body;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        await sessionData.client.removeParticipant(groupId, participantPhone);
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Leave group
app.post('/api/:session/leave-group', async (req, res) => {
    const { session } = req.params;
    const { groupId } = req.body;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        await sessionData.client.leaveGroup(groupId);
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Get group invite link
app.get('/api/:session/group-invite-link/:groupId', async (req, res) => {
    const { session, groupId } = req.params;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        const link = await sessionData.client.getGroupInviteLink(groupId);
        res.json({ success: true, link });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// ============================================
// GROUP ADMINISTRATION (members, roles, metadata)
// ============================================

// Group members with admin flags — one page call per WPPConnect 2.3.6's
// single-call member fetch.
app.get('/api/:session/group-members/:groupId', async (req, res) => {
    const { session, groupId } = req.params;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        const [members, admins] = await Promise.all([
            sessionData.client.getGroupMembers(groupId),
            sessionData.client.getGroupAdmins(groupId).catch(() => []),
        ]);
        const adminIds = new Set((admins || []).map(a => {
            const id = a?.id?._serialized || (typeof a === 'string' ? a : a?.user);
            return typeof id === 'string' ? id : '';
        }));
        res.json({
            success: true,
            members: (members || []).map(m => {
                const id = m?.id?._serialized || (typeof m === 'string' ? m : m?.user) || '';
                return {
                    id,
                    name: m?.name || m?.pushname || (typeof id === 'string' ? id.split('@')[0] : ''),
                    isAdmin: adminIds.has(id) || m?.isAdmin || false,
                    isSuperAdmin: m?.isSuperAdmin || false,
                };
            }),
            admins: admins || [],
        });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Promote a member to group admin
app.post('/api/:session/group-promote-participant', async (req, res) => {
    const { session } = req.params;
    const { groupId, participantId } = req.body;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        await sessionData.client.promoteParticipant(groupId, participantId);
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Demote a group admin back to member
app.post('/api/:session/group-demote-participant', async (req, res) => {
    const { session } = req.params;
    const { groupId, participantId } = req.body;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        await sessionData.client.demoteParticipant(groupId, participantId);
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Rename a group
app.post('/api/:session/set-group-subject', async (req, res) => {
    const { session } = req.params;
    const { groupId, subject } = req.body;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        const result = await sessionData.client.setGroupSubject(groupId, String(subject || ''));
        res.json({ success: true, result });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Change a group description
app.post('/api/:session/set-group-description', async (req, res) => {
    const { session } = req.params;
    const { groupId, description } = req.body;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        const result = await sessionData.client.setGroupDescription(groupId, String(description || ''));
        res.json({ success: true, result });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Toggle whether only admins can send messages
app.post('/api/:session/set-group-admins-only', async (req, res) => {
    const { session } = req.params;
    const { groupId, value } = req.body;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        const result = await sessionData.client.setMessagesAdminsOnly(groupId, !!value);
        res.json({ success: true, result });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// ============================================
// CATALOG & BUSINESS APIs (for inventory system)
// ============================================
// The legacy spellings (/get-products, /add-product, /del-products,
// /get-collections, /get-all-labels, /send-order-message, …) were removed —
// the app uses /catalog/products, /catalog/collections, /labels and /send-order.

// Catalog APIs require the catalog owner's chat id; default to the session's own number
async function resolveOwnChatId(sessionData) {
    if (!sessionData) return null;
    if (sessionData.connectedNumber) return `${String(sessionData.connectedNumber).replace(/\D/g, '')}@c.us`;
    if (typeof sessionData.client?.getWid === 'function') {
        const wid = await sessionData.client.getWid().catch(() => null);
        const u = wid?.user || (typeof wid === 'string' ? wid.split('@')[0].split(':')[0] : null);
        if (u) {
            sessionData.connectedNumber = u;
            return `${u}@c.us`;
        }
    }
    return null;
}

// ============================================
// CATALOG COLLECTIONS / CART / PRODUCT IMAGES
// (WPPConnect catalog.layer — exposed for the catalog editor)
// ============================================

async function resolveCatalogOwner(sessionData, req) {
    return req.query.chatId || req.query.phone || await resolveOwnChatId(sessionData);
}

// List catalog collections with their products
app.get('/api/:session/catalog/collections', async (req, res) => {
    const { session } = req.params;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        const target = await resolveCatalogOwner(sessionData, req);
        if (!target) {
            return res.status(400).json({ success: false, error: 'Unable to resolve catalog chat id; pass ?chatId=<chatId>' });
        }
        const count = String(parseInt(req.query.count, 10) || 20);
        const maxProducts = String(parseInt(req.query.maxProducts, 10) || 100);
        const collections = await sessionData.client.getCollections(target, count, maxProducts);
        res.json({ success: true, collections });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Create a catalog collection
app.post('/api/:session/catalog/collections', requireCatalogGrant('update'), async (req, res) => {
    const { session } = req.params;
    const { name, productIds } = req.body;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }
    if (!name || !String(name).trim()) {
        return res.status(400).json({ success: false, error: 'Collection name is required' });
    }

    try {
        // WPPConnect's own example passes an array of product ids
        const products = Array.isArray(productIds) ? productIds : [];
        const result = await sessionData.client.createCollection(String(name).trim(), products);
        res.json({ success: true, result });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Edit a catalog collection (rename, add or remove products)
app.put('/api/:session/catalog/collections/:collectionId', requireCatalogGrant('update'), async (req, res) => {
    const { session, collectionId } = req.params;
    const { name, collectionName, productsToAdd, productsToRemove } = req.body;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        const options = {};
        const finalName = collectionName !== undefined ? collectionName : name;
        if (finalName !== undefined && finalName !== null && String(finalName).length > 0) {
            options.collectionName = String(finalName);
        }
        if (Array.isArray(productsToAdd)) options.productsToAdd = productsToAdd;
        if (Array.isArray(productsToRemove)) options.productsToRemove = productsToRemove;
        const result = await sessionData.client.editCollection(collectionId, options);
        res.json({ success: true, result });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Delete a catalog collection
app.delete('/api/:session/catalog/collections/:collectionId', requireCatalogGrant('update'), async (req, res) => {
    const { session, collectionId } = req.params;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        const result = await sessionData.client.deleteCollection(collectionId);
        res.json({ success: true, result });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Enable or disable the WhatsApp cart on the business catalog
app.post('/api/:session/catalog/cart-enabled', requireCatalogGrant('update'), async (req, res) => {
    const { session } = req.params;
    const { enabled } = req.body;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        const result = await sessionData.client.updateCartEnabled(!!enabled);
        res.json({ success: true, result });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Add an extra image to a catalog product (products support several images)
app.post('/api/:session/catalog/products/:productId/image', requireCatalogGrant('update'), async (req, res) => {
    const { session, productId } = req.params;
    const { base64, imageUrl } = req.body;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        const image = await resolveCatalogImageBase64(base64 || imageUrl);
        const result = await sessionData.client.addProductImage(productId, image);
        res.json({ success: true, result });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Remove an extra image from a catalog product (index-based, as WPPConnect exposes it)
app.delete('/api/:session/catalog/products/:productId/image/:imageIndex', requireCatalogGrant('update'), async (req, res) => {
    const { session, productId, imageIndex } = req.params;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        const result = await sessionData.client.removeProductImage(productId, String(imageIndex));
        res.json({ success: true, result });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Get order by message ID
app.get('/api/:session/get-order-by-messageId/:messageId', async (req, res) => {
    const { session, messageId } = req.params;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        const order = await sessionData.client.getOrderbyMsg(messageId);
        res.json({ success: true, order });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// ============================================
// STATUS/STORIES APIs
// ============================================

// Send text status
app.post('/api/:session/send-text-storie', async (req, res) => {
    const { session } = req.params;
    const { text, backgroundColor, font } = req.body;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        const result = await sessionData.client.sendTextStatus(text, { backgroundColor, font });
        res.json({ success: true, result });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Send image status
app.post('/api/:session/send-image-storie', async (req, res) => {
    const { session } = req.params;
    const { base64, imageUrl, caption } = req.body;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        const content = base64 || imageUrl;
        if (!content) {
            return res.status(400).json({ success: false, error: 'base64 or imageUrl is required' });
        }
        const result = await sessionData.client.sendImageStatus(content, { caption });
        res.json({ success: true, result });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Send video status
app.post('/api/:session/send-video-storie', async (req, res) => {
    const { session } = req.params;
    const { base64, caption } = req.body;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        const result = await sessionData.client.sendVideoStatus(base64, { caption });
        res.json({ success: true, result });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// ============================================
// ADDITIONAL MESSAGE APIs
// ============================================

// React to message
app.post('/api/:session/react-message', async (req, res) => {
    const { session } = req.params;
    const { messageId, reaction } = req.body; // reaction: emoji string or empty to remove
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        let result;
        if (typeof sessionData.client.sendReactionToMessage === 'function') {
            result = await sessionData.client.sendReactionToMessage(messageId, reaction || '');
        } else if (sessionData.client.page && !sessionData.client.page.isClosed()) {
            result = await sessionData.client.page.evaluate(async ({ id, emoji }) => {
                if (window.WPP?.chat?.sendReactionToMessage) {
                    return await window.WPP.chat.sendReactionToMessage(id, emoji || '');
                }
            }, { id: messageId, emoji: reaction });
        }
        res.json({ success: true, result });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Edit message
app.post('/api/:session/edit-message', async (req, res) => {
    const { session } = req.params;
    const { messageId, newText } = req.body;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        const result = await sessionData.client.editMessage(messageId, newText);
        res.json({ success: true, result });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Send poll message
app.post('/api/:session/send-poll-message', async (req, res) => {
    const { session } = req.params;
    const { phone, title, options, multipleAnswers = false } = req.body;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        const result = await sessionData.client.sendPollMessage(phone, title, options, { multipleAnswers });
        res.json({ success: true, result });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Get poll votes
app.get('/api/:session/votes/:messageId', async (req, res) => {
    const { session, messageId } = req.params;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        const votes = await sessionData.client.getVotes(messageId);
        res.json({ success: true, votes });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Get message reactions
app.get('/api/:session/reactions/:messageId', async (req, res) => {
    const { session, messageId } = req.params;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        const reactions = await sessionData.client.getReactions(messageId);
        res.json({ success: true, reactions });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Send sticker
app.post('/api/:session/send-sticker', async (req, res) => {
    const { session } = req.params;
    const { phone, base64 } = req.body;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        const result = await sessionData.client.sendImageAsSticker(phone, base64);
        res.json({ success: true, result });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Send link preview
app.post('/api/:session/send-link-preview', async (req, res) => {
    const { session } = req.params;
    const { phone, url, title, description } = req.body;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        // sendLinkPreview(chatId, url, text) - fold title/description into the caption text
        const text = [title, description].filter(Boolean).join('\n');
        const result = await sessionData.client.sendLinkPreview(phone, url, text || undefined);
        res.json({ success: true, result });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// ============================================
// CHAT MANAGEMENT APIs
// ============================================

// Get unread messages
app.get('/api/:session/unread-messages', async (req, res) => {
    const { session } = req.params;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        const messages = await sessionData.client.getUnreadMessages();
        res.json({ success: true, messages: messages || [] });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Get archived chats
app.get('/api/:session/all-chats-archived', async (req, res) => {
    const { session } = req.params;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        let chats = [];
        if (typeof sessionData.client.listChats === 'function') {
            chats = await sessionData.client.listChats({ only: 'archived' }).catch(() => []);
        }
        if (!Array.isArray(chats) || chats.length === 0) {
            if (sessionData.client.page && !sessionData.client.page.isClosed()) {
                chats = await sessionData.client.page.evaluate(async () => {
                    if (window.WPP?.chat?.list) {
                        return await window.WPP.chat.list({ only: 'archived' });
                    }
                    return [];
                }).catch(() => []);
            }
        }
        res.json({ success: true, chats: chats || [] });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Pin/Unpin chat
app.post('/api/:session/pin-chat', async (req, res) => {
    const { session } = req.params;
    const { chatId, pin = true } = req.body;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        if (pin) {
            await sessionData.client.pinChat(chatId, true);
        } else {
            await sessionData.client.pinChat(chatId, false);
        }
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Clear chat
app.post('/api/:session/clear-chat', async (req, res) => {
    const { session } = req.params;
    const { chatId, keepStarred = true } = req.body;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        await sessionData.client.clearChat(chatId, keepStarred);
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Mute chat
// `duration` is a count and `unit` one of 'hours' | 'minutes' | 'year',
// matching WPPConnect's sendMute(id, time, type) signature. Unmuting is a
// separate call (sendMute with no duration), so it is exposed as duration=0.
app.post('/api/:session/send-mute', async (req, res) => {
    const { session } = req.params;
    const { chatId, duration, unit } = req.body;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    const parsedDuration = Number(duration);
    const muteUnit = ['minutes', 'hours', 'year'].includes(unit) ? unit : 'hours';

    try {
        let result;
        if (parsedDuration === 0) {
            // Unmute: sendMute(id) with no duration lifts the mute
            result = await sessionData.client.sendMute(chatId);
        } else if (typeof sessionData.client.sendMute === 'function') {
            result = await sessionData.client.sendMute(chatId, parsedDuration > 0 ? parsedDuration : 8, muteUnit);
        } else if (sessionData.client.page && !sessionData.client.page.isClosed()) {
            result = await sessionData.client.page.evaluate(async ({ id, time }) => {
                if (window.WPP?.chat?.mute) {
                    return await window.WPP.chat.mute(id, { expiration: time });
                }
            }, { id: chatId, time: parsedDuration > 0 ? parsedDuration : 8 });
        }
        res.json({ success: true, result });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Check if contact is online
app.get('/api/:session/chat-is-online/:contactId', async (req, res) => {
    const { session, contactId } = req.params;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        const isOnline = await sessionData.client.getChatIsOnline(contactId);
        res.json({ success: true, isOnline });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Get last seen
app.get('/api/:session/last-seen/:contactId', async (req, res) => {
    const { session, contactId } = req.params;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        const lastSeen = await sessionData.client.getLastSeen(contactId);
        res.json({ success: true, lastSeen });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Get profile status
app.get('/api/:session/profile-status/:contactId', async (req, res) => {
    const { session, contactId } = req.params;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        const status = await sessionData.client.getStatus(contactId);
        res.json({ success: true, status });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// ============================================
// PROFILE APIs
// ============================================

// Set profile pic
app.post('/api/:session/set-profile-pic', async (req, res) => {
    const { session } = req.params;
    const { base64 } = req.body;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        await sessionData.client.setProfilePic(base64);
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Set profile status
app.post('/api/:session/profile-status', async (req, res) => {
    const { session } = req.params;
    const { status } = req.body;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        await sessionData.client.setProfileStatus(status);
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Change username
app.post('/api/:session/change-username', async (req, res) => {
    const { session } = req.params;
    const { name } = req.body;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        await sessionData.client.setProfileName(name);
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// ============================================
// MISC APIs
// ============================================

// Reject call
app.post('/api/:session/reject-call', async (req, res) => {
    const { session } = req.params;
    const { callId } = req.body;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        await sessionData.client.rejectCall(callId);
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Get battery level
app.get('/api/:session/get-battery-level', async (req, res) => {
    const { session } = req.params;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        const battery = await sessionData.client.getBatteryLevel();
        res.json({ success: true, battery });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Get my phone number
app.get('/api/:session/get-phone-number', async (req, res) => {
    const { session } = req.params;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        const number = await sessionData.client.getWid();
        res.json({ success: true, number });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Take screenshot
app.get('/api/:session/take-screenshot', async (req, res) => {
    const { session } = req.params;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        const screenshot = await sessionData.client.takeScreenshot();
        res.json({ success: true, screenshot });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Get broadcast lists
app.get('/api/:session/all-broadcast-list', async (req, res) => {
    const { session } = req.params;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        const broadcasts = await sessionData.client.getAllBroadcastList();
        res.json({ success: true, broadcasts });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});


// Socket.IO connection
io.on('connection', (socket) => {
    // WA-1: deliver only the sessions this client declared. A socket that
    // declares none is closed instead of joining an all-sessions stream.
    const declared = socket.handshake.auth?.sessions ?? socket.handshake.auth?.session;
    const requested = (Array.isArray(declared) ? declared : [declared])
        .filter((name) => typeof name === 'string' && SESSION_NAME.test(name));
    if (requested.length === 0) {
        console.warn('Client connected without a session scope; disconnecting:', socket.id);
        socket.disconnect(true);
        return;
    }
    for (const name of requested) socket.join(sessionRoom(name));
    console.log('Client connected:', socket.id, `sessions=${requested.join(',')}`);

    socket.on('disconnect', () => {
        console.log('Client disconnected:', socket.id);
    });
});

// Graceful shutdown
process.on('SIGINT', async () => {
    console.log('Shutting down...');
    for (const [name, session] of sessions) {
        if (session.client) {
            try {
                await session.client.close();
            } catch (e) {
                // Ignore
            }
        }
    }
    process.exit(0);
});

// --- Catalog / Product Management ---
const zlib = require('zlib');

// WA-5: the image resolver fetches caller-supplied URLs. Only public http(s)
// hosts are allowed — loopback, private ranges and cloud metadata are not.
function isPrivateIp(ip) {
    if (net.isIPv4(ip)) {
        const [a, b] = ip.split('.').map(Number);
        return a === 0 || a === 10 || a === 127
            || (a === 169 && b === 254)
            || (a === 172 && b >= 16 && b <= 31)
            || (a === 192 && b === 168)
            || (a === 100 && b >= 64 && b <= 127);
    }
    const lower = String(ip).toLowerCase();
    return lower === '::1' || lower === '::' || lower.startsWith('fc') || lower.startsWith('fd')
        || lower.startsWith('fe80') || lower.startsWith('ff') || lower.startsWith('::ffff:127.');
}

const MAX_REMOTE_IMAGE_BYTES = 5 * 1024 * 1024;

async function assertPublicImageUrl(raw) {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('unsupported protocol');
    if (parsed.username || parsed.password) throw new Error('credentials in URL');
    const records = await dns.lookup(parsed.hostname, { all: true, verbatim: true });
    if (!records.length) throw new Error('unresolvable host');
    for (const record of records) {
        if (isPrivateIp(record.address)) throw new Error('private address');
    }
}

let cachedFallbackPngDataUri = null;
function generateFallbackProductPngDataUri() {
    if (cachedFallbackPngDataUri) return cachedFallbackPngDataUri;
    const width = 240;
    const height = 240;
    const rawData = Buffer.alloc((width * 3 + 1) * height);
    for (let y = 0; y < height; y++) {
        const rowStart = y * (width * 3 + 1);
        rawData[rowStart] = 0;
        for (let x = 0; x < width; x++) {
            const px = rowStart + 1 + x * 3;
            const isBorder = x < 8 || x >= width - 8 || y < 8 || y >= height - 8;
            const isInnerFrame = (x >= 20 && x < width - 20 && (y === 20 || y === height - 21)) ||
                                 (y >= 20 && y < height - 20 && (x === 20 || x === width - 21));
            if (isBorder || isInnerFrame) {
                rawData[px] = 212;
                rawData[px + 1] = 175;
                rawData[px + 2] = 55;
            } else {
                rawData[px] = 12;
                rawData[px + 1] = 24;
                rawData[px + 2] = 41;
            }
        }
    }

    const crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) {
            c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        }
        crcTable[n] = c >>> 0;
    }
    function crc32(buf) {
        let c = 0xffffffff;
        for (let i = 0; i < buf.length; i++) {
            c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
        }
        return (c ^ 0xffffffff) >>> 0;
    }
    function makeChunk(type, data) {
        const len = Buffer.alloc(4);
        len.writeUInt32BE(data.length, 0);
        const typeBuf = Buffer.from(type, 'ascii');
        const crcInput = Buffer.concat([typeBuf, data]);
        const crcBuf = Buffer.alloc(4);
        crcBuf.writeUInt32BE(crc32(crcInput), 0);
        return Buffer.concat([len, typeBuf, data, crcBuf]);
    }

    const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8;
    ihdr[9] = 2;
    const idat = zlib.deflateSync(rawData);
    const pngBuffer = Buffer.concat([
        signature,
        makeChunk('IHDR', ihdr),
        makeChunk('IDAT', idat),
        makeChunk('IEND', Buffer.alloc(0)),
    ]);
    cachedFallbackPngDataUri = `data:image/png;base64,${pngBuffer.toString('base64')}`;
    return cachedFallbackPngDataUri;
}

async function resolveCatalogImageBase64(imageInput) {
    if (typeof imageInput === 'string' && imageInput.trim().length > 0) {
        const trimmed = imageInput.trim();
        if (trimmed.startsWith('data:image/') && trimmed.includes(';base64,')) {
            return trimmed;
        }
        if (trimmed.startsWith('/9j/')) {
            return `data:image/jpeg;base64,${trimmed}`;
        }
        if (trimmed.startsWith('iVBOR')) {
            return `data:image/png;base64,${trimmed}`;
        }
        if (trimmed.startsWith('UklGR')) {
            return `data:image/webp;base64,${trimmed}`;
        }
        if (/^[A-Za-z0-9+/=]{100,}$/.test(trimmed)) {
            return `data:image/jpeg;base64,${trimmed}`;
        }
        if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
            try {
                await assertPublicImageUrl(trimmed);
                const controller = new AbortController();
                const timer = setTimeout(() => controller.abort(), 10000);
                const resp = await fetch(trimmed, { signal: controller.signal, redirect: 'error' });
                clearTimeout(timer);
                if (resp.ok) {
                    const declared = Number(resp.headers.get('content-length') || 0);
                    if (declared > MAX_REMOTE_IMAGE_BYTES) throw new Error('image too large');
                    const contentType = (resp.headers.get('content-type') || 'image/jpeg').split(';')[0].trim();
                    const arrayBuf = await resp.arrayBuffer();
                    const buf = Buffer.from(arrayBuf);
                    if (buf.length > MAX_REMOTE_IMAGE_BYTES) throw new Error('image too large');
                    if (buf.length > 64) {
                        return `data:${contentType.startsWith('image/') ? contentType : 'image/jpeg'};base64,${buf.toString('base64')}`;
                    }
                }
            } catch (err) {
                console.warn('[Catalog] Failed to fetch remote image URL, using fallback:', err.message);
            }
        }
    }
    return generateFallbackProductPngDataUri();
}

function normalizeCatalogProduct(p) {
    if (!p || typeof p !== 'object') return p;
    const rawId = typeof p.id === 'object' && p.id !== null
        ? (p.id._serialized || p.id.id || String(p.id))
        : String(p.id || '');

    let priceAmount1000 = 0;
    let normalizedPrice = 0;
    if (p.priceAmount1000 !== undefined && p.priceAmount1000 !== null) {
        priceAmount1000 = Number(p.priceAmount1000) || 0;
        normalizedPrice = priceAmount1000 / 1000;
    } else if (p.price !== undefined && p.price !== null) {
        const rawNum = Number(p.price) || 0;
        if (p.retailer_id !== undefined || p.is_hidden !== undefined || p.image_cdn_urls !== undefined || (rawNum >= 10000 && rawNum % 1000 === 0)) {
            priceAmount1000 = rawNum;
            normalizedPrice = rawNum / 1000;
        } else {
            normalizedPrice = rawNum;
            priceAmount1000 = Math.round(rawNum * 1000);
        }
    }

    const cdnUrls = Array.isArray(p.image_cdn_urls) ? p.image_cdn_urls : [];
    const fullCdn = cdnUrls.find((u) => u && u.key === 'FULL')?.value || cdnUrls[0]?.value || '';
    const imageUrl = p.imageUrl || p.imageCdnUrl || fullCdn || p.image || '';
    const reviewStatus = p.reviewStatus || p.review_status ||
        (Array.isArray(p.capability_to_review_status) && p.capability_to_review_status[0]?.value) ||
        'APPROVED';

    return {
        ...p,
        id: rawId,
        name: p.name || '',
        description: p.description || '',
        price: normalizedPrice,
        priceAmount1000,
        currency: p.currency || 'INR',
        isHidden: Boolean(p.isHidden ?? p.is_hidden ?? false),
        url: p.url || '',
        retailerId: p.retailerId ?? p.retailer_id ?? '',
        availability: p.availability || 'in stock',
        reviewStatus,
        imageUrl,
    };
}

async function warmCatalogStore(sessionData) {
    try {
        const target = await resolveOwnChatId(sessionData);
        if (target && sessionData?.client?.getProducts) {
            await sessionData.client.getProducts(target, 100);
        }
    } catch (e) {
        console.warn('[Catalog] warmCatalogStore warning:', e.message);
    }
}

/**
 * Catalog edit that bypasses wa-js's broken WPP.catalog.editProduct chain.
 *
 * wa-js 4.7.2's catalog.editProduct(productId, params) resolves the store model
 * itself and then calls the whatsapp-functions editProduct POSITIONALLY with
 * (productModel). But the module wa-js's export predicate currently resolves on
 * WhatsApp Web takes an OPTIONS OBJECT ({product, width, height}) and forwards
 * `options.product` into WAWebBizProductCatalogBridge.editProduct — so the model
 * lands in the wrong slot, `options.product` reads undefined, and WhatsApp's own
 * code throws "Cannot read properties of undefined (reading 'id')" at
 * `product_id: e.id.toString()`. Verified live against the page bundle.
 *
 * This compat resolves the model the same way wa-js's assertGetProduct does
 * (with an explicit LID-fallback wid) and calls the functions-namespace
 * editProduct with the shape its arity implies, so no arg is dropped.
 */
async function editCatalogProductCompat(sessionData, productId, params) {
    const page = sessionData?.client?.page;
    if (!page || typeof page.evaluate !== 'function') return { supported: false };
    return page.evaluate(async ({ productId, params }) => {
        const wpp = window.WPP;
        const wa = wpp && wpp.whatsapp;
        if (!wpp || !wa || !wa.CatalogStore) {
            return {
                supported: false,
                reason: {
                    wpp: Boolean(wpp),
                    whatsapp: Boolean(wa),
                    catalogStore: Boolean(wa && wa.CatalogStore),
                },
            };
        }
        const prefs = wa.UserPrefs || {};
        const catalogWid = (typeof prefs.getMaybeMePnUser === 'function' && prefs.getMaybeMePnUser())
            || (typeof prefs.getMaybeMeLidUser === 'function' && prefs.getMaybeMeLidUser());
        if (!catalogWid) {
            return { supported: true, error: 'Unable to resolve the WhatsApp account id for the catalog store.' };
        }

        const store = wa.CatalogStore;
        let probe;
        let model = null;
        try {
            // Prefer the UI-path model (CatalogStore.get(wid).productCollection): it is
            // built from the server's product response (mapProductResponseToModel) and
            // carries the complete fields the edit mutation's GraphQL input needs.
            const catalogModel = typeof store.get === 'function' ? store.get(catalogWid) : null;
            const pc = catalogModel && catalogModel.productCollection;
            if (pc && typeof pc.get === 'function') {
                model = pc.get(productId);
            } else if (pc && Array.isArray(pc.models)) {
                model = pc.models.find((m) => String(m && m.id) === productId) || null;
            }
            if (!model) {
                // Fallback: the message-index model (what wa-js's assertGetProduct uses).
                const [collection] = await store.findProduct({ catalogWid, productId });
                model = collection && collection.msgProductCollection && collection.msgProductCollection._index
                    ? collection.msgProductCollection._index[productId]
                    : null;
            }
            probe = { found: Boolean(model), source: model ? 'catalog-store' : 'none' };
        } catch (e) {
            probe = { error: String(e && e.message) };
        }
        if (!model) {
            return {
                supported: true,
                error: `Product ${productId} is not present in the catalog store.`,
                probe,
            };
        }

        // The store model can miss the account binding that the catalog mutation
        // reads as `.id`/`catalogWid` when it is built from chat product messages.
        if (!model.id) {
            try { model.id = productId; } catch (e) { /* read-only attr */ }
        }
        if (!model.catalogWid) {
            try { model.catalogWid = catalogWid; } catch (e) { /* read-only attr */ }
        }

        // Same merge wa-js's editProduct performs: drop undefined params, assign
        // the rest straight onto the live model.
        for (const key of Object.keys(params || {})) {
            if (params[key] !== undefined && params[key] !== null) {
                try { model[key] = params[key]; } catch (e) { /* read-only attr */ }
            }
        }

        const fnEdit = wa.functions && typeof wa.functions.editProduct === 'function'
            ? wa.functions.editProduct
            : null;
        if (!fnEdit) {
            return { supported: false, reason: { functionsEditMissing: true } };
        }

        // Capture the GraphQL response so server rejections surface their real
        // reason (Meta returns the actionable text only in the response body —
        // the page-side error it throws is a bare ServerStatusCodeError).
        const graphQlErrors = [];
        const origFetch = window.fetch;
        try {
            window.fetch = function () {
                const p = origFetch.apply(this, arguments);
                try {
                    const a0 = arguments[0];
                    const u = typeof a0 === 'string' ? a0 : (a0 && a0.url) || '';
                    if (/graphql|bstore|catalog/i.test(u)) {
                        p.then(async (res) => {
                            let txt = '';
                            try { txt = await res.clone().text(); } catch (e) { /* noop */ }
                            if (txt && txt.indexOf('"errors"') !== -1) {
                                try {
                                    const parsed = JSON.parse(txt);
                                    for (const er of ((parsed && parsed.errors) || []).slice(0, 2)) {
                                        graphQlErrors.push({
                                            code: er && er.code,
                                            summary: er && er.summary,
                                            description: er && er.description,
                                        });
                                    }
                                } catch (e) { /* noop */ }
                            }
                        }).catch(() => null);
                    }
                } catch (e) { /* noop */ }
                return p;
            };
        } catch (e) { /* leave fetch alone if the hook cannot install */ }

        let editErr = null;
        try {
            if (fnEdit.length === 1) {
                // Current WhatsApp Web builds: the resolved wrapper takes an options
                // object and forwards (options.product, options.width, options.height).
                await fnEdit({ product: model, width: 100, height: 100 });
            } else {
                // Older builds: plain positional (productModel, width, height).
                await fnEdit(model, 100, 100);
            }
        } catch (e) {
            editErr = e;
        } finally {
            try { window.fetch = origFetch; } catch (e) { /* noop */ }
        }

        // Give the in-flight fetch capture a moment to land.
        if (editErr || graphQlErrors.length) {
            await new Promise((r) => setTimeout(r, 1200));
        }

        if (!editErr) {
            return { supported: true, ok: true, probe };
        }

        {
            const e = editErr;
            const rawStack = String((e && e.stack) || '');
            const stack = rawStack.split('\n').slice(0, 4).join(' | ');
            const modelDump = model ? {
                id: model.id === undefined || model.id === null ? null : String(model.id),
                hasCatalogWid: Boolean(model.catalogWid),
                catalogWidSerialized: model.catalogWid && typeof model.catalogWid === 'object'
                    ? String(model.catalogWid._serialized || model.catalogWid.id || '')
                    : (model.catalogWid == null ? null : String(model.catalogWid)),
                hasMedia: 'media' in model,
                hasProductImageCollection: 'productImageCollection' in model,
                productImageCollectionSize: model.productImageCollection && typeof model.productImageCollection === 'object'
                    ? (typeof model.productImageCollection.length === 'number'
                        ? model.productImageCollection.length
                        : (Array.isArray(model.productImageCollection.models) ? model.productImageCollection.models.length : null))
                    : null,
                additionalImages: Array.isArray(model.additionalImageCdnUrl) ? model.additionalImageCdnUrl.length : null,
                priceAmount1000: model.priceAmount1000,
                fnEditLength: fnEdit.length,
                keys: Object.keys(model).slice(0, 40),
            } : null;
            const errCtor = e && e.constructor ? e.constructor.name : typeof e;
            const errText = e && e.message ? String(e.message) : String(e || '(no message)');
            // Map Meta's server rejection to an operator-actionable message. The catalog
            // edit endpoint has been observed rejecting this session with 2498049 (Bad
            // Request "while getting catalog"), 2498050 (Unauthorised) and 2498055
            // (Internal server error) — different codes, same verdict, across payload
            // and identity variants. Treat all three as the linked-session edit gate.
            const gql = graphQlErrors[0];
            const GATE_CODES = [2498049, 2498050, 2498055];
            let friendly = `Catalog edit rejected by WhatsApp (${errCtor}): ${errText}`;
            if (gql && GATE_CODES.includes(Number(gql.code))) {
                friendly = 'WhatsApp no longer allows editing catalog products from this linked session '
                    + `(GraphQL code ${gql.code}: ${gql.summary || 'rejected'}). Catalog management for this `
                    + 'account is restricted to the WhatsApp Business phone app or Meta Commerce Manager — '
                    + 'relinking the WhatsApp session may also restore it.';
            } else if (gql) {
                friendly = `WhatsApp rejected the catalog edit (GraphQL code ${gql.code || 'n/a'})`;
                if (gql.summary) friendly += `: ${gql.summary}`;
            }
            return {
                supported: true,
                error: friendly,
                stack,
                fullStack: rawStack,
                modelDump,
                probe,
                graphQlErrors,
            };
        }
    }, { productId, params });
}

// Get all products from catalog
app.get('/api/:session/catalog/products', async (req, res) => {
    const { session } = req.params;
    const count = parseInt(req.query.count, 10) || 100;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        const target = req.query.chatId || req.query.phone || await resolveOwnChatId(sessionData);
        if (!target) {
            return res.status(400).json({ success: false, error: 'Unable to resolve catalog chat id; pass ?chatId=<chatId>' });
        }
        const rawProducts = await sessionData.client.getProducts(target, count);
        const list = Array.isArray(rawProducts) ? rawProducts.map(normalizeCatalogProduct) : [];
        res.json({ success: true, products: list });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Get specific product
app.get('/api/:session/catalog/products/:productId', async (req, res) => {
    const { session, productId } = req.params;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        const target = req.query.chatId || req.query.phone || await resolveOwnChatId(sessionData);
        if (!target) {
            return res.status(400).json({ success: false, error: 'Unable to resolve catalog chat id; pass ?chatId=<chatId>' });
        }
        const product = await sessionData.client.getProductById(target, productId);
        res.json({ success: true, product: normalizeCatalogProduct(product) });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Create product
app.post('/api/:session/catalog/products', requireCatalogGrant('create'), async (req, res) => {
    const { session } = req.params;
    const { name, image, imageBase64, imageUrl, price, currency, isHidden, url, retailerId, description } = req.body;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    if (!name || !String(name).trim()) {
        return res.status(400).json({ success: false, error: 'Product name is required' });
    }

    try {
        const resolvedBase64 = await resolveCatalogImageBase64(image || imageBase64 || imageUrl);
        const numericPrice = Number(price) || 0;
        const waJsScaledPrice = numericPrice > 0 ? numericPrice / 10 : 0;

        const rawResult = await sessionData.client.createProduct(
            String(name).trim(),
            resolvedBase64,
            description || '',
            waJsScaledPrice,
            Boolean(isHidden),
            url || '',
            retailerId || '',
            currency || 'INR'
        );
        const normalized = normalizeCatalogProduct(rawResult);
        if (numericPrice > 0 && normalized && typeof normalized === 'object') {
            normalized.price = numericPrice;
            normalized.priceAmount1000 = Math.round(numericPrice * 1000);
        }
        res.json({
            success: true,
            productId: normalized?.id || rawResult?.id || undefined,
            result: normalized,
        });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Edit product
app.put('/api/:session/catalog/products/:productId', requireCatalogGrant('update'), async (req, res) => {
    const { session, productId } = req.params;
    const rawOptions = req.body.options && typeof req.body.options === 'object' ? req.body.options : req.body;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        const editOptions = { ...rawOptions };
        const imagePayload = editOptions.image || editOptions.imageBase64 || editOptions.imageUrl;
        delete editOptions.image;
        delete editOptions.imageBase64;
        delete editOptions.imageUrl;

        if (editOptions.price !== undefined && editOptions.price !== null) {
            const numericPrice = Number(editOptions.price);
            if (!Number.isNaN(numericPrice)) {
                editOptions.priceAmount1000 = Math.round(numericPrice * 1000);
                editOptions.currency = editOptions.currency || 'INR';
            }
        }

        let result;
        let lastError = null;

        // Preferred path: the page-side compat edit. It resolves the correct
        // WhatsApp Web call shape itself (wa-js's own WPP.catalog.editProduct
        // currently mis-routes the product into an options-object wrapper and
        // dies with "Cannot read properties of undefined (reading 'id')").
        const compat = await editCatalogProductCompat(sessionData, productId, editOptions)
            .catch((compatErr) => ({ supported: false, error: compatErr && compatErr.message }));

        if (compat && compat.ok) {
            result = { ...editOptions, id: productId };
        } else if (compat && Array.isArray(compat.graphQlErrors) && compat.graphQlErrors.length > 0) {
            // The correctly-shaped request reached WhatsApp and the server itself
            // rejected it — a legacy retry cannot change that verdict. Surface the
            // captured reason directly.
            console.warn('[Catalog] compat edit outcome:', JSON.stringify(compat));
            lastError = new Error(compat.error || 'WhatsApp rejected the catalog edit');
            lastError.catalogEdit = {
                fullStack: compat.fullStack,
                modelDump: compat.modelDump,
                probe: compat.probe,
                reason: compat.reason,
                graphQlErrors: compat.graphQlErrors,
            };
            throw lastError;
        } else {
            if (compat && compat.error) console.warn('[Catalog] compat edit outcome:', JSON.stringify(compat));
            // Legacy path: wa-js catalog.editProduct. Works on builds where the
            // resolved module still takes (product, width, height) positionally;
            // retried once after warming the catalog store.
            try {
                result = await sessionData.client.editProduct(productId, editOptions);
            } catch (firstErr) {
                lastError = firstErr;
                await warmCatalogStore(sessionData);
                try {
                    result = await sessionData.client.editProduct(productId, editOptions);
                } catch (retryErr) {
                    lastError = retryErr;
                    if (compat && compat.error) {
                        lastError = new Error(compat.error);
                    }
                    if (compat && (compat.fullStack || compat.modelDump || compat.probe || compat.reason || compat.graphQlErrors)) {
                        lastError.catalogEdit = {
                            fullStack: compat.fullStack,
                            modelDump: compat.modelDump,
                            probe: compat.probe,
                            reason: compat.reason,
                            graphQlErrors: compat.graphQlErrors,
                        };
                    }
                    throw lastError;
                }
            }
        }

        if (imagePayload && typeof sessionData.client.changeProductImage === 'function') {
            try {
                const resolvedBase64 = await resolveCatalogImageBase64(imagePayload);
                result = await sessionData.client.changeProductImage(productId, resolvedBase64);
            } catch (imgErr) {
                console.warn('[Catalog] Optional image update warning:', imgErr.message);
            }
        }

        if (editOptions.isHidden !== undefined && typeof sessionData.client.setProductVisibility === 'function') {
            await sessionData.client.setProductVisibility(productId, !editOptions.isHidden).catch(() => {});
        }

        res.json({ success: true, result: normalizeCatalogProduct(result) });
    } catch (error) {
        const payload = { success: false, error: error.message };
        if (error && error.catalogEdit) payload.catalogEdit = error.catalogEdit;
        res.status(500).json(payload);
    }
});

// Delete product
app.delete('/api/:session/catalog/products/:productId', requireCatalogGrant('delete'), async (req, res) => {
    const { session, productId } = req.params;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        let result = await sessionData.client.delProducts([productId]);
        if (result && result.status === 500) {
            await warmCatalogStore(sessionData);
            result = await sessionData.client.delProducts([productId]);
        }
        const ok = !result || result.status !== 500;
        if (!ok) {
            return res.status(500).json({ success: false, error: 'WhatsApp rejected catalog deletion', result });
        }
        res.json({ success: true, result });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// ==============================
// LABELS ENDPOINTS
// ==============================

// Get all labels
app.get('/api/:session/labels', async (req, res) => {
    const { session } = req.params;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        const labels = await sessionData.client.getAllLabels();
        res.json({ success: true, labels });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Add new label
app.post('/api/:session/labels', async (req, res) => {
    const { session } = req.params;
    const { name, color } = req.body;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        const result = await sessionData.client.addNewLabel(name, { labelColor: color });
        res.json({ success: true, result });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Add or remove label from chat
app.post('/api/:session/labels/:labelId', async (req, res) => {
    const { session, labelId } = req.params;
    const { chatIds, action = 'add' } = req.body; // action: 'add' or 'remove'
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        const result = await sessionData.client.addOrRemoveLabels(
            Array.isArray(chatIds) ? chatIds : [chatIds],
            [{ labelId, type: action }]
        );
        res.json({ success: true, result });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Delete label
app.delete('/api/:session/labels/:labelId', async (req, res) => {
    const { session, labelId } = req.params;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        const result = await sessionData.client.deleteLabel(labelId);
        res.json({ success: true, result });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Get chats by label
app.get('/api/:session/labels/:labelId/chats', async (req, res) => {
    const { session, labelId } = req.params;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        let chats = [];
        if (sessionData.client.page && !sessionData.client.page.isClosed()) {
            chats = await sessionData.client.page.evaluate(async (id) => {
                if (window.WPP?.labels?.getChatsByLabel) {
                    return await window.WPP.labels.getChatsByLabel(id);
                }
                const label = window.Store?.Label?.get(id);
                if (label?.chatIds) {
                    return label.chatIds;
                }
                return [];
            }, labelId).catch(() => []);
        }
        res.json({ success: true, chats: chats || [] });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// ==============================
// BUSINESS PROFILE ENDPOINTS
// ==============================

app.get('/api/:session/business-profile', async (req, res) => {
    const { session } = req.params;
    const { chatId } = req.query;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        let targetChatId = chatId;
        if (!targetChatId) {
            targetChatId = await resolveOwnChatId(sessionData);
        }
        if (!targetChatId) {
            return res.status(400).json({ success: false, error: 'Unable to resolve chat id; pass ?chatId=<chatId>' });
        }
        const profile = await sessionData.client.getBusinessProfile(targetChatId);
        res.json({ success: true, profile });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Edit own business profile
app.put('/api/:session/business-profile', async (req, res) => {
    const { session } = req.params;
    const { description, email, website, address, categories } = req.body;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        const result = await sessionData.client.editBusinessProfile({
            description,
            email,
            website: Array.isArray(website) ? website : [website].filter(Boolean),
            address,
            categories
        });
        res.json({ success: true, result });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// ==============================
// ORDER MESSAGE ENDPOINTS
// ==============================

// Send order message
app.post('/api/:session/send-order', async (req, res) => {
    const { session } = req.params;
    const { phone, items, options } = req.body;
    const sessionData = sessions.get(session);

    if (!sessionData || !sessionData.client) {
        return res.status(404).json({ success: false, error: 'Session not connected' });
    }

    try {
        // items: array of { productId, quantity }
        const result = await sessionData.client.sendOrderMessage(phone, items, options || {});
        res.json({ success: true, result });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});


// Auto-restore saved sessions on startup
async function autoRestoreSavedSessions() {
    try {
        if (!fs.existsSync(TOKENS_BASE_DIR)) return;
        const entries = fs.readdirSync(TOKENS_BASE_DIR, { withFileTypes: true });
        for (const entry of entries) {
            if (entry.isDirectory() && SESSION_NAME.test(entry.name)) {
                const sessionName = entry.name;
                // Ignore legacy _phone dirs if primary session exists
                if (sessionName.endsWith('_phone') && fs.existsSync(path.join(TOKENS_BASE_DIR, sessionName.replace('_phone', '')))) {
                    continue;
                }
                const tokenPath = path.join(TOKENS_BASE_DIR, sessionName);
                const idbPath = path.join(tokenPath, 'Default', 'IndexedDB', 'https_web.whatsapp.com_0.indexeddb.leveldb');
                const isVerifiedSession = fs.existsSync(path.join(tokenPath, '.authenticated'));
                if (fs.existsSync(idbPath) && isVerifiedSession) {
                    console.log(`[${sessionName}] Found existing session profile on disk, auto-restoring...`);
                    const sessionData = newSessionData();
                    sessions.set(sessionName, sessionData);
                    bootSession({ session: sessionName, sessionData }).catch(err => {
                        console.warn(`[${sessionName}] Auto-restore failed:`, err?.message || err);
                    });
                }
            }
        }
    } catch (e) {
        console.error('Error auto-restoring sessions:', e.message);
    }
}

process.on('SIGTERM', () => process.emit('SIGINT'));

// Start server
server.listen(PORT, '127.0.0.1', () => {
    console.log(`WPPConnect Sidecar running on http://127.0.0.1:${PORT}`);
    console.log('Health check: /health');
    console.log('API docs: /api/status');
    autoRestoreSavedSessions();
});
