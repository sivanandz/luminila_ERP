// Shared by the ERP grant issuer and the sidecar. The key is never sent to the browser.
const { createHmac, timingSafeEqual } = require('node:crypto');

const TTL_SECONDS = 60;

function catalogGrantKey(value, sidecarSecret) {
    const key = (value || '').trim();
    return /^[0-9a-f]{64}$/.test(key) && key !== (sidecarSecret || '').trim() ? key : '';
}

function signature(key, session, action, expiry) {
    return createHmac('sha256', Buffer.from(key, 'hex'))
        .update(JSON.stringify(['wpp-catalog-v1', session, action, expiry]))
        .digest();
}

function issueCatalogGrant(key, session, action, now = Math.floor(Date.now() / 1000)) {
    const expiry = now + TTL_SECONDS;
    return expiry + '.' + signature(key, session, action, expiry).toString('hex');
}

function verifyCatalogGrant(key, session, action, grant, now = Math.floor(Date.now() / 1000)) {
    if (!key || typeof grant !== 'string') return false;
    const parts = /^(\d{1,12})\.([0-9a-f]{64})$/.exec(grant);
    if (!parts) return false;
    const expiry = Number(parts[1]);
    if (expiry <= now || expiry > now + TTL_SECONDS) return false;
    return timingSafeEqual(signature(key, session, action, expiry), Buffer.from(parts[2], 'hex'));
}

module.exports = { catalogGrantKey, issueCatalogGrant, verifyCatalogGrant };
