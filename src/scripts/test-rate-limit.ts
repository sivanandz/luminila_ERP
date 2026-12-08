/**
 * Verification for the fixed-window rate limiter used by public routes.
 * Run: npm test
 */

import assert from 'node:assert/strict';
import { FixedWindowRateLimiter, clientKeyFromHeaders } from '../lib/rate-limit';

let passed = 0;
let failed = 0;

function test(name: string, fn: () => void) {
    try {
        fn();
        passed += 1;
        console.log(`  PASS  ${name}`);
    } catch (error) {
        failed += 1;
        console.error(`  FAIL  ${name}`);
        console.error(`        ${error instanceof Error ? error.message : String(error)}`);
    }
}

console.log('rate-limit');

test('requests inside the limit are allowed', () => {
    const limiter = new FixedWindowRateLimiter({ max: 3, windowMs: 1000 });
    assert.equal(limiter.check('ip', 0).allowed, true);
    assert.equal(limiter.check('ip', 10).allowed, true);
    const third = limiter.check('ip', 20);
    assert.equal(third.allowed, true);
    assert.equal(third.remaining, 0);
});

test('the request after the limit is refused with a retry hint', () => {
    const limiter = new FixedWindowRateLimiter({ max: 2, windowMs: 1000 });
    limiter.check('ip', 0);
    limiter.check('ip', 0);
    const blocked = limiter.check('ip', 250);
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.remaining, 0);
    assert.equal(blocked.retryAfterMs, 750);
});

test('the window resets after it expires', () => {
    const limiter = new FixedWindowRateLimiter({ max: 1, windowMs: 1000 });
    assert.equal(limiter.check('ip', 0).allowed, true);
    assert.equal(limiter.check('ip', 500).allowed, false);
    assert.equal(limiter.check('ip', 1000).allowed, true);
});

test('keys are independent', () => {
    const limiter = new FixedWindowRateLimiter({ max: 1, windowMs: 1000 });
    assert.equal(limiter.check('a', 0).allowed, true);
    assert.equal(limiter.check('b', 0).allowed, true);
    assert.equal(limiter.check('a', 0).allowed, false);
});

test('pruning drops only expired windows', () => {
    const limiter = new FixedWindowRateLimiter({ max: 2, windowMs: 1000 });
    limiter.check('old', 0);
    limiter.check('fresh', 900);
    assert.equal(limiter.prune(1000), 1);
    assert.equal(limiter.size(), 1);
});

test('forwarding headers are ignored unless a trusted proxy is configured (T-06)', () => {
    const forged = new Headers({
        'x-forwarded-for': '203.0.113.9, 10.0.0.2',
        'cf-connecting-ip': '198.51.100.99',
        'x-real-ip': '198.51.100.4',
    });
    const key = clientKeyFromHeaders(forged);
    assert.ok(key.startsWith('direct:'), `forged headers must not select a bucket, got ${key}`);
    // A route that opts into a shared bucket gets it — forged headers still cannot pick another one.
    assert.equal(clientKeyFromHeaders(forged, 'otp'), 'otp');
    assert.equal(clientKeyFromHeaders(new Headers(), 'otp'), 'otp');
});

test('the client key uses the right-most untrusted forwarded hop when proxy trust is on', () => {
    process.env.TRUST_PROXY_HEADERS = '1';
    try {
        const headers = new Headers({ 'x-forwarded-for': '203.0.113.9, 10.0.0.2' });
        assert.equal(clientKeyFromHeaders(headers), '10.0.0.2');

        // TRUSTED_PROXY_HOPS moves the selection left past our own proxies.
        process.env.TRUSTED_PROXY_HOPS = '1';
        try {
            assert.equal(clientKeyFromHeaders(headers), '203.0.113.9');
        } finally {
            delete process.env.TRUSTED_PROXY_HOPS;
        }

        const realIp = new Headers({ 'x-real-ip': '198.51.100.4' });
        assert.equal(clientKeyFromHeaders(realIp), '198.51.100.4');

        // No forwarding header: a separate bucket per request, never a shared
        // "unknown" that one caller can exhaust for everyone.
        const first = clientKeyFromHeaders(new Headers());
        const second = clientKeyFromHeaders(new Headers());
        assert.ok(first.startsWith('direct:'));
        assert.notEqual(first, second);
    } finally {
        delete process.env.TRUST_PROXY_HEADERS;
    }
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
