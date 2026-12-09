/**
 * AC-01 hardening proof for the formatINR hoist: counts Intl.NumberFormat
 * constructions, checks the 11 golden rows, and benchmarks per-call
 * construction against the hoisted formatter.
 *
 * Run (explicit; not chained in package.json):
 *   npx --no-install tsx src/scripts/test-format-inr-hoist.ts
 * At base this is expected to fail with BASE_EXPECTED_FAILURE (0 import
 * constructions, 10,000 per-call). After the hoist it must pass with (1, 1).
 * `--base` requests the expected base failure explicitly.
 *
 * The patched global is always restored in a finally block, and the exit
 * chain verifies the restore (R2-F3).
 */

import assert from 'node:assert/strict';

const OPTIONS: Intl.NumberFormatOptions = {
    style: 'currency',
    currency: 'INR',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
};

const GOLDENS: ReadonlyArray<readonly [number, string]> = [
    [0, '₹0.00'],
    [1, '₹1.00'],
    [-1, '-₹1.00'],
    [0.5, '₹0.50'],
    [1234.567, '₹1,234.57'],
    [99999999.999, '₹10,00,00,000.00'],
    [1e15, '₹1,00,00,00,00,00,00,000.00'],
    [NaN, '₹NaN'],
    [Infinity, '₹∞'],
    [-Infinity, '-₹∞'],
    [-0, '-₹0.00'],
];

const CALLS = 10_000;
const WARM_UP = 1_000;
const BENCH_RUNS = 3;

const ORIGINAL_NUMBER_FORMAT = Intl.NumberFormat;
let constructions = 0;

function installCountingNumberFormat(): void {
    // Proxy (not a subclass) keeps the constructor callable without `new`
    // while counting both construction forms (R2-F3).
    const countingNumberFormat = new Proxy(ORIGINAL_NUMBER_FORMAT, {
        construct(target, args, newTarget) {
            constructions += 1;
            return Reflect.construct(target, args, newTarget);
        },
        apply(target, thisArg, args) {
            constructions += 1;
            return Reflect.apply(target, thisArg, args);
        },
    });
    (Intl as unknown as { NumberFormat: typeof Intl.NumberFormat }).NumberFormat = countingNumberFormat;
}

function restoreNumberFormat(): void {
    (Intl as unknown as { NumberFormat: typeof Intl.NumberFormat }).NumberFormat = ORIGINAL_NUMBER_FORMAT;
}

function goldenLabel(value: number): string {
    return Object.is(value, -0) ? '-0' : String(value);
}

function median(values: number[]): number {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
}

function measure(fn: () => string): number {
    const startedAt = performance.now();
    let sink = 0;
    for (let i = 0; i < CALLS; i += 1) {
        sink += fn().length;
    }
    const elapsedMs = performance.now() - startedAt;
    assert.ok(sink > 0, 'benchmark loop produced no output');
    return elapsedMs;
}

async function main(): Promise<void> {
    installCountingNumberFormat();
    try {
        const baseMode = process.argv.includes('--base');

        const { formatINR } = await import('../lib/gst');
        const afterImport = constructions;
        console.log(`afterImport=${afterImport}`);

        let lastCall = '';
        for (let i = 0; i < CALLS; i += 1) {
            lastCall = formatINR(1234.56);
        }
        const afterCalls = constructions;
        console.log(`afterCalls=${afterCalls}`);
        console.log(`callSample=${lastCall}`);

        for (const [input, expected] of GOLDENS) {
            assert.equal(formatINR(input), expected, `golden mismatch for ${goldenLabel(input)}`);
        }
        console.log(`goldens=${GOLDENS.length}/${GOLDENS.length} exact`);

        const baseSignature = afterImport === 0 && afterCalls === CALLS;
        if (baseMode || baseSignature) {
            if (!baseSignature) {
                console.error(
                    `BASE_EXPECTED_FAILURE: --base requested but counters are afterImport=${afterImport}, ` +
                    `afterCalls=${afterCalls}; expected afterImport=0, afterCalls=${CALLS}`,
                );
                process.exitCode = 1;
                return;
            }
            assert.equal(afterImport, 0);
            assert.equal(afterCalls, CALLS);
            console.error('BASE_EXPECTED_FAILURE: pre-hoist code detected (afterImport=0, afterCalls=10000).');
            console.error('BASE_EXPECTED_FAILURE: apply the module-level formatter, then re-run without --base.');
            process.exitCode = 1;
            return;
        }

        assert.equal(afterImport, 1, `afterImport: expected exactly one formatter at import, got ${afterImport}`);
        assert.equal(afterCalls, 1, `afterCalls: expected zero per-call constructions after import, got ${afterCalls}`);

        const perCallOnce = (): string => new Intl.NumberFormat('en-IN', OPTIONS).format(1234.56);
        const hoistedOnce = (): string => formatINR(1234.56);

        for (let i = 0; i < WARM_UP; i += 1) {
            perCallOnce();
            hoistedOnce();
        }

        const perCallRuns: number[] = [];
        const hoistedRuns: number[] = [];
        for (let run = 0; run < BENCH_RUNS; run += 1) {
            perCallRuns.push(measure(perCallOnce));
            hoistedRuns.push(measure(hoistedOnce));
        }

        const perCallMedian = median(perCallRuns);
        const hoistedMedian = median(hoistedRuns);
        const perCallUs = (perCallMedian * 1000) / CALLS;
        const hoistedUs = (hoistedMedian * 1000) / CALLS;
        const ratio = hoistedMedian / perCallMedian;

        console.log(`bench perCallRunsMs=${perCallRuns.map((v) => v.toFixed(2)).join(',')}`);
        console.log(`bench hoistedRunsMs=${hoistedRuns.map((v) => v.toFixed(2)).join(',')}`);
        console.log(`bench perCallMedian=${perCallMedian.toFixed(2)}ms (${perCallUs.toFixed(3)}us/call)`);
        console.log(`bench hoistedMedian=${hoistedMedian.toFixed(2)}ms (${hoistedUs.toFixed(3)}us/call)`);
        console.log(`bench ratio=${ratio.toFixed(4)} (threshold 0.25)`);

        assert.ok(
            hoistedMedian <= perCallMedian * 0.25,
            `hoisted median must be <= 25% of per-call median (got ratio ${ratio.toFixed(4)})`,
        );

        const calledWithoutNew = Intl.NumberFormat('en-IN', OPTIONS);
        assert.equal(calledWithoutNew.format(1234.56), '₹1,234.56', 'Intl.NumberFormat must stay callable without new');
        console.log('CALLABLE_WITHOUT_NEW=true');

        console.log('PASS formatINR hoist: counters (1, 1), goldens exact, hoisted <= 25% of per-call median');
    } finally {
        restoreNumberFormat();
    }
}

main()
    .catch((error: unknown) => {
        console.error(`TEST FAILURE: ${error instanceof Error ? error.message : String(error)}`);
        process.exitCode = 1;
    })
    .finally(() => {
        const restored = Intl.NumberFormat === ORIGINAL_NUMBER_FORMAT;
        console.log(`RESTORED=${restored}`);
        if (!restored) {
            console.error('TEST FAILURE: Intl.NumberFormat was not restored to the original constructor');
            process.exitCode = 1;
        }
    });
