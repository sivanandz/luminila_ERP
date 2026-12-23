/**
 * Over-return allowance: SQLite cap triggers, the readable-message hook and the
 * advisory `cnr` return-line claim. Static only - reads the shipped files, no
 * live PocketBase needed.
 * Run: npx tsx src/scripts/test-returns-allowance.ts
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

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

const root = join(__dirname, '..', '..');
const read = (relative: string) => readFileSync(join(root, relative), 'utf8');

const MIGRATION = 'pocketbase/pb_migrations/1795900000_credit_note_return_allowance.js';
const HOOK = 'pocketbase/pb_hooks/credit_guard.pb.js';
const HOOK_LIB = 'pocketbase/pb_hooks/credit_guard_lib.js';
const RETURNS = 'src/lib/returns.ts';

// Same FNV-1a/base36 body as the claim ids in src/lib/returns.ts.
function claimId(prefix: string, input: string): string {
    let hash = 2166136261 >>> 0;
    for (let index = 0; index < input.length; index += 1) {
        hash ^= input.charCodeAt(index);
        hash = Math.imul(hash, 16777619) >>> 0;
    }
    return `${prefix}${hash.toString(36).padStart(12, '0').slice(0, 12)}`;
}
const returnLineClaimId = (invoiceItemId: string) => claimId('cnr', `return-line:${invoiceItemId}`);
const approvalClaimId = (noteId: string) => claimId('cna', noteId);
const settlementClaimId = (noteId: string) => claimId('cna', `settlement:${noteId}`);

console.log('returns-allowance');

test('the migration installs the cap and cancel-guard triggers', () => {
    assert.ok(existsSync(join(root, MIGRATION)), `${MIGRATION} exists`);
    const sql = read(MIGRATION);
    for (const trigger of [
        'credit_note_items_cap_insert',
        'credit_note_items_cap_update',
        'credit_notes_reactivate_cap',
        'credit_notes_cancel_guard',
    ]) {
        assert.match(sql, new RegExp(`CREATE TRIGGER IF NOT EXISTS ${trigger}`), trigger);
        assert.match(sql, new RegExp(`DROP TRIGGER IF EXISTS \\$\\{name\\}`), 'down drops by name');
        assert.match(sql, new RegExp(`'${trigger}'`), `down lists ${trigger}`);
    }
    assert.equal(sql.match(/app\.db\(\)\.newQuery\(`[\s\S]*?CREATE TRIGGER/g)?.length, 4, 'four CREATE TRIGGER statements');
});

test('the cap SQL sums non-cancelled siblings against the invoiced line', () => {
    const sql = read(MIGRATION);
    assert.match(sql, /BEFORE INSERT ON credit_note_items/);
    assert.match(sql, /BEFORE UPDATE OF quantity, original_invoice_item ON credit_note_items/);
    assert.match(sql, /BEFORE UPDATE OF status ON credit_notes/);
    assert.match(sql, /RAISE\(ABORT, 'Return quantity exceeds the invoiced quantity for this line\.'\)/);
    assert.match(sql, /RAISE\(ABORT, 'Cannot reactivate this credit note/);
    assert.match(sql, /SUM\(ci\.quantity\)/);
    assert.match(sql, /COALESCE\(cn\.status, ''\) != 'cancelled'/);
    assert.match(sql, /SELECT COALESCE\(quantity, 0\) FROM invoice_items WHERE id = NEW\.original_invoice_item/);
    assert.match(sql, /ci\.id != NEW\.id/, 'update excludes the edited row itself');
    assert.match(sql, /OLD\.status = 'cancelled' AND NEW\.status != 'cancelled'/, 'reactivation is the guarded transition');
    assert.match(sql, /OLD\.status != 'cancelled' AND NEW\.status = 'cancelled' AND OLD\.status != 'pending'/, 'only a pending note may be cancelled');
    assert.match(sql, /RAISE\(ABORT, 'Only a pending credit note can be cancelled\.'\)/);
});

test('the migration follows the repo migrate() style', () => {
    const sql = read(MIGRATION);
    assert.match(sql, /^\/\/\/ <reference path="\.\.\/pb_data\/types\.d\.ts" \/>/);
    assert.match(sql, /migrate\(\(app\) => \{/);
    assert.match(sql, /\}, \(app\) => \{/);
});

test('the hook files exist and reference the guard library', () => {
    assert.ok(existsSync(join(root, HOOK)), `${HOOK} exists`);
    assert.ok(existsSync(join(root, HOOK_LIB)), `${HOOK_LIB} exists`);
    const hook = read(HOOK);
    assert.match(hook, /require\(__hooks \+ '\/credit_guard_lib\.js'\)/);
    assert.equal(hook.match(/credit_guard_lib\.js/g)?.length, 3, 'every handler loads the guard');
    assert.match(hook, /onRecordCreate\(/, 'create on credit_note_items');
    assert.match(hook, /onRecordUpdate\([\s\S]*?'credit_note_items'\);/);
    assert.match(hook, /onRecordUpdate\([\s\S]*?'credit_notes'\);/);
    assert.match(hook, /guard\.assertWithin\(e\.app/);
    const code = hook.split(/\r?\n/).filter((line) => !line.trim().startsWith('//')).join('\n');
    assert.equal(code.match(/e\.next\(\)/g)?.length, 4, 'each handler path calls e.next()');

    const lib = read(HOOK_LIB);
    assert.match(lib, /module\.exports = \{ assertWithin, credited, invLine, noteStatus \}/);
    assert.match(lib, /function assertWithin\(txApp, invoiceItemId, quantity, excludeId\)/);
    assert.match(lib, /throw new BadRequestError\(/, 'readable refusal instead of a generic 400');
});

test('the cnr return-line claim is a distinct namespace from the cna claims', () => {
    const ids = [
        'ii8k3m2p1q9x4z7',
        'ii9a1b2c3d4e5f6',
        'creditnote12345',
    ];
    for (const id of ids) {
        const line = returnLineClaimId(id);
        assert.match(line, /^cnr[a-z0-9]{12}$/, `15-char lowercase id (${line})`);
        assert.notEqual(line, approvalClaimId(id));
        assert.notEqual(line, settlementClaimId(id));
        assert.notEqual(line, approvalClaimId(`settlement:${id}`));
    }
    for (const note of ids) {
        assert.match(approvalClaimId(note), /^cna[a-z0-9]{12}$/);
        assert.match(settlementClaimId(note), /^cna[a-z0-9]{12}$/);
        assert.notEqual(approvalClaimId(note), settlementClaimId(note));
    }
});

test('the return claim is held around the prior-returns read and released in finally', () => {
    const source = read(RETURNS);
    assert.match(source, /function returnLineClaimId\(invoiceItemId: string\): string \{\r?\n\s+return claimId\('cnr', `return-line:\$\{invoiceItemId\}`\);/);
    const claimAt = source.indexOf('if (await claimReturnLine(itemId, tenantEmail))');
    const readAt = source.indexOf('const priorReturns = await pb');
    const finallyAt = source.indexOf('} finally {', readAt);
    assert.ok(claimAt > 0 && readAt > claimAt, 'the claim is taken before the prior-returns read');
    assert.ok(finallyAt > readAt, 'a finally releases the claims');
    assert.match(source.slice(finallyAt, finallyAt + 200), /releaseReturnLine\(itemId\)/);
    assert.doesNotMatch(source, /breakStale|return_line_reservation/, 'no lease/stale machinery');
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
