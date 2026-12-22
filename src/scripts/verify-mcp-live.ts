/**
 * Live verifier for the Luminila MCP server (contract §12).
 *
 * Run: node --import tsx src/scripts/verify-mcp-live.ts [--require-live]
 *
 * Requires a running PocketBase at PB_URL (default http://127.0.0.1:8095) and
 * env PB_SUPERUSER_EMAIL, PB_SUPERUSER_PASSWORD, ACCOUNT_EMAIL. Without
 * --require-live (or LUMINILA_MCP_REQUIRE_LIVE=1) missing preconditions print
 * `SKIP verify-mcp-live: ...` and exit 0; with it they print
 * `LIVE_CHECK_BLOCKED: ...` and exit 3. Schema preflight failure exits 3.
 *
 * Evidence files (no secrets; masked only):
 *   <RUN>/live/evidence/mcp-protocol.transcript.jsonl
 *   <RUN>/live/evidence/mcp-error.stderr.txt
 *   <RUN>/live/evidence/mcp-live-result.json
 */

import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { redactSecrets } from '../lib/ai/guardrails';
import { pbBound } from '../lib/analytics-v2/range';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const RUN_ROOT = path.resolve(REPO_ROOT, '..', '..');
const EVIDENCE_DIR = path.join(RUN_ROOT, 'live', 'evidence');
const LAUNCHER = path.join(REPO_ROOT, 'mcp', 'launcher.mjs');
const BRIDGE = path.join(REPO_ROOT, 'mcp', 'bridge.mjs');

const DECOY_ACCOUNT = 'other-account@swarm.invalid';
const BACKEND_UNAVAILABLE_TEXT =
    'The data store is unavailable. Check the MCP server configuration and try again.';
const PROTOCOL_2026 = '2026-07-28';

const READ_TOOL_NAMES = [
    'get_store_overview',
    'search_products',
    'get_low_stock',
    'search_customers',
    'list_orders',
    'get_order',
    'list_invoices',
    'get_sales_report',
    'get_expenses_summary',
    'get_record_details',
];

const WRITE_TOOL_NAMES = ['create_customer', 'add_order_note'];

const REQUIRED_WRITE_PHONE = '+919999900002';
const WRITE_CUSTOMER_NAME = 'SWARM-MCP-Write';

// ---------------------------------------------------------------------------
// Gating
// ---------------------------------------------------------------------------

const argv = process.argv.slice(2);
const requireLiveEnv = /^(1|true)$/i.test((process.env.LUMINILA_MCP_REQUIRE_LIVE || '').trim());
const requireLive = argv.includes('--require-live') || requireLiveEnv;
const baseUrl = (process.env.PB_URL || 'http://127.0.0.1:8095').replace(/\/+$/, '');
const superEmail = (process.env.PB_SUPERUSER_EMAIL || '').trim();
const superPassword = process.env.PB_SUPERUSER_PASSWORD || '';
const accountEmail = (process.env.ACCOUNT_EMAIL || '').trim().toLowerCase();

function missingEnvReason(): string | null {
    const missing: string[] = [];
    if (!superEmail) missing.push('PB_SUPERUSER_EMAIL');
    if (!superPassword) missing.push('PB_SUPERUSER_PASSWORD');
    if (!accountEmail) missing.push('ACCOUNT_EMAIL');
    if (missing.length > 0) return `missing env ${missing.join(', ')}`;
    return null;
}

async function healthProbe(): Promise<string | null> {
    try {
        const res = await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(5000) });
        if (res.status !== 200) {
            return `PocketBase health check returned HTTP ${res.status} at ${baseUrl}/api/health`;
        }
        return null;
    } catch {
        return `PocketBase is not reachable at ${baseUrl}/api/health`;
    }
}

// ---------------------------------------------------------------------------
// Check accounting
// ---------------------------------------------------------------------------

const state = {
    passed: 0,
    failed: 0,
    checks: 0,
    cleanupResidue: 0,
};

function check(name: string, condition: boolean, detail?: string): boolean {
    state.checks += 1;
    if (condition) {
        state.passed += 1;
        return true;
    }
    state.failed += 1;
    console.log(`FAIL ${name}${detail ? `: ${detail}` : ''}`);
    return false;
}

function checkEqual(name: string, actual: unknown, expected: unknown): boolean {
    const ok = JSON.stringify(actual) === JSON.stringify(expected);
    return check(name, ok, ok ? undefined : `got ${JSON.stringify(actual)} expected ${JSON.stringify(expected)}`);
}

function checkIncludes(name: string, haystack: string, needle: string): boolean {
    return check(name, haystack.includes(needle), `missing ${JSON.stringify(needle)}`);
}

function round2(value: number): number {
    return Math.round(value * 100) / 100;
}

function localDayKey(isoLike: string): string {
    const date = new Date(isoLike);
    if (Number.isNaN(date.getTime())) return isoLike.slice(0, 10);
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
}

// ---------------------------------------------------------------------------
// PocketBase superuser REST helpers
// ---------------------------------------------------------------------------

class PbHttpError extends Error {
    readonly status: number;

    constructor(status: number, message: string) {
        super(message);
        this.name = 'PbHttpError';
        this.status = status;
    }
}

let authToken = '';

function escapeFilterValue(value: string): string {
    return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

async function pbApi(
    method: string,
    apiPath: string,
    body?: unknown
): Promise<Record<string, unknown> | null> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (authToken) headers.Authorization = authToken;
    const res = await fetch(`${baseUrl}${apiPath}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(15000),
    });
    const text = await res.text();
    let json: unknown = null;
    try {
        json = text ? JSON.parse(text) : null;
    } catch {
        json = null;
    }
    if (!res.ok) {
        throw new PbHttpError(res.status, `${method} ${apiPath} -> HTTP ${res.status}`);
    }
    return json && typeof json === 'object' && !Array.isArray(json)
        ? (json as Record<string, unknown>)
        : null;
}

async function listRecordsFilter(
    collection: string,
    filter: string,
    expandField?: string
): Promise<Array<Record<string, unknown>>> {
    const params = new URLSearchParams();
    params.set('perPage', '500');
    if (filter) params.set('filter', filter);
    if (expandField) params.set('expand', expandField);
    const response = await pbApi(
        'GET',
        `/api/collections/${encodeURIComponent(collection)}/records?${params.toString()}`
    );
    const items = response?.items;
    return Array.isArray(items) ? (items as Array<Record<string, unknown>>) : [];
}

async function countRecords(collection: string, filter: string): Promise<number> {
    const params = new URLSearchParams();
    params.set('perPage', '1');
    params.set('page', '1');
    params.set('filter', filter);
    const response = await pbApi(
        'GET',
        `/api/collections/${encodeURIComponent(collection)}/records?${params.toString()}`
    );
    return Number(response?.totalItems ?? 0);
}

async function createSeed(
    collection: string,
    payload: Record<string, unknown>
): Promise<Record<string, unknown>> {
    const created = await pbApi('POST', `/api/collections/${encodeURIComponent(collection)}/records`, payload);
    if (!created || typeof created.id !== 'string') {
        throw new Error(`seed create failed for ${collection}`);
    }
    trackId(collection, created.id);
    return created;
}

async function getOneOrNull(
    collection: string,
    id: string
): Promise<Record<string, unknown> | null> {
    try {
        return await pbApi(
            'GET',
            `/api/collections/${encodeURIComponent(collection)}/records/${encodeURIComponent(id)}`
        );
    } catch (error) {
        if (error instanceof PbHttpError && error.status === 404) return null;
        throw error;
    }
}

// ---------------------------------------------------------------------------
// Tracked ids + cleanup + residue
// ---------------------------------------------------------------------------

const tracked: Record<string, string[]> = {};

function trackId(collection: string, id: string): void {
    if (!id) return;
    if (!tracked[collection]) tracked[collection] = [];
    tracked[collection].push(id);
}

function trackedIds(collection: string): string[] {
    return tracked[collection] ?? [];
}

function chunkList<T>(items: T[], size: number): T[][] {
    const chunks: T[][] = [];
    for (let index = 0; index < items.length; index += size) {
        chunks.push(items.slice(index, index + size));
    }
    return chunks;
}

async function markerIds(collection: string, field: string): Promise<string[]> {
    const rows = await listRecordsFilter(collection, `${field} ~ "SWARM-MCP-"`);
    return rows.map((row) => String(row.id)).filter((id) => id.length > 0);
}

async function deleteIds(
    collection: string,
    ids: string[],
    stage: 'startup' | 'finally'
): Promise<number> {
    let failures = 0;
    const unique = Array.from(new Set(ids.filter((id) => id.length > 0)));
    for (const id of unique) {
        try {
            await pbApi(
                'DELETE',
                `/api/collections/${encodeURIComponent(collection)}/records/${encodeURIComponent(id)}`
            );
        } catch (error) {
            if (error instanceof PbHttpError && error.status === 404) continue;
            failures += 1;
            console.log(`CLEANUP_DELETE_FAILED ${stage} ${collection} status=${error instanceof PbHttpError ? error.status : 'unknown'}`);
        }
    }
    return failures;
}

/**
 * Delete tracked ids and marker rows in the frozen dependency order:
 * activity_logs -> sales_order_items -> sales_orders -> sales -> invoices ->
 * expenses -> customers -> product_variants -> products -> expense_categories.
 */
async function cleanupSwarmRows(stage: 'startup' | 'finally'): Promise<number> {
    let failures = 0;
    const trackedFor = (collection: string): string[] =>
        stage === 'finally' ? trackedIds(collection) : [];

    const step = async (collection: string, field: string): Promise<void> => {
        const ids = new Set<string>(trackedFor(collection));
        try {
            for (const id of await markerIds(collection, field)) ids.add(id);
        } catch {
            failures += 1;
            console.log(`CLEANUP_QUERY_FAILED ${stage} ${collection}`);
        }
        failures += await deleteIds(collection, Array.from(ids), stage);
    };

    // 1. activity_logs
    await step('activity_logs', 'description');

    // 2. sales_order_items (marker + linked orders/products/variants)
    const itemIds = new Set<string>(trackedFor('sales_order_items'));
    try {
        for (const id of await markerIds('sales_order_items', 'description')) itemIds.add(id);
        const linked: Array<{ field: string; ids: string[] }> = [
            { field: 'order', ids: await markerIds('sales_orders', 'order_number') },
            { field: 'product', ids: await markerIds('products', 'sku') },
            { field: 'variant', ids: await markerIds('product_variants', 'variant_name') },
        ];
        for (const relation of linked) {
            for (const group of chunkList(relation.ids, 25)) {
                if (group.length === 0) continue;
                const filter = group
                    .map((id) => `${relation.field} = "${escapeFilterValue(id)}"`)
                    .join(' || ');
                const rows = await listRecordsFilter('sales_order_items', filter);
                for (const row of rows) itemIds.add(String(row.id));
            }
        }
    } catch {
        failures += 1;
        console.log(`CLEANUP_QUERY_FAILED ${stage} sales_order_items`);
    }
    failures += await deleteIds('sales_order_items', Array.from(itemIds), stage);

    // 3-10.
    await step('sales_orders', 'order_number');
    await step('sales', 'notes');
    await step('invoices', 'invoice_number');
    await step('expenses', 'description');
    await step('customers', 'name');
    await step('product_variants', 'variant_name');
    await step('products', 'sku');
    await step('expense_categories', 'name');

    return failures;
}

const MARKER_CHECKS: Array<{ collection: string; field: string }> = [
    { collection: 'products', field: 'sku' },
    { collection: 'product_variants', field: 'variant_name' },
    { collection: 'customers', field: 'name' },
    { collection: 'sales', field: 'notes' },
    { collection: 'sales_orders', field: 'order_number' },
    { collection: 'sales_order_items', field: 'description' },
    { collection: 'invoices', field: 'invoice_number' },
    { collection: 'expenses', field: 'description' },
    { collection: 'expense_categories', field: 'name' },
    { collection: 'activity_logs', field: 'description' },
];

async function residueCheck(): Promise<number> {
    let residue = 0;
    for (const [collection, ids] of Object.entries(tracked)) {
        for (const id of Array.from(new Set(ids))) {
            try {
                const found = await getOneOrNull(collection, id);
                if (found !== null) {
                    residue += 1;
                    console.log(`RESIDUE_ID ${collection}`);
                }
            } catch {
                residue += 1;
                console.log(`RESIDUE_ID_QUERY_FAILED ${collection}`);
            }
        }
    }
    for (const marker of MARKER_CHECKS) {
        try {
            const rows = await listRecordsFilter(marker.collection, `${marker.field} ~ "SWARM-MCP-"`);
            if (rows.length > 0) {
                residue += rows.length;
                console.log(`RESIDUE_MARKER ${marker.collection}`);
            }
        } catch {
            residue += 1;
            console.log(`RESIDUE_MARKER_QUERY_FAILED ${marker.collection}`);
        }
    }
    return residue;
}

// ---------------------------------------------------------------------------
// Schema preflight (before any write / cleanup / seed)
// ---------------------------------------------------------------------------

type FieldTypeExpectation = 'text' | 'number' | 'bool' | 'select' | 'relation' | 'json' | 'date' | 'created';

interface FieldSpec {
    name: string;
    type: FieldTypeExpectation;
    includes?: string;
    target?: string;
}

const SCHEMA_SPEC: Array<{ collection: string; fields: FieldSpec[] }> = [
    {
        collection: 'products',
        fields: [
            { name: 'name', type: 'text' },
            { name: 'sku', type: 'text' },
            { name: 'base_price', type: 'number' },
            { name: 'is_active', type: 'bool' },
            { name: 'track_stock', type: 'bool' },
            { name: 'account_email', type: 'text' },
        ],
    },
    {
        collection: 'product_variants',
        fields: [
            { name: 'product', type: 'relation', target: 'products' },
            { name: 'variant_name', type: 'text' },
            { name: 'stock_level', type: 'number' },
            { name: 'low_stock_threshold', type: 'number' },
            { name: 'price_adjustment', type: 'number' },
            { name: 'account_email', type: 'text' },
        ],
    },
    {
        collection: 'customers',
        fields: [
            { name: 'name', type: 'text' },
            { name: 'phone', type: 'text' },
            { name: 'customer_type', type: 'select', includes: 'retail' },
            { name: 'is_active', type: 'bool' },
            { name: 'account_email', type: 'text' },
        ],
    },
    {
        collection: 'sales',
        fields: [
            { name: 'channel', type: 'select', includes: 'pos' },
            { name: 'subtotal', type: 'number' },
            { name: 'total', type: 'number' },
            { name: 'status', type: 'select', includes: 'completed' },
            { name: 'created', type: 'created' },
            { name: 'notes', type: 'text' },
            { name: 'account_email', type: 'text' },
        ],
    },
    {
        collection: 'sales_orders',
        fields: [
            { name: 'order_number', type: 'text' },
            { name: 'order_type', type: 'select', includes: 'sales_order' },
            { name: 'customer_name', type: 'text' },
            { name: 'customer_phone', type: 'text' },
            { name: 'order_date', type: 'date' },
            { name: 'status', type: 'select', includes: 'draft' },
            { name: 'subtotal', type: 'number' },
            { name: 'total', type: 'number' },
            { name: 'payment_status', type: 'text' },
            { name: 'internal_notes', type: 'text' },
            { name: 'account_email', type: 'text' },
        ],
    },
    {
        collection: 'sales_order_items',
        fields: [
            { name: 'order', type: 'relation', target: 'sales_orders' },
            { name: 'product', type: 'relation', target: 'products' },
            { name: 'variant', type: 'relation', target: 'product_variants' },
            { name: 'description', type: 'text' },
            { name: 'quantity', type: 'number' },
            { name: 'unit_price', type: 'number' },
            { name: 'tax_rate', type: 'number' },
            { name: 'total', type: 'number' },
            { name: 'account_email', type: 'text' },
        ],
    },
    {
        collection: 'invoices',
        fields: [
            { name: 'invoice_number', type: 'text' },
            { name: 'invoice_date', type: 'date' },
            { name: 'status', type: 'text' },
            { name: 'grand_total', type: 'number' },
            { name: 'total', type: 'number' },
            { name: 'paid_amount', type: 'number' },
            { name: 'account_email', type: 'text' },
        ],
    },
    {
        collection: 'expenses',
        fields: [
            { name: 'amount', type: 'number' },
            { name: 'expense_date', type: 'date' },
            { name: 'category', type: 'relation', target: 'expense_categories' },
            { name: 'description', type: 'text' },
            { name: 'account_email', type: 'text' },
        ],
    },
    {
        collection: 'expense_categories',
        fields: [
            { name: 'name', type: 'text' },
            { name: 'is_active', type: 'bool' },
            { name: 'account_email', type: 'text' },
        ],
    },
    {
        // The migrated activity_logs collection has no `new_values` field; the
        // write tool stores it inside `metadata`. Never require `new_values`.
        collection: 'activity_logs',
        fields: [
            { name: 'action', type: 'text' },
            { name: 'entity_type', type: 'text' },
            { name: 'entity_id', type: 'text' },
            { name: 'description', type: 'text' },
            { name: 'metadata', type: 'json' },
            { name: 'user_id', type: 'text' },
            { name: 'user_name', type: 'text' },
            { name: 'account_email', type: 'text' },
        ],
    },
];

function fieldMatches(
    field: Record<string, unknown>,
    spec: FieldSpec,
    idToCollection: Map<string, string>
): boolean {
    const actualType = String(field.type ?? '');
    switch (spec.type) {
        case 'text':
            return actualType === 'text' || actualType === 'editor';
        case 'number':
            return actualType === 'number';
        case 'bool':
            return actualType === 'bool';
        case 'json':
            return actualType === 'json';
        case 'date':
            return actualType === 'date';
        case 'created':
            return actualType === 'autodate' || actualType === 'date';
        case 'select': {
            if (actualType !== 'select') return false;
            const values = Array.isArray(field.values) ? (field.values as unknown[]) : [];
            return spec.includes === undefined || values.includes(spec.includes);
        }
        case 'relation': {
            if (actualType !== 'relation') return false;
            const collectionId = typeof field.collectionId === 'string' ? field.collectionId : '';
            const collectionName =
                typeof field.collectionName === 'string' ? field.collectionName : idToCollection.get(collectionId) ?? '';
            return spec.target === undefined || collectionName === spec.target || collectionId === spec.target;
        }
        default:
            return false;
    }
}

async function runSchemaPreflight(): Promise<string[] | null> {
    try {
        const auth = await pbApi('POST', '/api/collections/_superusers/auth-with-password', {
            identity: superEmail,
            password: superPassword,
        });
        const token = auth && typeof auth.token === 'string' ? auth.token : '';
        if (!token) return null;
        authToken = token;
    } catch {
        return null;
    }

    let items: Array<Record<string, unknown>>;
    try {
        const list = await pbApi('GET', '/api/collections?perPage=500');
        items = Array.isArray(list?.items) ? (list?.items as Array<Record<string, unknown>>) : [];
    } catch {
        return ['could not load collection schemas'];
    }

    const byName = new Map<string, Record<string, unknown>>();
    const idToCollection = new Map<string, string>();
    for (const collection of items) {
        const name = String(collection.name ?? '');
        if (name) byName.set(name, collection);
        if (typeof collection.id === 'string' && name) idToCollection.set(collection.id, name);
    }

    const problems: string[] = [];
    for (const collectionSpec of SCHEMA_SPEC) {
        const collection = byName.get(collectionSpec.collection);
        if (!collection) {
            problems.push(`${collectionSpec.collection}: collection missing`);
            continue;
        }
        const fields = Array.isArray(collection.fields) ? (collection.fields as Array<Record<string, unknown>>) : [];
        for (const fieldSpec of collectionSpec.fields) {
            const field = fields.find((candidate) => candidate.name === fieldSpec.name);
            if (!field) {
                problems.push(`${collectionSpec.collection}.${fieldSpec.name}: field missing`);
                continue;
            }
            if (!fieldMatches(field, fieldSpec, idToCollection)) {
                const expected = fieldSpec.includes
                    ? `${fieldSpec.type} incl ${fieldSpec.includes}`
                    : fieldSpec.target
                      ? `relation -> ${fieldSpec.target}`
                      : fieldSpec.type;
                problems.push(
                    `${collectionSpec.collection}.${fieldSpec.name}: expected ${expected}, found ${String(field.type ?? 'unknown')}`
                );
            }
        }
    }
    return problems;
}

// ---------------------------------------------------------------------------
// Raw stdio MCP session
// ---------------------------------------------------------------------------

function makeChildEnv(overrides: {
    profile?: string;
    writes?: string;
    actor?: string;
    passwordOverride?: string;
} = {}): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.PB_ADMIN_EMAIL;
    delete env.PB_ADMIN_PASSWORD;
    env.PB_URL = baseUrl;
    env.ACCOUNT_EMAIL = accountEmail;
    env.NEXT_PUBLIC_ACCOUNT_EMAIL = accountEmail;
    env.POCKETBASE_SUPERUSER_EMAIL = superEmail;
    env.POCKETBASE_SUPERUSER_PASSWORD = overrides.passwordOverride ?? superPassword;
    env.LUMINILA_MCP_PROFILE = overrides.profile ?? (process.env.LUMINILA_MCP_PROFILE || 'analyst');
    env.LUMINILA_MCP_ENABLE_WRITES = overrides.writes ?? (process.env.LUMINILA_MCP_ENABLE_WRITES || '0');
    env.LUMINILA_MCP_ACTOR = overrides.actor ?? 'mcp-verifier';
    // The launcher runs `node --import tsx`; keep NODE_OPTIONS inherited as-is.
    return env;
}

interface RawSessionOptions {
    env: NodeJS.ProcessEnv;
    transcript?: Array<Record<string, unknown>>;
    timeoutMs?: number;
}

interface RawSession {
    request(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>>;
    notify(method: string): void;
    sendInvalidAndWait(rawLine: string): Promise<Record<string, unknown>>;
    close(): Promise<number | null>;
    kill(): void;
    readonly stderrText: string;
    readonly stdoutText: string;
    readonly strayResponses: Array<Record<string, unknown>>;
}

function spawnRawSession(options: RawSessionOptions): RawSession {
    const timeoutMs = options.timeoutMs ?? 20000;
    const child = spawn(process.execPath, [LAUNCHER], {
        cwd: REPO_ROOT,
        env: options.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
    });

    let nextId = 1;
    let stdoutBuffer = '';
    let stdoutText = '';
    let stderrText = '';
    let exited = false;
    let exitCode: number | null = null;
    let spawnFailed = false;
    const pending = new Map<
        string,
        {
            resolve: (message: Record<string, unknown>) => void;
            reject: (error: Error) => void;
            timer: ReturnType<typeof setTimeout>;
        }
    >();
    const nullQueue: Array<Record<string, unknown>> = [];
    const nullWaiters: Array<(message: Record<string, unknown>) => void> = [];
    const strayResponses: Array<Record<string, unknown>> = [];
    const exitWaiters: Array<(code: number | null) => void> = [];

    const recordTranscript = (entry: Record<string, unknown>): void => {
        if (options.transcript) options.transcript.push(entry);
    };

    const writeLine = (line: string): void => {
        try {
            child.stdin?.write(`${line}\n`);
        } catch {
            // The exit handler reports early server termination.
        }
    };

    const sendMessage = (message: Record<string, unknown>): void => {
        recordTranscript(message);
        writeLine(JSON.stringify(message));
    };

    const rejectPending = (): void => {
        for (const [, waiter] of pending) {
            clearTimeout(waiter.timer);
            waiter.reject(new Error('raw session closed'));
        }
        pending.clear();
    };

    child.on('error', () => {
        spawnFailed = true;
        rejectPending();
    });
    child.stdin?.on('error', () => {
        rejectPending();
    });
    child.stdout?.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf8');
        stdoutText += text;
        stdoutBuffer += text;
        let newline = stdoutBuffer.indexOf('\n');
        while (newline !== -1) {
            const line = stdoutBuffer.slice(0, newline).replace(/\r$/, '');
            stdoutBuffer = stdoutBuffer.slice(newline + 1);
            newline = stdoutBuffer.indexOf('\n');
            if (line.trim() === '') continue;
            let message: unknown;
            try {
                message = JSON.parse(line);
            } catch {
                strayResponses.push({ unparsedLine: line.slice(0, 80) });
                continue;
            }
            if (!message || typeof message !== 'object' || Array.isArray(message)) continue;
            const record = message as Record<string, unknown>;
            recordTranscript(record);
            if (record.id !== null && record.id !== undefined) {
                const key = String(record.id);
                const waiter = pending.get(key);
                if (waiter) {
                    clearTimeout(waiter.timer);
                    pending.delete(key);
                    waiter.resolve(record);
                } else {
                    strayResponses.push(record);
                }
            } else {
                const waiter = nullWaiters.shift();
                if (waiter) waiter(record);
                else nullQueue.push(record);
            }
        }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
        stderrText += chunk.toString('utf8');
    });
    child.on('close', (code) => {
        exited = true;
        exitCode = code;
        rejectPending();
        for (const waiter of exitWaiters.splice(0)) waiter(code);
    });

    const request = (method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>> => {
        const id = nextId;
        nextId += 1;
        const message: Record<string, unknown> = { jsonrpc: '2.0', id, method };
        if (params !== undefined) message.params = params;
        return new Promise((resolve, reject) => {
            if (spawnFailed || exited) {
                reject(new Error(spawnFailed ? 'raw session spawn failed' : 'raw session exited'));
                return;
            }
            const timer = setTimeout(() => {
                pending.delete(String(id));
                reject(new Error(`raw request timed out: ${method}`));
            }, timeoutMs);
            timer.unref?.();
            pending.set(String(id), { resolve, reject, timer });
            sendMessage(message);
        });
    };

    const notify = (method: string): void => {
        sendMessage({ jsonrpc: '2.0', method });
    };

    const sendInvalidAndWait = (rawLine: string): Promise<Record<string, unknown>> => {
        recordTranscript({ invalidRequestLine: rawLine });
        writeLine(rawLine);
        if (nullQueue.length > 0) return Promise.resolve(nullQueue.shift() as Record<string, unknown>);
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('timed out waiting for null-id response')), timeoutMs);
            timer.unref?.();
            nullWaiters.push((message) => {
                clearTimeout(timer);
                resolve(message);
            });
        });
    };

    const kill = (): void => {
        const pid = child.pid;
        if (pid !== undefined && process.platform === 'win32') {
            try {
                spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], {
                    stdio: 'ignore',
                    windowsHide: true,
                });
            } catch {
                // fall through to direct kill
            }
        }
        try {
            child.kill();
        } catch {
            // already gone
        }
    };

    const close = (): Promise<number | null> => {
        if (exited) return Promise.resolve(exitCode);
        return new Promise((resolve) => {
            const timer = setTimeout(() => {
                kill();
                resolve(exitCode);
            }, 10000);
            timer.unref?.();
            exitWaiters.push((code) => {
                clearTimeout(timer);
                resolve(code);
            });
            try {
                child.stdin?.end();
            } catch {
                // ignore
            }
        });
    };

    return {
        request,
        notify,
        sendInvalidAndWait,
        close,
        kill,
        get stderrText() {
            return stderrText;
        },
        get stdoutText() {
            return stdoutText;
        },
        get strayResponses() {
            return strayResponses;
        },
    };
}

function meta2026(): Record<string, unknown> {
    return {
        'io.modelcontextprotocol/protocolVersion': PROTOCOL_2026,
        'io.modelcontextprotocol/clientCapabilities': {},
    };
}

async function callTool2026(
    session: RawSession,
    name: string,
    args: Record<string, unknown>
): Promise<Record<string, unknown>> {
    return session.request('tools/call', { name, arguments: args, _meta: meta2026() });
}

function resultOf(response: Record<string, unknown>): Record<string, unknown> | undefined {
    const result = response.result;
    return result && typeof result === 'object' && !Array.isArray(result)
        ? (result as Record<string, unknown>)
        : undefined;
}

function errorOf(response: Record<string, unknown>): Record<string, unknown> | undefined {
    const error = response.error;
    return error && typeof error === 'object' && !Array.isArray(error)
        ? (error as Record<string, unknown>)
        : undefined;
}

function errorCodeOf(response: Record<string, unknown>): string {
    const data = response.data;
    const error = response.error;
    if (error && typeof error === 'object' && !Array.isArray(error)) {
        const nested = (error as Record<string, unknown>).data;
        if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
            const code = (nested as Record<string, unknown>).code;
            if (typeof code === 'string') return code;
        }
    }
    if (data && typeof data === 'object' && !Array.isArray(data)) {
        const code = (data as Record<string, unknown>).code;
        if (typeof code === 'string') return code;
    }
    return '';
}

function resultText(result: Record<string, unknown>): string {
    const content = result.content;
    if (Array.isArray(content)) {
        for (const item of content) {
            if (item && typeof item === 'object' && !Array.isArray(item)) {
                const record = item as Record<string, unknown>;
                if (record.type === 'text' && typeof record.text === 'string') return record.text;
            }
        }
    }
    return '';
}

function structuredOf(result: Record<string, unknown>): Record<string, unknown> | undefined {
    const structured = result.structuredContent;
    return structured && typeof structured === 'object' && !Array.isArray(structured)
        ? (structured as Record<string, unknown>)
        : undefined;
}

// ---------------------------------------------------------------------------
// §12.3 item 1 — raw stdio protocol transcript checks
// ---------------------------------------------------------------------------

async function runProtocolChecks(childEnv: NodeJS.ProcessEnv): Promise<void> {
    const transcript: Array<Record<string, unknown>> = [];

    // Process A: stateless 2026-07-28 (no initialize)
    const sessionA = spawnRawSession({ env: childEnv, transcript });
    try {
        const discover = await sessionA.request('server/discover');
        const discoverResult = resultOf(discover);
        check('protocol discover has result', discoverResult !== undefined);
        checkEqual('protocol discover protocolVersion', discoverResult?.protocolVersion, PROTOCOL_2026);
        checkEqual('protocol discover supportedVersions', discoverResult?.supportedVersions, [
            '2026-07-28',
            '2025-11-25',
            '2025-06-18',
            '2024-11-05',
        ]);
        checkEqual('protocol discover capabilities', discoverResult?.capabilities, {
            tools: { listChanged: false },
        });
        checkEqual('protocol discover serverInfo', discoverResult?.serverInfo, {
            name: 'luminila-mcp',
            version: '1.0.0',
        });
        checkEqual('protocol discover resultType', discoverResult?.resultType, 'complete');

        const toolsList = await sessionA.request('tools/list', { _meta: meta2026() });
        const toolsResult = resultOf(toolsList);
        checkEqual('protocol 2026 tools/list resultType', toolsResult?.resultType, 'complete');
        const tools = Array.isArray(toolsResult?.tools)
            ? (toolsResult?.tools as Array<Record<string, unknown>>)
            : [];
        check('protocol 2026 tools/list has 10 read tools', tools.length === 10, `got ${tools.length}`);
        checkEqual(
            'protocol 2026 tools/list names/order',
            tools.map((tool) => tool.name),
            READ_TOOL_NAMES
        );
        const descriptorsFull = tools.every(
            (tool) =>
                typeof tool.title === 'string' &&
                typeof tool.description === 'string' &&
                tool.annotations !== undefined &&
                typeof tool.inputSchema === 'object' &&
                tool.inputSchema !== null
        );
        check('protocol 2026 descriptors include title/description/annotations/inputSchema', descriptorsFull);
        const schemasOk = tools.every((tool) => {
            const schema = tool.inputSchema as Record<string, unknown>;
            return (
                schema.$schema === 'https://json-schema.org/draft/2020-12/schema' &&
                schema.type === 'object' &&
                schema.additionalProperties === false
            );
        });
        check('protocol 2026 schemas are 2020-12 object root additionalProperties:false', schemasOk);
        check('protocol 2026 schemas have no $ref', !JSON.stringify(tools).includes('"$ref"'));

        const ping = await sessionA.request('ping');
        checkEqual('protocol ping result is {}', resultOf(ping), {});
        check('protocol ping has no resultType', resultOf(ping) !== undefined && !('resultType' in (resultOf(ping) as Record<string, unknown>)));

        const parseErrorResponse = await sessionA.sendInvalidAndWait('{not json');
        checkEqual('protocol invalid JSON id null', parseErrorResponse.id, null);
        const parseError = errorOf(parseErrorResponse);
        checkEqual('protocol invalid JSON code', parseError?.code, -32700);
        checkEqual('protocol invalid JSON message', parseError?.message, 'Parse error.');
        checkEqual('protocol invalid JSON data', parseError?.data, { code: 'PARSE_ERROR' });

        const unknown = await sessionA.request('resources/list');
        const unknownError = errorOf(unknown);
        checkEqual('protocol unknown method code', unknownError?.code, -32601);
        checkEqual('protocol unknown method message', unknownError?.message, 'Method not found.');
        checkEqual('protocol unknown method data', unknownError?.data, { code: 'METHOD_NOT_FOUND' });
    } finally {
        const exitA = await sessionA.close();
        check('protocol process A exits 0 on EOF', exitA === 0, `exit ${String(exitA)}`);
    }

    // Process B: legacy 2025-11-25 initialize handshake
    const sessionB = spawnRawSession({ env: childEnv, transcript });
    try {
        const init = await sessionB.request('initialize', {
            protocolVersion: '2025-11-25',
            capabilities: {},
            clientInfo: { name: 'luminila-mcp-bridge', version: '1.0.0' },
        });
        const initResult = resultOf(init);
        checkEqual('protocol legacy initialize protocolVersion', initResult?.protocolVersion, '2025-11-25');
        check('protocol legacy initialize has no resultType', initResult !== undefined && !('resultType' in initResult));
        checkEqual('protocol legacy initialize capabilities', initResult?.capabilities, {
            tools: { listChanged: false },
        });
        checkEqual('protocol legacy initialize serverInfo', initResult?.serverInfo, {
            name: 'luminila-mcp',
            version: '1.0.0',
        });

        sessionB.notify('notifications/initialized');
        await new Promise((resolve) => setTimeout(resolve, 150));

        const legacyList = await sessionB.request('tools/list', {});
        const legacyResult = resultOf(legacyList);
        check('protocol legacy tools/list has no resultType', legacyResult !== undefined && !('resultType' in legacyResult));
        const legacyTools = Array.isArray(legacyResult?.tools)
            ? (legacyResult?.tools as Array<Record<string, unknown>>)
            : [];
        check('protocol legacy tools/list has 10 tools', legacyTools.length === 10, `got ${legacyTools.length}`);
        checkEqual(
            'protocol legacy tools/list names/order',
            legacyTools.map((tool) => tool.name),
            READ_TOOL_NAMES
        );
        const legacyFull = legacyTools.every(
            (tool) => typeof tool.title === 'string' && tool.annotations !== undefined
        );
        check('protocol legacy descriptors include title/annotations', legacyFull);
        check(
            'protocol notifications/initialized produced no output',
            sessionB.strayResponses.length === 0,
            `${sessionB.strayResponses.length} stray response(s)`
        );
    } finally {
        const exitB = await sessionB.close();
        check('protocol process B exits 0 on EOF', exitB === 0, `exit ${String(exitB)}`);
    }

    // Write transcript evidence (valid JSONL; invalid raw request wrapped).
    const transcriptPath = path.join(EVIDENCE_DIR, 'mcp-protocol.transcript.jsonl');
    writeFileSync(
        transcriptPath,
        transcript.map((entry) => JSON.stringify(entry)).join('\n') + (transcript.length ? '\n' : ''),
        'utf8'
    );
    check('protocol transcript written', true);
}

// ---------------------------------------------------------------------------
// Seeding (contract §12.2 exact payloads)
// ---------------------------------------------------------------------------

interface SeedIds {
    ownerCategoryId: string;
    decoyCategoryId: string;
    productId: string;
    decoyProductId: string;
    variantLowId: string;
    variantOkayId: string;
    decoyVariantId: string;
    customerId: string;
    decoyCustomerId: string;
    sale1Id: string;
    sale2Id: string;
    decoySaleId: string;
    orderId: string;
    decoyOrderId: string;
    itemId: string;
    decoyItemId: string;
    invoiceId: string;
    decoyInvoiceId: string;
    expenseId: string;
    decoyExpenseId: string;
    orderNumber: string;
}

async function seedRows(owner: string): Promise<SeedIds> {
    const nowIso = new Date().toISOString();
    const orderNumber = `SWARM-MCP-${Date.now()}`;

    const ownerCategory = await createSeed('expense_categories', {
        name: 'SWARM-MCP-Cat',
        is_active: true,
        account_email: owner,
    });
    const decoyCategory = await createSeed('expense_categories', {
        name: 'SWARM-MCP-DECOY-Cat',
        is_active: true,
        account_email: DECOY_ACCOUNT,
    });
    const product = await createSeed('products', {
        name: 'SWARM-MCP Product',
        sku: 'SWARM-MCP-P1',
        base_price: 500,
        is_active: true,
        track_stock: true,
        account_email: owner,
    });
    const decoyProduct = await createSeed('products', {
        name: 'SWARM-MCP Decoy',
        sku: 'SWARM-MCP-DECOY',
        base_price: 9999,
        is_active: true,
        track_stock: true,
        account_email: DECOY_ACCOUNT,
    });
    const variantLow = await createSeed('product_variants', {
        product: product.id,
        variant_name: 'SWARM-MCP-Low',
        stock_level: 1,
        low_stock_threshold: 5,
        price_adjustment: 0,
        account_email: owner,
    });
    const variantOkay = await createSeed('product_variants', {
        product: product.id,
        variant_name: 'SWARM-MCP-Okay',
        stock_level: 10,
        low_stock_threshold: 2,
        price_adjustment: 0,
        account_email: owner,
    });
    const decoyVariant = await createSeed('product_variants', {
        product: decoyProduct.id,
        variant_name: 'SWARM-MCP-DECOY-Variant',
        stock_level: 1,
        low_stock_threshold: 5,
        price_adjustment: 0,
        account_email: DECOY_ACCOUNT,
    });
    const customer = await createSeed('customers', {
        name: 'SWARM-MCP-Customer',
        phone: '+919999900001',
        customer_type: 'retail',
        is_active: true,
        account_email: owner,
    });
    const decoyCustomer = await createSeed('customers', {
        name: 'SWARM-MCP-DECOY',
        phone: '+918888888888',
        customer_type: 'retail',
        is_active: true,
        account_email: DECOY_ACCOUNT,
    });
    const sale1 = await createSeed('sales', {
        channel: 'pos',
        subtotal: 1000,
        total: 1000,
        status: 'completed',
        notes: 'SWARM-MCP-S1',
        account_email: owner,
    });
    const sale2 = await createSeed('sales', {
        channel: 'pos',
        subtotal: 500,
        total: 500,
        status: 'completed',
        notes: 'SWARM-MCP-S2',
        account_email: owner,
    });
    const decoySale = await createSeed('sales', {
        channel: 'pos',
        subtotal: 9999,
        total: 9999,
        status: 'completed',
        notes: 'SWARM-MCP-DECOY-SALE',
        account_email: DECOY_ACCOUNT,
    });
    const order = await createSeed('sales_orders', {
        order_number: orderNumber,
        order_type: 'sales_order',
        customer_name: 'SWARM-MCP-Customer',
        customer_phone: '+919999900001',
        order_date: nowIso,
        status: 'draft',
        subtotal: 300,
        total: 300,
        payment_status: 'pending',
        account_email: owner,
    });
    const decoyOrder = await createSeed('sales_orders', {
        order_number: 'SWARM-MCP-DECOY',
        order_type: 'sales_order',
        customer_name: 'SWARM-MCP-DECOY',
        order_date: nowIso,
        status: 'draft',
        subtotal: 300,
        total: 300,
        payment_status: 'pending',
        account_email: DECOY_ACCOUNT,
    });
    const item = await createSeed('sales_order_items', {
        order: order.id,
        product: product.id,
        variant: variantOkay.id,
        description: 'SWARM-MCP item',
        quantity: 2,
        unit_price: 150,
        tax_rate: 0,
        total: 300,
        account_email: owner,
    });
    const decoyItem = await createSeed('sales_order_items', {
        order: decoyOrder.id,
        product: decoyProduct.id,
        variant: decoyVariant.id,
        description: 'SWARM-MCP-DECOY item',
        quantity: 1,
        unit_price: 300,
        tax_rate: 0,
        total: 300,
        account_email: DECOY_ACCOUNT,
    });
    const invoice = await createSeed('invoices', {
        invoice_number: 'SWARM-MCP-INV-1',
        invoice_date: nowIso,
        status: 'pending',
        grand_total: 200,
        total: 200,
        paid_amount: 50,
        account_email: owner,
    });
    const decoyInvoice = await createSeed('invoices', {
        invoice_number: 'SWARM-MCP-DECOY-INV',
        invoice_date: nowIso,
        status: 'pending',
        grand_total: 9999,
        total: 9999,
        paid_amount: 0,
        account_email: DECOY_ACCOUNT,
    });
    const expense = await createSeed('expenses', {
        amount: 75,
        expense_date: nowIso,
        category: ownerCategory.id,
        description: 'SWARM-MCP expense',
        account_email: owner,
    });
    const decoyExpense = await createSeed('expenses', {
        amount: 8888,
        expense_date: nowIso,
        category: decoyCategory.id,
        description: 'SWARM-MCP-DECOY expense',
        account_email: DECOY_ACCOUNT,
    });

    return {
        ownerCategoryId: String(ownerCategory.id),
        decoyCategoryId: String(decoyCategory.id),
        productId: String(product.id),
        decoyProductId: String(decoyProduct.id),
        variantLowId: String(variantLow.id),
        variantOkayId: String(variantOkay.id),
        decoyVariantId: String(decoyVariant.id),
        customerId: String(customer.id),
        decoyCustomerId: String(decoyCustomer.id),
        sale1Id: String(sale1.id),
        sale2Id: String(sale2.id),
        decoySaleId: String(decoySale.id),
        orderId: String(order.id),
        decoyOrderId: String(decoyOrder.id),
        itemId: String(item.id),
        decoyItemId: String(decoyItem.id),
        invoiceId: String(invoice.id),
        decoyInvoiceId: String(decoyInvoice.id),
        expenseId: String(expense.id),
        decoyExpenseId: String(decoyExpense.id),
        orderNumber,
    };
}

// ---------------------------------------------------------------------------
// §12.3 item 2 — all 10 read tools, decoys, overview fields
// ---------------------------------------------------------------------------

async function computeExpectedOverview(owner: string): Promise<{
    windowDays: number;
    revenue: number;
    revenueToday: number;
    salesCount: number;
    averageOrderValue: number;
    pendingSalesOrders: number;
    lowStockVariantCount: number;
    unpaidInvoiceCount: number;
    outstandingReceivable: number;
}> {
    const now = new Date();
    // Mirror the shared handler's rollingWindow bound: pbBound converts the ISO
    // 'T' separator to PB's stored space format (erp-read.ts / pb-util.ts).
    const windowFromIso = pbBound(new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString());
    const ownerFilter = `account_email = "${escapeFilterValue(owner)}"`;
    const bound = escapeFilterValue(windowFromIso);

    const [salesRows, b2bOrders] = await Promise.all([
        listRecordsFilter('sales', `${ownerFilter} && created >= "${bound}"`),
        // Mirror the shared get_store_overview handler (erp-read.ts:139-143):
        // settled manual B2B sales_orders count as revenue unless they are
        // storefront/WhatsApp channel mirrors.
        listRecordsFilter(
            'sales_orders',
            `${ownerFilter} && (order_date >= "${bound}" || created >= "${bound}") && (status = "confirmed" || status = "shipped" || status = "delivered" || status = "invoiced") && (capture_source = "" || (capture_source != "storefront" && capture_source != "whatsapp"))`
        ),
    ]);
    const activeSales = salesRows.filter((row) => String(row.status ?? '') !== 'cancelled');
    const todayKey = localDayKey(now.toISOString());
    const salesRevenue = activeSales.reduce((sum, row) => sum + (Number(row.total) || 0), 0);
    const salesRevenueToday = activeSales
        .filter((row) => localDayKey(String(row.created ?? '')) === todayKey)
        .reduce((sum, row) => sum + (Number(row.total) || 0), 0);
    const b2bRevenue = b2bOrders.reduce((sum, row) => sum + (Number(row.total) || 0), 0);
    const b2bRevenueToday = b2bOrders
        .filter((row) => localDayKey(String(row.order_date || row.created || '')) === todayKey)
        .reduce((sum, row) => sum + (Number(row.total) || 0), 0);
    const revenue = round2(salesRevenue + b2bRevenue);
    const revenueToday = round2(salesRevenueToday + b2bRevenueToday);
    const salesCount = activeSales.length + b2bOrders.length;
    const averageOrderValue = salesCount > 0 ? round2(revenue / salesCount) : 0;

    const pendingOrders = await listRecordsFilter(
        'sales_orders',
        `${ownerFilter} && status != "delivered" && status != "cancelled" && status != "invoiced"`
    );
    const variants = await listRecordsFilter('product_variants', ownerFilter, 'product');
    const lowStockVariantCount = variants.filter((variant) => {
        const expand = variant.expand && typeof variant.expand === 'object' ? (variant.expand as Record<string, unknown>) : {};
        const rawProduct = expand.product;
        const product = Array.isArray(rawProduct) ? rawProduct[0] : rawProduct;
        const isActive =
            product && typeof product === 'object' && (product as Record<string, unknown>).is_active === true;
        if (!isActive) return false;
        const stock = Number(variant.stock_level) || 0;
        const threshold = Number(variant.low_stock_threshold) || 5;
        return stock <= threshold;
    }).length;

    const invoices = await listRecordsFilter(
        'invoices',
        `${ownerFilter} && (status = "pending" || status = "partially_paid" || status = "overdue")`
    );
    const outstandingReceivable = round2(
        invoices.reduce((sum, invoice) => {
            const total = Number(invoice.grand_total) || Number(invoice.total) || 0;
            const paid = Number(invoice.paid_amount) || 0;
            return sum + Math.max(0, total - paid);
        }, 0)
    );

    return {
        windowDays: 7,
        revenue,
        revenueToday,
        salesCount,
        averageOrderValue,
        pendingSalesOrders: pendingOrders.length,
        lowStockVariantCount,
        unpaidInvoiceCount: invoices.length,
        outstandingReceivable,
    };
}

async function runReadToolChecks(childEnv: NodeJS.ProcessEnv, seed: SeedIds, owner: string): Promise<void> {
    const decoyIds = [
        seed.decoyCategoryId,
        seed.decoyProductId,
        seed.decoyVariantId,
        seed.decoyCustomerId,
        seed.decoySaleId,
        seed.decoyOrderId,
        seed.decoyItemId,
        seed.decoyInvoiceId,
        seed.decoyExpenseId,
    ].filter((id) => typeof id === 'string' && id.length > 0);

    const decoyProblems = (serialized: string): string[] => {
        const problems: string[] = [];
        if (serialized.includes('SWARM-MCP-DECOY')) problems.push('decoy marker');
        if (serialized.includes('+918888888888')) problems.push('decoy phone');
        if (serialized.includes(DECOY_ACCOUNT)) problems.push('decoy account');
        // The owner phone (+919999900001) contains a long 9-run, so decoy
        // amounts are matched as standalone numbers rather than raw substrings.
        if (/(^|[^0-9])9999([^0-9]|$)/.test(serialized)) problems.push('decoy amount 9999');
        if (/(^|[^0-9])8888([^0-9]|$)/.test(serialized)) problems.push('decoy amount 8888');
        for (const id of decoyIds) {
            if (serialized.includes(id)) {
                problems.push('decoy record id');
                break;
            }
        }
        return problems;
    };

    const session = spawnRawSession({ env: childEnv });
    let expectedOverview: Awaited<ReturnType<typeof computeExpectedOverview>> | null = null;
    try {
        const readCalls: Array<{ name: string; args: Record<string, unknown> }> = [
            { name: 'get_store_overview', args: { days: 7 } },
            { name: 'search_products', args: { query: 'SWARM-MCP', limit: 10 } },
            { name: 'get_low_stock', args: { threshold: 5, limit: 10 } },
            { name: 'search_customers', args: { query: 'SWARM-MCP', limit: 10 } },
            { name: 'list_orders', args: { days: 365, limit: 10 } },
            { name: 'get_order', args: { orderNumber: seed.orderNumber } },
            { name: 'list_invoices', args: { days: 365, limit: 10 } },
            { name: 'get_sales_report', args: { days: 7, groupBy: 'channel' } },
            { name: 'get_expenses_summary', args: { days: 365 } },
            { name: 'get_record_details', args: { collection: 'products', id: seed.productId } },
        ];

        for (const call of readCalls) {
            const label = `read ${call.name}`;
            const response = await callTool2026(session, call.name, call.args);
            const result = resultOf(response);
            check(`${label}: result present`, result !== undefined, JSON.stringify(errorOf(response) ?? {}));
            if (!result) continue;
            checkEqual(`${label}: isError false`, result.isError, false);
            // resultType:complete is part of the 2026-07-28 projection.
            checkEqual(`${label}: resultType complete`, result.resultType, 'complete');
            const text = resultText(result);
            const structured = structuredOf(result);
            const summary = typeof structured?.summary === 'string' ? structured.summary : '';
            check(
                `${label}: content text and structured summary non-empty`,
                text.length > 0 && summary.length > 0
            );
            const serialized = JSON.stringify(result);
            const problems = decoyProblems(serialized);
            check(`${label}: tenant isolation (no decoys)`, problems.length === 0, problems.join(', '));

            if (call.name === 'get_store_overview') {
                expectedOverview = await computeExpectedOverview(owner);
                const data =
                    structured?.data && typeof structured.data === 'object' && !Array.isArray(structured.data)
                        ? (structured.data as Record<string, unknown>)
                        : {};
                const fields: Array<[string, number]> = [
                    ['windowDays', expectedOverview.windowDays],
                    ['revenue', expectedOverview.revenue],
                    ['revenueToday', expectedOverview.revenueToday],
                    ['salesCount', expectedOverview.salesCount],
                    ['averageOrderValue', expectedOverview.averageOrderValue],
                    ['pendingSalesOrders', expectedOverview.pendingSalesOrders],
                    ['lowStockVariantCount', expectedOverview.lowStockVariantCount],
                    ['unpaidInvoiceCount', expectedOverview.unpaidInvoiceCount],
                    ['outstandingReceivable', expectedOverview.outstandingReceivable],
                ];
                for (const [field, expected] of fields) {
                    const actual = Number(data[field]);
                    check(
                        `overview ${field} matches PB-computed value`,
                        Number.isFinite(actual) && Math.abs(actual - expected) <= 0.01,
                        `got ${String(data[field])} expected ${expected}`
                    );
                }
                check(
                    'overview deterministic seed values (revenue 1500, sales 2, pending 1, low 1, unpaid 1, receivable 150)',
                    expectedOverview.revenue === 1500 &&
                        expectedOverview.salesCount === 2 &&
                        expectedOverview.pendingSalesOrders === 1 &&
                        expectedOverview.lowStockVariantCount === 1 &&
                        expectedOverview.unpaidInvoiceCount === 1 &&
                        Math.abs(expectedOverview.outstandingReceivable - 150) <= 0.01,
                    `revenue=${expectedOverview.revenue} sales=${expectedOverview.salesCount} pending=${expectedOverview.pendingSalesOrders} low=${expectedOverview.lowStockVariantCount} unpaid=${expectedOverview.unpaidInvoiceCount} receivable=${expectedOverview.outstandingReceivable}`
                );
            } else if (call.name === 'search_products') {
                const data = (structured?.data ?? {}) as Record<string, unknown>;
                check('read search_products: contains P1 id/SKU', serialized.includes(seed.productId) && serialized.includes('SWARM-MCP-P1'));
                check('read search_products: variants present', serialized.includes('SWARM-MCP-Low') && serialized.includes('SWARM-MCP-Okay'));
                checkEqual('read search_products: count 1', data.count, 1);
            } else if (call.name === 'get_low_stock') {
                const data = (structured?.data ?? {}) as Record<string, unknown>;
                check('read get_low_stock: contains V1 id and variant marker', serialized.includes(seed.variantLowId) && serialized.includes('SWARM-MCP-Low'));
                check('read get_low_stock: excludes non-low V2', !serialized.includes(seed.variantOkayId));
                checkEqual('read get_low_stock: count 1', data.count, 1);
            } else if (call.name === 'search_customers') {
                const data = (structured?.data ?? {}) as Record<string, unknown>;
                check('read search_customers: contains customer name and phone', serialized.includes('SWARM-MCP-Customer') && serialized.includes('+919999900001'));
                checkEqual('read search_customers: count 1', data.count, 1);
            } else if (call.name === 'list_orders') {
                const data = (structured?.data ?? {}) as Record<string, unknown>;
                check('read list_orders: contains seeded order number', serialized.includes(seed.orderNumber));
                check('read list_orders: count >= 1', (Number(data.count) || 0) >= 1, `count ${String(data.count)}`);
            } else if (call.name === 'get_order') {
                const data = (structured?.data ?? {}) as Record<string, unknown>;
                const order = (data.order ?? {}) as Record<string, unknown>;
                checkEqual('read get_order: found true', data.found, true);
                checkEqual('read get_order: orderNumber', order.orderNumber, seed.orderNumber);
                check('read get_order: line item contains marker', serialized.includes('SWARM-MCP item'));
            } else if (call.name === 'list_invoices') {
                const data = (structured?.data ?? {}) as Record<string, unknown>;
                check('read list_invoices: contains invoice marker', serialized.includes('SWARM-MCP-INV-1'));
                check('read list_invoices: count >= 1', (Number(data.count) || 0) >= 1, `count ${String(data.count)}`);
            } else if (call.name === 'get_sales_report') {
                const data = (structured?.data ?? {}) as Record<string, unknown>;
                const breakdown = Array.isArray(data.breakdown)
                    ? (data.breakdown as Array<Record<string, unknown>>)
                    : [];
                const pos = breakdown.find((row) => row.key === 'pos');
                check('read get_sales_report: totalRevenue 1500 and totalSales 2', Number(data.totalRevenue) === 1500 && Number(data.totalSales) === 2, `revenue=${String(data.totalRevenue)} sales=${String(data.totalSales)}`);
                check('read get_sales_report: pos channel breakdown 1500/2', pos !== undefined && Number(pos.revenue) === 1500 && Number(pos.salesCount) === 2);
            } else if (call.name === 'get_expenses_summary') {
                const data = (structured?.data ?? {}) as Record<string, unknown>;
                check('read get_expenses_summary: contains category marker', serialized.includes('SWARM-MCP-Cat'));
                check('read get_expenses_summary: totalExpenses 75 and entryCount 1', Number(data.totalExpenses) === 75 && Number(data.entryCount) === 1, `total=${String(data.totalExpenses)} entries=${String(data.entryCount)}`);
            } else if (call.name === 'get_record_details') {
                const data = (structured?.data ?? {}) as Record<string, unknown>;
                const record = (data.record ?? {}) as Record<string, unknown>;
                checkEqual('read get_record_details: found true', data.found, true);
                checkEqual('read get_record_details: product id', record.id, seed.productId);
                checkEqual('read get_record_details: sku', record.sku, 'SWARM-MCP-P1');
            }
        }

        // Extra tenant-isolation probes (data calls, not counted as the 10).
        const decoyOrderProbe = await callTool2026(session, 'get_order', { orderNumber: 'SWARM-MCP-DECOY' });
        const decoyOrderData = (structuredOf(resultOf(decoyOrderProbe) ?? {})?.data ?? {}) as Record<string, unknown>;
        checkEqual('probe get_order decoy found false', decoyOrderData.found, false);

        const decoyProductProbe = await callTool2026(session, 'get_record_details', {
            collection: 'products',
            id: seed.decoyProductId,
        });
        const decoyProductData = (structuredOf(resultOf(decoyProductProbe) ?? {})?.data ?? {}) as Record<string, unknown>;
        checkEqual('probe get_record_details decoy found false', decoyProductData.found, false);

        check('read session has 12 stateless calls without initialize error', session.strayResponses.length === 0, `${session.strayResponses.length} stray response(s)`);
    } finally {
        await session.close();
    }
}

// ---------------------------------------------------------------------------
// §12.3 items 3-4 — write gate off/on, confirm gate, audit, dedupe
// ---------------------------------------------------------------------------

async function runWriteChecks(
    analystOffEnv: NodeJS.ProcessEnv,
    operatorOnEnv: NodeJS.ProcessEnv,
    seed: SeedIds,
    owner: string
): Promise<void> {
    // Item 3: write gate off -> TOOL_NOT_AVAILABLE and no PB row.
    const offSession = spawnRawSession({ env: analystOffEnv });
    try {
        const refused = await callTool2026(offSession, 'create_customer', {
            name: WRITE_CUSTOMER_NAME,
            phone: REQUIRED_WRITE_PHONE,
            confirm: true,
        });
        const error = errorOf(refused);
        checkEqual('write gate off: create_customer rejected -32602', error?.code, -32602);
        checkEqual('write gate off: error message', error?.message, 'Tool is not available.');
        checkEqual('write gate off: error data TOOL_NOT_AVAILABLE', errorCodeOf(refused), 'TOOL_NOT_AVAILABLE');
        const count = await countRecords('customers', `phone = "${escapeFilterValue(REQUIRED_WRITE_PHONE)}"`);
        checkEqual('write gate off: PB customer count 0', count, 0);
    } finally {
        await offSession.close();
    }

    // Item 4: operator + writes on, actor mcp-verifier.
    const onSession = spawnRawSession({ env: operatorOnEnv });
    try {
        const noConfirm = await callTool2026(onSession, 'create_customer', {
            name: WRITE_CUSTOMER_NAME,
            phone: REQUIRED_WRITE_PHONE,
        });
        const noConfirmError = errorOf(noConfirm);
        checkEqual('write on: no-confirm rejected -32602', noConfirmError?.code, -32602);
        checkEqual('write on: no-confirm data CONFIRM_REQUIRED', errorCodeOf(noConfirm), 'CONFIRM_REQUIRED');
        checkEqual(
            'write on: no-confirm PB count 0',
            await countRecords('customers', `phone = "${escapeFilterValue(REQUIRED_WRITE_PHONE)}"`),
            0
        );

        const createdResp = await callTool2026(onSession, 'create_customer', {
            name: WRITE_CUSTOMER_NAME,
            phone: REQUIRED_WRITE_PHONE,
            confirm: true,
        });
        const createdResult = resultOf(createdResp) ?? {};
        const createdStructured = structuredOf(createdResult) ?? {};
        const createdData = (createdStructured.data ?? {}) as Record<string, unknown>;
        checkEqual('write on: create_customer isError false', createdResult.isError, false);
        checkEqual('write on: create_customer resultType complete', createdResult.resultType, 'complete');
        checkEqual('write on: create_customer created true', createdData.created, true);
        const customerId = typeof createdData.customerId === 'string' ? createdData.customerId : '';
        if (customerId) trackId('customers', customerId);
        check('write on: create_customer returned customerId', customerId.length > 0);

        if (customerId) {
            const customerRow = await getOneOrNull('customers', customerId);
            checkEqual('write on: customer name', customerRow?.name, WRITE_CUSTOMER_NAME);
            checkEqual('write on: customer account_email', customerRow?.account_email, owner);
            checkEqual('write on: customer source', customerRow?.source, 'ai_assistant');
        }

        const createLogs = await listRecordsFilter(
            'activity_logs',
            `entity_type = "customer" && entity_id = "${escapeFilterValue(customerId)}"`
        );
        for (const logRow of createLogs) trackId('activity_logs', String(logRow.id));
        const createAuditRows = createLogs.filter((row) => row.action === 'create');
        checkEqual('write on: exactly one create audit row', createAuditRows.length, 1);
        const createLog = createAuditRows[0];
        check('write on: create_customer audit row exists', createLog !== undefined);
        if (createLog) {
            checkEqual('write on: audit action create', createLog.action, 'create');
            checkEqual('write on: audit entity_type customer', createLog.entity_type, 'customer');
            checkEqual('write on: audit account_email', createLog.account_email, owner);
            checkEqual('write on: audit user_name mcp-verifier', createLog.user_name, 'mcp-verifier');
            checkIncludes(
                'write on: audit description contains marker',
                String(createLog.description ?? ''),
                WRITE_CUSTOMER_NAME
            );
            const metadata = createLog.metadata;
            const metadataOk =
                metadata !== null &&
                typeof metadata === 'object' &&
                !Array.isArray(metadata) &&
                'new_values' in (metadata as Record<string, unknown>);
            check('write on: audit metadata is object with new_values key', metadataOk);
        }

        const repeat = await callTool2026(onSession, 'create_customer', {
            name: WRITE_CUSTOMER_NAME,
            phone: REQUIRED_WRITE_PHONE,
            confirm: true,
        });
        const repeatData = ((structuredOf(resultOf(repeat) ?? {})?.data ?? {}) as Record<string, unknown>);
        checkEqual('write on: repeat create_customer created false', repeatData.created, false);
        checkEqual(
            'write on: repeat create_customer still one row',
            await countRecords('customers', `phone = "${escapeFilterValue(REQUIRED_WRITE_PHONE)}"`),
            1
        );

        const noteResp = await callTool2026(onSession, 'add_order_note', {
            orderNumber: seed.orderNumber,
            note: 'SWARM-MCP note',
            confirm: true,
        });
        const noteResult = resultOf(noteResp) ?? {};
        const noteData = ((structuredOf(noteResult)?.data ?? {}) as Record<string, unknown>);
        checkEqual('write on: add_order_note isError false', noteResult.isError, false);
        checkEqual('write on: add_order_note updated true', noteData.updated, true);
        const orderRow = await getOneOrNull('sales_orders', seed.orderId);
        checkIncludes(
            'write on: order internal_notes contains marker',
            String(orderRow?.internal_notes ?? ''),
            'SWARM-MCP note'
        );
        const noteLogs = await listRecordsFilter(
            'activity_logs',
            `entity_type = "order" && entity_id = "${escapeFilterValue(seed.orderId)}"`
        );
        for (const logRow of noteLogs) trackId('activity_logs', String(logRow.id));
        const updateAuditRows = noteLogs.filter((row) => row.action === 'update');
        checkEqual('write on: exactly one update audit row', updateAuditRows.length, 1);
        const noteLog = updateAuditRows[0];
        check('write on: add_order_note audit row exists', noteLog !== undefined);
        if (noteLog) {
            checkEqual('write on: note audit action update', noteLog.action, 'update');
            checkEqual('write on: note audit entity_type order', noteLog.entity_type, 'order');
            checkEqual('write on: note audit user_name mcp-verifier', noteLog.user_name, 'mcp-verifier');
            checkIncludes(
                'write on: note audit description contains marker',
                String(noteLog.description ?? ''),
                seed.orderNumber
            );
            const metadata = noteLog.metadata;
            const populated =
                metadata !== null &&
                typeof metadata === 'object' &&
                !Array.isArray(metadata) &&
                Object.keys(metadata as Record<string, unknown>).length > 0;
            check('write on: note audit metadata populated', populated);
        }

        const noteNoConfirm = await callTool2026(onSession, 'add_order_note', {
            orderNumber: seed.orderNumber,
            note: 'SWARM-MCP-unchanged',
        });
        const noteNoConfirmError = errorOf(noteNoConfirm);
        checkEqual('write on: add_order_note no-confirm rejected -32602', noteNoConfirmError?.code, -32602);
        const orderAfter = await getOneOrNull('sales_orders', seed.orderId);
        check(
            'write on: add_order_note no-confirm left internal_notes unchanged',
            !String(orderAfter?.internal_notes ?? '').includes('SWARM-MCP-unchanged')
        );
    } finally {
        await onSession.close();
    }
}

// ---------------------------------------------------------------------------
// Node child process helper for bridge commands
// ---------------------------------------------------------------------------

function runNodeCommand(
    args: string[],
    env: NodeJS.ProcessEnv,
    timeoutMs = 30000
): Promise<{ code: number | null; stdout: string; stderr: string }> {
    return new Promise((resolve) => {
        const child = spawn(process.execPath, args, {
            cwd: REPO_ROOT,
            env,
            stdio: ['ignore', 'pipe', 'pipe'],
            shell: false,
            windowsHide: true,
        });
        let stdout = '';
        let stderr = '';
        let done = false;
        const finish = (code: number | null): void => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            resolve({ code, stdout, stderr });
        };
        child.stdout?.on('data', (chunk: Buffer) => {
            stdout += chunk.toString('utf8');
        });
        child.stderr?.on('data', (chunk: Buffer) => {
            stderr += chunk.toString('utf8');
        });
        child.on('error', () => finish(null));
        child.on('close', (code) => finish(code));
        const timer = setTimeout(() => {
            const pid = child.pid;
            if (pid !== undefined && process.platform === 'win32') {
                try {
                    spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], {
                        stdio: 'ignore',
                        windowsHide: true,
                    });
                } catch {
                    // ignore
                }
            }
            try {
                child.kill();
            } catch {
                // ignore
            }
            finish(null);
        }, timeoutMs);
        timer.unref?.();
    });
}

function parseSingleJsonLine(stdout: string): Record<string, unknown> | null {
    const lines = stdout.split(/\r?\n/).filter((line) => line.trim() !== '');
    if (lines.length !== 1) return null;
    try {
        const parsed: unknown = JSON.parse(lines[0]);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : null;
    } catch {
        return null;
    }
}

// ---------------------------------------------------------------------------
// §12.3 item 5 — bridge live checks (+ AC2 operator catalog)
// ---------------------------------------------------------------------------

async function runBridgeChecks(): Promise<void> {
    const analystEnv = makeChildEnv({ profile: 'analyst', writes: '0' });
    const operatorEnv = makeChildEnv({ profile: 'operator', writes: '1' });

    const toolsRun = await runNodeCommand([BRIDGE, 'tools', '--json'], analystEnv);
    checkEqual('bridge tools --json analyst exit 0', toolsRun.code, 0);
    const toolsEnvelope = parseSingleJsonLine(toolsRun.stdout);
    check('bridge tools --json stdout is one JSON object', toolsEnvelope !== null);
    if (toolsEnvelope) {
        checkEqual('bridge tools --json ok true', toolsEnvelope.ok, true);
        const tools = Array.isArray(toolsEnvelope.tools) ? (toolsEnvelope.tools as Array<Record<string, unknown>>) : [];
        checkEqual('bridge tools --json 10 tools', tools.length, 10);
        checkEqual(
            'bridge tools --json names/order',
            tools.map((tool) => tool.name),
            READ_TOOL_NAMES
        );
    }

    const callRun = await runNodeCommand(
        [BRIDGE, '--protocol', PROTOCOL_2026, 'call', 'get_store_overview', '{"days":7}'],
        analystEnv
    );
    checkEqual('bridge 2026 call get_store_overview exit 0', callRun.code, 0);
    const callEnvelope = parseSingleJsonLine(callRun.stdout);
    check('bridge call stdout is one JSON object', callEnvelope !== null);
    if (callEnvelope) {
        checkEqual('bridge call ok true', callEnvelope.ok, true);
        const structured = callEnvelope.structuredContent;
        const data =
            structured && typeof structured === 'object' && !Array.isArray(structured)
                ? ((structured as Record<string, unknown>).data as Record<string, unknown> | undefined) ?? {}
                : {};
        checkEqual('bridge call structuredContent.data.windowDays 7', data.windowDays, 7);
    }

    const operatorToolsRun = await runNodeCommand(
        [BRIDGE, '--protocol', PROTOCOL_2026, 'tools', '--json'],
        operatorEnv
    );
    checkEqual('bridge tools --json operator+writes exit 0', operatorToolsRun.code, 0);
    const operatorEnvelope = parseSingleJsonLine(operatorToolsRun.stdout);
    if (operatorEnvelope) {
        const tools = Array.isArray(operatorEnvelope.tools)
            ? (operatorEnvelope.tools as Array<Record<string, unknown>>)
            : [];
        checkEqual('bridge operator catalog has 12 tools', tools.length, 12);
        const names = tools.map((tool) => tool.name);
        check(
            'bridge operator catalog includes write tools',
            WRITE_TOOL_NAMES.every((name) => names.includes(name)),
            names.join(',')
        );
        const createTool = tools.find((tool) => tool.name === 'create_customer');
        const schema =
            createTool && createTool.inputSchema && typeof createTool.inputSchema === 'object'
                ? (createTool.inputSchema as Record<string, unknown>)
                : {};
        const properties =
            schema.properties && typeof schema.properties === 'object'
                ? (schema.properties as Record<string, unknown>)
                : {};
        const confirmProp =
            properties.confirm && typeof properties.confirm === 'object'
                ? (properties.confirm as Record<string, unknown>)
                : {};
        const required = Array.isArray(schema.required) ? (schema.required as unknown[]) : [];
        check(
            'bridge operator create_customer schema requires confirm const true',
            confirmProp.type === 'boolean' && confirmProp.const === true && required.includes('confirm')
        );
    } else {
        check('bridge operator tools envelope parsed', false);
    }
}

// ---------------------------------------------------------------------------
// §12.3 item 6 — canary error path
// ---------------------------------------------------------------------------

function collectSecretEnvValues(): string[] {
    const secretKey = /(PASSWORD|SECRET|TOKEN|KEY)$/i;
    const values: string[] = [];
    for (const [key, value] of Object.entries(process.env)) {
        if (!secretKey.test(key)) continue;
        if (typeof value === 'string' && value.length >= 4) values.push(value);
    }
    return values;
}

async function runCanaryChecks(): Promise<void> {
    const canary = `CANARY-${randomBytes(12).toString('hex')}`;
    const env = makeChildEnv({ profile: 'analyst', writes: '0', passwordOverride: canary });
    const session = spawnRawSession({ env });
    let failedOk = false;
    let pingOk = false;
    let exitCode: number | null = null;
    try {
        const response = await callTool2026(session, 'get_store_overview', { days: 7 });
        const result = resultOf(response);
        check('canary: tools/call returns isError true', result !== undefined && result.isError === true, JSON.stringify(errorOf(response) ?? {}));
        if (result) {
            checkEqual('canary: fixed BACKEND_UNAVAILABLE text', resultText(result), BACKEND_UNAVAILABLE_TEXT);
            check('canary: isError result has no structuredContent', structuredOf(result) === undefined);
            failedOk = true;
        }
        const ping = await session.request('ping');
        checkEqual('canary: ping after failed call returns {}', resultOf(ping), {});
        pingOk = true;
    } finally {
        exitCode = await session.close();
    }
    check('canary: server exits 0 after EOF', exitCode === 0, `exit ${String(exitCode)}`);
    check('canary: request cycle completed', failedOk && pingOk);

    const rawStderr = session.stderrText;
    const secrets = Array.from(new Set([canary, superPassword, ...collectSecretEnvValues()].filter((value) => value.length >= 4)));
    const maskedStderr = redactSecrets(rawStderr, secrets);
    const maskedStdout = session.stdoutText;
    const stderrPath = path.join(EVIDENCE_DIR, 'mcp-error.stderr.txt');
    writeFileSync(stderrPath, maskedStderr.endsWith('\n') || maskedStderr === '' ? maskedStderr : `${maskedStderr}\n`, 'utf8');

    check('canary: stdout contains no canary', !maskedStdout.includes(canary));
    check('canary: stdout contains no stack frames', !maskedStdout.includes(' at '));
    check('canary: stdout contains no account_email filter text', !maskedStdout.includes('account_email='));
    // Assertions run on the RAW stderr captured from the server; masking is for
    // the evidence file only, so a raw canary leak must fail these checks.
    check('canary: stderr contains no canary', !rawStderr.includes(canary));
    check('canary: stderr contains no stack frames', !rawStderr.includes(' at '));
    check('canary: stderr contains no account_email filter text', !rawStderr.includes('account_email='));
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<number> {
    const precondition = missingEnvReason() ?? (await healthProbe());
    if (precondition) {
        if (requireLive) {
            console.log(`LIVE_CHECK_BLOCKED: ${precondition}`);
            return 3;
        }
        console.log(`SKIP verify-mcp-live: ${precondition}`);
        return 0;
    }

    try {
        mkdirSync(EVIDENCE_DIR, { recursive: true });
    } catch {
        console.log('LIVE_CHECK_BLOCKED: could not create evidence directory');
        return 3;
    }

    const schemaProblems = await runSchemaPreflight();
    if (schemaProblems === null) {
        console.log('LIVE_CHECK_BLOCKED: schema preflight failed: superuser authentication failed');
        return 3;
    }
    if (schemaProblems.length > 0) {
        for (const problem of schemaProblems) console.log(`SCHEMA_PREFLIGHT_FAIL: ${problem}`);
        console.log(`LIVE_CHECK_BLOCKED: schema preflight failed: ${schemaProblems.length} problem(s): ${schemaProblems[0]}`);
        return 3;
    }

    const owner = accountEmail;
    const analystOffEnv = makeChildEnv({ profile: 'analyst', writes: '0', actor: 'mcp-verifier' });
    const operatorOnEnv = makeChildEnv({ profile: 'operator', writes: '1', actor: 'mcp-verifier' });

    let runFailure = false;
    try {
        state.cleanupResidue += await cleanupSwarmRows('startup');
        const seed = await seedRows(owner);

        await runProtocolChecks(analystOffEnv);
        await runReadToolChecks(analystOffEnv, seed, owner);
        await runWriteChecks(analystOffEnv, operatorOnEnv, seed, owner);
        await runBridgeChecks();
        await runCanaryChecks();
    } catch {
        runFailure = true;
        console.log('VERIFY_FATAL: live verification aborted with an unexpected error');
    } finally {
        try {
            state.cleanupResidue += await cleanupSwarmRows('finally');
            const residue = await residueCheck();
            state.cleanupResidue += residue;
        } catch {
            state.cleanupResidue += 1;
            console.log('CLEANUP_FATAL: cleanup failed');
        }
        check('cleanup residue zero', state.cleanupResidue === 0, `residue ${state.cleanupResidue}`);
    }

    if (runFailure && state.failed === 0) {
        state.failed += 1;
    }

    const summary = {
        passed: state.passed,
        failed: state.failed,
        checks: state.checks,
        cleanupResidue: state.cleanupResidue,
        requireLive,
        timestamp: new Date().toISOString(),
    };
    try {
        writeFileSync(
            path.join(EVIDENCE_DIR, 'mcp-live-result.json'),
            `${JSON.stringify(summary, null, 2)}\n`,
            'utf8'
        );
    } catch {
        console.log('WARN: could not write mcp-live-result.json');
    }

    console.log(`MCP_LIVE_RESULT: ${state.passed} passed, ${state.failed} failed, ${state.checks} checks`);
    return state.failed === 0 && state.checks >= 30 && state.cleanupResidue === 0 ? 0 : 1;
}

main()
    .then((code) => {
        process.exitCode = code;
        const failsafe = setTimeout(() => process.exit(code), 2000);
        failsafe.unref();
    })
    .catch(() => {
        console.log('LIVE_CHECK_BLOCKED: unexpected verifier failure');
        process.exitCode = 3;
        const failsafe = setTimeout(() => process.exit(3), 2000);
        failsafe.unref();
    });
