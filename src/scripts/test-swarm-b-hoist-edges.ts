/**
 * Independent hardening suite for the formatINR hoist (Test Writer B).
 *
 * Scope: edges, contracts, and regressions only; production code is not
 * touched. Marker: the suite name and every printed check carry `swarm-b`.
 *
 * Run (explicit; not chained in package.json):
 *   npx --no-install tsx src/scripts/test-swarm-b-hoist-edges.ts
 *
 * Contract source: <RUN>/brainstorm/contract.md §1 (golden table) and §4.
 * Rows marked DERIVED are not in the contract table; they were measured with
 * the native per-call formatter on Node v26.4.0 / ICU at integration tip
 * e8facfa and are asserted here to prove the hoist did not change rounding,
 * sign, grouping, or locale behavior. Runtime no-arg/string coercion is
 * documented, not changed: it follows the per-call pattern by construction.
 */

import assert from 'node:assert/strict';

type FormatINR = (amount: number) => string;

interface GstModuleShape {
    formatINR?: FormatINR;
    default?: { formatINR?: FormatINR };
}

const OPTIONS: Intl.NumberFormatOptions = {
    style: 'currency',
    currency: 'INR',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
};

/** contract.md §1 golden table — exact strings, byte-identical. */
const CONTRACT_GOLDENS: ReadonlyArray<readonly [number, string]> = [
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

/**
 * DERIVED (not in contract §1): negatives, 2-decimal rounding boundaries,
 * binary-float traps, very small values, and an extra Indian-grouping tier.
 * Expected strings measured on the native per-call formatter, Node v26.4.0.
 */
const DERIVED_GOLDENS: ReadonlyArray<readonly [number, string]> = [
    [-1234.567, '-₹1,234.57'],
    [0.005, '₹0.01'],
    [0.004, '₹0.00'],
    [-0.005, '-₹0.01'],
    [-0.004, '-₹0.00'],
    [1.005, '₹1.01'],
    [2.675, '₹2.68'],
    [0.001, '₹0.00'],
    [1e-9, '₹0.00'],
    [Number.MIN_VALUE, '₹0.00'], // 5e-324, smallest positive double
    [-Number.MIN_VALUE, '-₹0.00'],
    [99.999, '₹100.00'], // carry over the 2-decimal boundary
    [1.004999999999, '₹1.00'], // just below half-up
    [0.004999999999, '₹0.00'],
    [1e12, '₹10,00,00,00,00,000.00'], // second grouping tier
];

const CALLS = 10_000;

const ORIGINAL_NUMBER_FORMAT = Intl.NumberFormat;
let constructions = 0;

function installCountingNumberFormat(): void {
    // Count only `new Intl.NumberFormat(...)` (constructor count is the
    // efficiency contract). The apply trap keeps the global callable without
    // `new`, mirroring the native constructor, but does not count.
    const countingNumberFormat = new Proxy(ORIGINAL_NUMBER_FORMAT, {
        construct(target, args, newTarget) {
            constructions += 1;
            return Reflect.construct(target, args, newTarget);
        },
        apply(target, thisArg, args) {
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

function formatError(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

let passed = 0;
let failed = 0;

function record(name: string, fn: () => void): void {
    try {
        fn();
        passed += 1;
        console.log(`  PASS  [swarm-b] ${name}`);
    } catch (error) {
        failed += 1;
        console.error(`  FAIL  [swarm-b] ${name}`);
        console.error(`        ${formatError(error)}`);
    }
}

async function recordAsync(name: string, fn: () => Promise<void>): Promise<void> {
    try {
        await fn();
        passed += 1;
        console.log(`  PASS  [swarm-b] ${name}`);
    } catch (error) {
        failed += 1;
        console.error(`  FAIL  [swarm-b] ${name}`);
        console.error(`        ${formatError(error)}`);
    }
}

/** Deterministic PRNG (mulberry32) — no dependency, same sequence every run. */
function mulberry32(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/** 200 deterministic values across signs, magnitudes, decimals, and boundaries. */
function buildRandomValues(): number[] {
    const next = mulberry32(0x5ea5b01); // fixed seed for run-to-run stability
    const generators: ReadonlyArray<() => number> = [
        () => (next() - 0.5) * 2e6,
        () => (next() - 0.5) * 2e9,
        () => Math.round(next() * 1e6) / 100, // exactly two decimals
        () => Math.floor(next() * 1e5) + 0.005, // rounding boundary (up)
        () => Math.floor(next() * 1e5) + 0.004, // rounding boundary (down)
        () => -next() * 1e9,
        () => (next() - 0.5) * 2e15,
        () => (next() - 0.5) * 2e-9,
        () => -Math.floor(next() * 1e4) - 0.005,
        () => Math.floor(next() * 1e8) / 1000, // three decimals
    ];
    const values: number[] = [];
    for (let index = 0; index < 200; index += 1) {
        const generator = generators[index % generators.length] as () => number;
        values.push(generator());
    }
    return values;
}

const PER_CALL_CHARS = new Set(['₹', '∞', 'N', 'a', ',', '.', '-']);

function isContractCharacter(character: string): boolean {
    return /[0-9]/.test(character) || PER_CALL_CHARS.has(character);
}

async function main(): Promise<void> {
    console.log('Suite: test-swarm-b-hoist-edges (swarm-b)');
    console.log('Independent edges/contracts/regressions for the formatINR hoist');

    let formatINR: FormatINR | undefined;

    await recordAsync('module hoists exactly one formatter and constructs none per call', async () => {
        installCountingNumberFormat();
        try {
            const module = (await import('../lib/gst')) as unknown as GstModuleShape;
            formatINR = module.formatINR ?? module.default?.formatINR;
            const afterImport = constructions;
            console.log(`  counter afterImport=${afterImport}`);
            assert.equal(typeof formatINR, 'function', 'gst module must export formatINR');

            let sample = '';
            for (let index = 0; index < CALLS; index += 1) {
                sample = formatINR!(1234.56);
            }
            const afterCalls = constructions;
            console.log(`  counter afterCalls=${afterCalls} callSample=${sample}`);
            assert.equal(afterImport, 1, `expected exactly 1 construction at import, got ${afterImport}`);
            assert.equal(afterCalls, 1, `expected no construction in ${CALLS} calls, got ${afterCalls}`);
            assert.equal(sample, '₹1,234.56', 'sample call must format like before');
        } finally {
            restoreNumberFormat();
            const restored = Intl.NumberFormat === ORIGINAL_NUMBER_FORMAT;
            console.log(`  counter restored=${restored}`);
            assert.equal(restored, true, 'Intl.NumberFormat must be restored in finally');
        }
    });

    if (typeof formatINR !== 'function') {
        console.error('FAIL test-swarm-b-hoist-edges (swarm-b): formatINR unavailable; remaining checks skipped');
        console.log(`Suite test-swarm-b-hoist-edges (swarm-b): total=${passed + failed} passed=${passed} failed=${failed}`);
        process.exitCode = 1;
        return;
    }

    const hoisted = formatINR;

    record('formatINR keeps its frozen signature (arity 1, number -> string)', () => {
        assert.equal(typeof hoisted, 'function');
        assert.equal(hoisted.length, 1, `formatINR.length must be 1, got ${hoisted.length}`);
        assert.equal(typeof hoisted(0), 'string');
    });

    record('edge matrix matches the contract and derived expectations exactly', () => {
        for (const [input, expected] of [...CONTRACT_GOLDENS, ...DERIVED_GOLDENS]) {
            const actual = hoisted(input);
            assert.equal(actual, expected, `mismatch for ${goldenLabel(input)}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
        }
        assert.equal(hoisted(-0), '-₹0.00', 'negative zero must keep its sign');
        assert.equal(hoisted(0), '₹0.00', 'positive zero must not show a sign');
    });

    record('runtime no-arg/string behavior matches the per-call pattern', () => {
        const call = (...args: unknown[]): string => (hoisted as (...values: unknown[]) => string)(...args);
        const perCall = (...args: unknown[]): string =>
            new Intl.NumberFormat('en-IN', OPTIONS).format(...(args as [number]));

        const cases: ReadonlyArray<readonly [string, unknown[]]> = [
            ['no argument', []],
            ['undefined', [undefined]],
            ['numeric string', ['1234.567']],
            ['non-numeric string', ['abc']],
            ['empty string', ['']],
            ['null', [null]],
            ['boolean true', [true]],
            ['padded numeric string', ['  12.5  ']],
        ];
        for (const [label, args] of cases) {
            const viaHoisted = call(...args);
            const viaPerCall = perCall(...args);
            assert.equal(viaHoisted, viaPerCall, `coercion mismatch for ${label}: hoisted=${JSON.stringify(viaHoisted)}, perCall=${JSON.stringify(viaPerCall)}`);
            assert.ok(Buffer.from(viaHoisted, 'utf8').equals(Buffer.from(viaPerCall, 'utf8')), `byte mismatch for ${label}`);
            console.log(`  contract ${label} => ${JSON.stringify(viaHoisted)}`);
        }
        // Documented runtime semantics (same behavior as the base per-call pattern):
        assert.equal(call(), '₹NaN', 'no-arg formats as NaN');
        assert.equal(call('1234.567'), '₹1,234.57', 'numeric strings coerce like numbers');
        assert.equal(call('abc'), '₹NaN', 'non-numeric strings coerce to NaN');
    });

    record('hoisted equals the per-call pattern on 200 deterministic values, byte for byte', () => {
        const values = buildRandomValues();
        assert.equal(values.length, 200);
        let checked = 0;
        for (const value of values) {
            const viaHoisted = hoisted(value);
            const viaPerCall = new Intl.NumberFormat('en-IN', OPTIONS).format(value);
            assert.equal(viaHoisted, viaPerCall, `value ${goldenLabel(value)}: hoisted=${JSON.stringify(viaHoisted)}, perCall=${JSON.stringify(viaPerCall)}`);
            assert.ok(
                Buffer.from(viaHoisted, 'utf8').equals(Buffer.from(viaPerCall, 'utf8')),
                `byte mismatch for ${goldenLabel(value)}`,
            );
            assert.ok(viaHoisted.includes('₹'), `value ${goldenLabel(value)} lost the currency symbol`);
            checked += 1;
        }
        console.log(`  regression values=${checked} byteEqual=true`);
    });

    record('locale output is stable across repeated passes and uses only contract characters', () => {
        const rows = [...CONTRACT_GOLDENS, ...DERIVED_GOLDENS];
        for (let pass = 0; pass < 3; pass += 1) {
            for (const [input, expected] of rows) {
                const actual = hoisted(input);
                assert.equal(actual, expected, `pass ${pass} mismatch for ${goldenLabel(input)}`);
                for (const character of actual) {
                    assert.ok(
                        isContractCharacter(character),
                        `unexpected character ${JSON.stringify(character)} U+${(character.codePointAt(0) ?? 0).toString(16)} in ${JSON.stringify(actual)} for ${goldenLabel(input)}`,
                    );
                }
            }
        }
        assert.equal(hoisted(-1).includes('\u2212'), false, 'must use ASCII hyphen-minus, not U+2212');
        assert.equal(hoisted(-1).includes('\u00a0'), false, 'must not use a non-breaking space as separator');
    });

    console.log(`Suite test-swarm-b-hoist-edges (swarm-b): total=${passed + failed} passed=${passed} failed=${failed}`);
    if (failed > 0) {
        console.error('FAIL test-swarm-b-hoist-edges (swarm-b)');
        process.exitCode = 1;
    } else {
        console.log('PASS test-swarm-b-hoist-edges (swarm-b)');
    }
}

main().catch((error: unknown) => {
    console.error(`TEST FAILURE: ${formatError(error)}`);
    process.exitCode = 1;
});
