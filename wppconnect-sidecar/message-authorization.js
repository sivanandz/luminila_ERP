// Shared by the ERP issuer and the sidecar. Keep the signing key out of browsers.
const MESSAGE_ACTIONS = Object.freeze([
    'send-message', 'send-file', 'send-image', 'send-video', 'send-audio',
    'send-location', 'send-contact', 'reply-message', 'forward-message',
    'send-text-storie', 'send-image-storie', 'send-video-storie',
    'react-message', 'edit-message', 'send-poll-message', 'send-sticker',
    'send-link-preview', 'send-order',
]);
const TTL_SECONDS = 60;

function messageGrantKey(value, sidecarSecret) {
    const key = (value || '').trim();
    return /^[0-9a-f]{64}$/.test(key) && key !== (sidecarSecret || '').trim() ? key : '';
}

function fromHex(hex) {
    return Uint8Array.from(hex.match(/../g) || [], (byte) => parseInt(byte, 16));
}

function importKey(key, usage) {
    return crypto.subtle.importKey('raw', fromHex(key), { name: 'HMAC', hash: 'SHA-256' }, false, [usage]);
}

function grantData(session, action, expiry) {
    return new TextEncoder().encode(JSON.stringify(['wpp-message-v1', session, action, expiry]));
}

async function issueMessageGrant(key, session, action, now = Math.floor(Date.now() / 1000)) {
    const expiry = now + TTL_SECONDS;
    const mac = await crypto.subtle.sign('HMAC', await importKey(key, 'sign'), grantData(session, action, expiry));
    return expiry + '.' + Array.from(new Uint8Array(mac), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function verifyMessageGrant(key, session, action, grant, now = Math.floor(Date.now() / 1000)) {
    if (!key || typeof grant !== 'string') return false;
    const parts = /^(\d{1,12})\.([0-9a-f]{64})$/.exec(grant);
    if (!parts) return false;
    const expiry = Number(parts[1]);
    if (expiry <= now || expiry > now + TTL_SECONDS) return false;
    return crypto.subtle.verify('HMAC', await importKey(key, 'verify'), fromHex(parts[2]), grantData(session, action, expiry));
}

module.exports = { MESSAGE_ACTIONS, messageGrantKey, issueMessageGrant, verifyMessageGrant };
