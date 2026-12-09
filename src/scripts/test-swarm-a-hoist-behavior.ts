/**
 * Phase-4 independent behavior/integration suite (Test Writer A).
 *
 * Covers the deterministic AC-01 gates for the formatINR hoist without
 * importing or copying the build-phase hardening test:
 *   - exactly one module-level Intl.NumberFormat construction, zero per call
 *   - the 11 frozen golden rows, byte-exact
 *   - export shape: function with arity 1
 *   - repeated-call stability and output equality with a fresh formatter
 *
 * Run: npx --no-install tsx src/scripts/test-swarm-a-hoist-behavior.ts
 * Not chained in package.json (recorded coverage gap).
 */

import assert from 'node:assert/strict';

const SUITE = 'swarm-a formatINR hoist behavior+integration';

const INR_OPTIONS: Intl.NumberFormatOptions = {
    style: 'currency',
    currency: 'INR',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
};

// Contract §1 golden table, in contract order.
const GOLDEN_ROWS: ReadonlyArray<readonly [label: string, input: number, expected: string]> = [
    ['0', 0, '₹0.00'],
    ['1', 1, '₹1.00'],
    ['-1', -1, '-₹1.00'],
    ['0.5', 0.5, '₹0.50'],
    ['1234.567', 1234.567, '₹1,234.57'],
    ['99999999.999', 99999999.999, '₹10,00,00,000.00'],
    ['1e15', 1e15, '₹1,00,00,00,00,00,00,000.00'],
    ['NaN', NaN, '₹NaN'],
    ['Infinity', Infinity, '₹∞'],
    ['-Infinity', -Infinity, '-₹∞'],
    ['-0', -0, '-₹0.00'],
];

const CALLS = 10_000;

// Representative amounts: every golden input plus typical invoice values.
const CONSISTENCY_VALUES: readonly number[] = [
    0, 1, -1, 0.5, 1234.567, 99999999.999, 1e15, NaN, Infinity, -Infinity, -0,
    1234.56, 42, 100000.5, -98765.4321, 0.005, 999999.995,
];

function valueLabel(value: number): string {
    return Object.is(value, -0) ? '-0' : String(value);
}

async function main(): Promise<void> {
    console.log(`SUITE ${SUITE}`);

    // Count Intl.NumberFormat constructions from before the real module loads.
    const NativeNumberFormat = Intl.NumberFormat;
    let constructions = 0;
    const countingNumberFormat = new Proxy(NativeNumberFormat, {
        construct(target, args, newTarget) {
            constructions += 1;
            return Reflect.construct(target, args, newTarget);
        },
        apply(target, thisArg, args) {
            constructions += 1;
            return Reflect.apply(target, thisArg, args);
        },
    });
    const intlTarget = Intl as unknown as { NumberFormat: typeof Intl.NumberFormat };

    let formatINR: (amount: number) => string;
    let afterImport = -1;
    let afterCalls = -1;
    let callSample = '';

    intlTarget.NumberFormat = countingNumberFormat;
    try {
        const gst = await import('../lib/gst');
        formatINR = gst.formatINR;

        afterImport = constructions;
        console.log(`afterImport=${afterImport}`);

        for (let i = 0; i < CALLS; i += 1) {
            callSample = formatINR(1234.56);
        }
        afterCalls = constructions;
        console.log(`afterCalls=${afterCalls}`);
        console.log(`callSample=${callSample}`);
    } finally {
        intlTarget.NumberFormat = NativeNumberFormat;
    }

    assert.equal(Intl.NumberFormat, NativeNumberFormat, 'Intl.NumberFormat must be restored after counting');
    assert.equal(afterImport, 1, `expected exactly one formatter constructed at import, got ${afterImport}`);
    assert.equal(afterCalls, 1, `expected zero formatter constructions across ${CALLS} calls, got ${afterCalls}`);

    // Frozen export shape (contract §1).
    assert.equal(typeof formatINR, 'function', 'formatINR must be exported as a function');
    assert.equal(formatINR.length, 1, `formatINR arity must remain 1, got ${formatINR.length}`);
    console.log(`export=${typeof formatINR} arity=${formatINR.length}`);

    // Contract goldens, exact string equality.
    for (const [label, input, expected] of GOLDEN_ROWS) {
        assert.equal(formatINR(input), expected, `golden mismatch for ${label}`);
    }
    console.log(`goldens=${GOLDEN_ROWS.length}/${GOLDEN_ROWS.length} exact`);

    // Repeated calls are stable, including the value hammered 10,000 times.
    assert.equal(formatINR(1234.56), callSample, 'output drifted after the repeated-call loop');
    for (const [, input] of GOLDEN_ROWS) {
        const first = formatINR(input);
        const second = formatINR(input);
        assert.equal(second, first, `repeated call changed output for ${valueLabel(input)}`);
    }
    console.log('repeatCalls=stable');

    // Independent oracle: a locally constructed formatter with the same options.
    const reference = new Intl.NumberFormat('en-IN', INR_OPTIONS);
    for (const value of CONSISTENCY_VALUES) {
        assert.equal(
            formatINR(value),
            reference.format(value),
            `formatINR(${valueLabel(value)}) differs from a fresh en-IN INR formatter`,
        );
    }
    console.log(`intlConsistency=${CONSISTENCY_VALUES.length}/${CONSISTENCY_VALUES.length}`);

    console.log(`PASS ${SUITE}: (1,1) constructions, 11/11 goldens exact, arity 1, Intl-consistent output`);
}

main().catch((error: unknown) => {
    console.error(`FAIL ${SUITE}: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
    process.exitCode = 1;
});
