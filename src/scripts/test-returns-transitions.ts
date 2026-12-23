/**
 * Credit-note transition rules used by the server returns route.
 * Run: npx tsx src/scripts/test-returns-transitions.ts
 */
import assert from 'node:assert/strict';
import { isTransitionAllowed, transitionError, transitionTarget } from '../lib/returns-transitions';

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

console.log('returns-transitions');

test('approve only from pending', () => {
    assert.equal(isTransitionAllowed('approve', 'pending'), true);
    for (const status of ['approved', 'refunded', 'exchanged', 'cancelled']) {
        assert.equal(isTransitionAllowed('approve', status), false, status);
    }
});

test('refund and exchange only from approved', () => {
    assert.equal(isTransitionAllowed('refund', 'approved'), true);
    assert.equal(isTransitionAllowed('exchange', 'approved'), true);
    for (const status of ['pending', 'refunded', 'exchanged', 'cancelled']) {
        assert.equal(isTransitionAllowed('refund', status), false, `refund ${status}`);
        assert.equal(isTransitionAllowed('exchange', status), false, `exchange ${status}`);
    }
});

test('cancel only from pending', () => {
    assert.equal(isTransitionAllowed('cancel', 'pending'), true);
    assert.equal(isTransitionAllowed('cancel', 'approved'), false);
    assert.equal(isTransitionAllowed('cancel', 'refunded'), false);
});

test('a new note is created in pending', () => {
    assert.equal(isTransitionAllowed('create', undefined), true);
    assert.equal(isTransitionAllowed('create', 'pending'), true);
    assert.equal(isTransitionAllowed('create', 'approved'), false);
});

test('the target status follows the action', () => {
    assert.equal(transitionTarget('approve'), 'approved');
    assert.equal(transitionTarget('refund'), 'refunded');
    assert.equal(transitionTarget('exchange'), 'exchanged');
    assert.equal(transitionTarget('cancel'), 'cancelled');
    assert.equal(transitionTarget('create'), null);
});

test('refusal explains the blocked transition', () => {
    assert.match(transitionError('approve', 'cancelled'), /cancelled/);
    assert.match(transitionError('cancel', 'approved'), /only a pending return/);
    assert.match(transitionError('refund', 'pending'), /must be approved/);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
