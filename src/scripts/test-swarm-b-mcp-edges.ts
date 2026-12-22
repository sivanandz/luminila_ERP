/**
 * Independent edges / contracts / regressions suite for the Luminila stdio
 * MCP server + Gemini CLI bridge (Test Writer B, Phase 4).
 *
 * Marker: the suite name and every check title carry `swarm-b`.
 *
 * Scope: boundary conditions and invariants beyond `test-mcp-server.ts` and
 * `test-mcp-bridge.ts`: UTF-8 byte caps, framing/notification classification,
 * handshake/metadata transitions, descriptor/schema invariants, validation
 * ordering, sanitizer boundaries, backend failure paths, config boundaries,
 * bridge CLI/library edges, chunk-split response caps, launcher/stdin EOF,
 * entrypoint guard and verifier gating. Local/fake/spawn only; no network,
 * no live PocketBase, no browser.
 *
 * Run (explicit; not chained in package.json):
 *   node --import tsx src/scripts/test-swarm-b-mcp-edges.ts
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { z } from 'zod';

import { McpConfigError, resolveMcpConfig } from '../../mcp/config';
import type { McpConfig } from '../../mcp/config';
import {
    createMcpHandler,
    MAX_LINE_BYTES,
    PRIMARY_VERSION,
    SUPPORTED_VERSIONS,
} from '../../mcp/protocol';
import type { McpBackend, McpToolDescriptor, ToolCallOutcome } from '../../mcp/protocol';
import {
    BACKEND_UNAVAILABLE_TEXT,
    MAX_STRUCTURED_CONTENT_CHARS,
    TOOL_FAILED_TEXT,
    createLuminilaBackend,
    listToolDescriptors,
    sanitizeExecutionResult,
    selectVisibleTools,
    validateToolCall,
} from '../../mcp/runtime';
import {
    CLIENT_INFO,
    DEFAULT_TIMEOUT_MS,
    FROZEN_MCP_ENV_KEYS,
    LEGACY_PROTOCOL_VERSION,
    MAX_RESPONSE_LINE_BYTES,
    MAX_TIMEOUT_MS,
    MIN_TIMEOUT_MS,
    buildCallRequests,
    buildConfigOutput,
    buildInitializeRequest,
    buildToolsListRequest,
    buildToolsRequests,
    collectSecretValues,
    parseBridgeArgs,
    parseCallArguments,
    redactForwardedStderr,
    resolveServerEntry,
} from '../../mcp/bridge-lib';
import { getHarnessProfile } from '../lib/ai/harness';
import { findTool, toolsForProfile } from '../lib/ai/tools/registry';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const LAUNCHER = path.join(REPO_ROOT, 'mcp', 'launcher.mjs');
const BRIDGE_MJS = path.join(REPO_ROOT, 'mcp', 'bridge.mjs');
const FIXTURE_REL = 'mcp/fixtures/fake-mcp-server.mjs';
const FIXTURE_ABS = path.join(REPO_ROOT, 'mcp', 'fixtures', 'fake-mcp-server.mjs');
const VERIFY_SCRIPT = path.join(REPO_ROOT, 'src', 'scripts', 'verify-mcp-live.ts');
const MIN_ACCOUNT = 'fixture-admin@swarm.invalid';

const SERVER_INFO = { name: 'luminila-mcp', version: '1.0.0' };
const CAPABILITIES = { tools: { listChanged: false } };
const SUPPORTED = [...SUPPORTED_VERSIONS];
const TRUNCATION_MARKER = '\n\u2026[truncated]';
const OMIT_SUFFIX = ' [structured data omitted: too large]';

const READ_DESC: McpToolDescriptor = {
    name: 'get_store_overview',
    title: 'Store overview',
    description: 'Fixture read tool.',
    inputSchema: {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        type: 'object',
        properties: { days: { type: 'integer', minimum: 1, maximum: 365 } },
        additionalProperties: false,
    },
    annotations: {
        title: 'Store overview',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
    },
};

const WRITE_DESC: McpToolDescriptor = {
    name: 'create_customer',
    title: 'Create customer',
    description: 'Fixture write tool.',
    inputSchema: {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        type: 'object',
        properties: { name: { type: 'string' } },
        required: ['name'],
        additionalProperties: false,
    },
    annotations: {
        title: 'Create customer',
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
    },
};

const ERR_INVALID_PARAMS = {
    code: -32602,
    message: 'Invalid params.',
    data: { code: 'INVALID_PARAMS' },
};
const ERR_INVALID_REQUEST = {
    code: -32600,
    message: 'Invalid Request.',
    data: { code: 'INVALID_REQUEST' },
};
const ERR_METHOD_NOT_FOUND = {
    code: -32601,
    message: 'Method not found.',
    data: { code: 'METHOD_NOT_FOUND' },
};
const ERR_MESSAGE_TOO_LARGE = {
    code: -32600,
    message: 'Message too large.',
    data: { code: 'MESSAGE_TOO_LARGE', maxBytes: MAX_LINE_BYTES },
};
const ERR_MISSING_VERSION = {
    code: -32602,
    message: 'Protocol version metadata is required.',
    data: { code: 'MISSING_PROTOCOL_VERSION', supportedVersions: SUPPORTED },
};
const ERR_UNSUPPORTED_VERSION = {
    code: -32602,
    message: 'Unsupported protocol version.',
    data: { code: 'UNSUPPORTED_PROTOCOL_VERSION', supportedVersions: SUPPORTED },
};
const ERR_INTERNAL = { code: -32603, message: 'Internal error.', data: { code: 'INTERNAL_ERROR' } };

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface RunResult {
    code: number | null;
    signal: NodeJS.Signals | null;
    stdout: string;
    stderr: string;
}

interface RunOptions {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    input?: string;
    timeoutMs?: number;
}

function runProcess(command: string, args: string[], options: RunOptions = {}): Promise<RunResult> {
    return new Promise<RunResult>((resolve, reject) => {
        const child = spawn(command, args, {
            cwd: options.cwd ?? REPO_ROOT,
            env: options.env ?? process.env,
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
        });
        let stdout = '';
        let stderr = '';
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (chunk: string) => {
            stdout += chunk;
        });
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', (chunk: string) => {
            stderr += chunk;
        });
        const timer = setTimeout(() => {
            child.kill();
            reject(new Error(`process timed out: ${command} ${args.join(' ')}`));
        }, options.timeoutMs ?? 90000);
        child.on('error', (error) => {
            clearTimeout(timer);
            reject(error);
        });
        child.on('close', (code, signal) => {
            clearTimeout(timer);
            resolve({ code, signal, stdout, stderr });
        });
        child.stdin.on('error', () => {
            // EPIPE when the child exits before reading stdin is surfaced through close.
        });
        if (options.input !== undefined) child.stdin.write(options.input);
        child.stdin.end();
    });
}

const SCRUB_ENV =
    /^(FAKE_MCP_(MODE|LOG|STDERR)|LUMINILA_MCP_.*|PB_URL|NEXT_PUBLIC_POCKETBASE_URL|ACCOUNT_EMAIL|NEXT_PUBLIC_ACCOUNT_EMAIL|POCKETBASE_SUPERUSER_(EMAIL|PASSWORD)|PB_SUPERUSER_(EMAIL|PASSWORD)|PB_ADMIN_(EMAIL|PASSWORD)|PB_URL|JWT_SECRET|CUSTOMER_SESSION_SECRET|API_TOKEN|OPENAI_COMPAT_API_KEY|POCKETBASE_URL)$/;

function cleanEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const key of Object.keys(env)) {
        if (SCRUB_ENV.test(key)) delete env[key];
    }
    for (const [key, value] of Object.entries(overrides)) {
        if (value === undefined) delete env[key];
        else env[key] = value;
    }
    return env;
}

function minimalLauncherEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
    return cleanEnv({
        ACCOUNT_EMAIL: MIN_ACCOUNT,
        LUMINILA_MCP_PROFILE: 'analyst',
        LUMINILA_MCP_ENABLE_WRITES: '0',
        ...extra,
    });
}

function runLauncher(
    env: NodeJS.ProcessEnv,
    input: string,
    args: string[] = []
): Promise<RunResult> {
    return runProcess(process.execPath, [LAUNCHER, ...args], {
        cwd: REPO_ROOT,
        env,
        input,
        timeoutMs: 90000,
    });
}

function runBridge(
    args: string[],
    options: { env?: Record<string, string | undefined>; stdin?: string; cwd?: string } = {}
): Promise<RunResult> {
    return runProcess(process.execPath, [BRIDGE_MJS, ...args], {
        cwd: options.cwd ?? REPO_ROOT,
        env: cleanEnv(options.env ?? {}),
        input: options.stdin,
        timeoutMs: 90000,
    });
}

function requestLine(id: string | number, method: string, params?: unknown): string {
    const message: Record<string, unknown> = { jsonrpc: '2.0', id, method };
    if (params !== undefined) message.params = params;
    return JSON.stringify(message);
}

function meta(version: string, capabilities: unknown = {}): { _meta: Record<string, unknown> } {
    return {
        _meta: {
            'io.modelcontextprotocol/protocolVersion': version,
            'io.modelcontextprotocol/clientCapabilities': capabilities,
        },
    };
}

function makeFakeBackend(
    options: {
        tools?: McpToolDescriptor[];
        listTools?: () => unknown;
        callTool?: (name: unknown, args: unknown) => unknown;
    } = {}
): { backend: McpBackend; calls: Array<{ name: unknown; args: unknown }>; listCalls: () => number } {
    const calls: Array<{ name: unknown; args: unknown }> = [];
    let listCalls = 0;
    const backend: McpBackend = {
        listTools: () => {
            listCalls += 1;
            if (options.listTools) return options.listTools() as McpToolDescriptor[];
            return options.tools ?? [READ_DESC, WRITE_DESC];
        },
        callTool: async (name: unknown, args: unknown): Promise<ToolCallOutcome> => {
            calls.push({ name, args });
            if (options.callTool) return (await options.callTool(name, args)) as ToolCallOutcome;
            return {
                kind: 'result',
                text: `ok:${String(name)}`,
                structured: { summary: `ok:${String(name)}`, data: { name, args } },
                isError: false,
            };
        },
    };
    return { backend, calls, listCalls: () => listCalls };
}

function makeHandler(backend: McpBackend, timeoutMs = 300) {
    return createMcpHandler({ backend, serverInfo: SERVER_INFO, timeoutMs });
}

async function rpc(
    handler: ReturnType<typeof createMcpHandler>,
    id: string | number,
    method: string,
    params?: unknown
): Promise<Record<string, unknown>> {
    const raw = await handler.handleLine(requestLine(id, method, params));
    assert.ok(raw !== null, `expected a response line for ${method}`);
    assert.ok(!raw.includes('\n'), 'protocol response must be a single line');
    return JSON.parse(raw) as Record<string, unknown>;
}

function makeConfig(overrides: Partial<McpConfig> = {}): McpConfig {
    return {
        profile: 'analyst',
        writesEnabled: false,
        accountEmail: 'fixture-admin@swarm.invalid',
        actor: 'mcp-client',
        timeoutMs: 15000,
        secretValues: [],
        ...overrides,
    };
}

function expectConfigError(env: NodeJS.ProcessEnv, code: string): void {
    let caught: unknown;
    try {
        resolveMcpConfig(env);
    } catch (error) {
        caught = error;
    }
    assert.ok(caught instanceof McpConfigError, `expected McpConfigError ${code}`);
    assert.equal((caught as McpConfigError).name, 'McpConfigError');
    assert.equal((caught as McpConfigError).code, code);
}

function expectValidateError(
    result: ReturnType<typeof validateToolCall>,
    code: string,
    message: string,
    data: Record<string, unknown> = {}
): void {
    assert.equal(result.ok, false, `expected rejection ${code}`);
    if (result.ok) return;
    assert.deepEqual(result.error, { code: -32602, message, data: { code, ...data } });
}

function singleJsonLine(stdout: string): Record<string, unknown> {
    const lines = stdout.split(/\r?\n/).filter((line) => line.trim() !== '');
    assert.equal(lines.length, 1, `expected exactly one stdout line, got ${JSON.stringify(stdout)}`);
    const parsed: unknown = JSON.parse(lines[0]);
    assert.ok(typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed));
    return parsed as Record<string, unknown>;
}

function parseStdoutMessages(stdout: string): Array<Record<string, unknown>> {
    return stdout
        .split(/\r?\n/)
        .filter((line) => line.trim() !== '')
        .map((line) => JSON.parse(line) as Record<string, unknown>);
}

interface LogEntry {
    request: Record<string, unknown>;
    response: Record<string, unknown> | null;
}

function readLog(file: string): LogEntry[] {
    if (!existsSync(file)) return [];
    return readFileSync(file, 'utf8')
        .split(/\r?\n/)
        .filter((line) => line.trim() !== '')
        .map((line) => JSON.parse(line) as LogEntry);
}

function waitUntilOutput(
    getOutput: () => string,
    predicate: (output: string) => boolean,
    timeoutMs = 45000
): Promise<void> {
    return new Promise<void>((resolve, reject) => {
        const started = Date.now();
        const tick = (): void => {
            const output = getOutput();
            if (predicate(output)) {
                resolve();
                return;
            }
            if (Date.now() - started > timeoutMs) {
                reject(new Error(`timed out waiting for output; got ${JSON.stringify(output.slice(0, 500))}`));
                return;
            }
            setTimeout(tick, 20);
        };
        tick();
    });
}

function makeTempDir(prefix = 'luminila-swarm-b-'): string {
    return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeTenantClient(handlers: Record<string, (method: string, payload: Record<string, unknown>) => unknown> = {}) {
    const calls: Array<{ collection: string; method: string; payload: Record<string, unknown> }> = [];
    const client = {
        authStore: { isValid: true },
        collection: (collectionName: string) => ({
            getList: async (page: unknown, limit: unknown, options: Record<string, unknown> = {}) => {
                const payload = { ...options, page, limit };
                calls.push({ collection: collectionName, method: 'getList', payload });
                const handler = handlers[collectionName];
                return handler ? handler('getList', payload) : { items: [] };
            },
            getFirstListItem: async (filter: string, options: Record<string, unknown> = {}) => {
                const payload = { ...options, filter };
                calls.push({ collection: collectionName, method: 'getFirstListItem', payload });
                const handler = handlers[collectionName];
                if (handler) return handler('getFirstListItem', payload);
                const error = new Error('not found') as Error & { status?: number };
                error.status = 404;
                throw error;
            },
            getOne: async (id: string, options: Record<string, unknown> = {}) => {
                const payload = { ...options, id };
                calls.push({ collection: collectionName, method: 'getOne', payload });
                const handler = handlers[collectionName];
                if (handler) return handler('getOne', payload);
                const error = new Error('not found') as Error & { status?: number };
                error.status = 404;
                throw error;
            },
            create: async (body: unknown) => {
                const payload = { body };
                calls.push({ collection: collectionName, method: 'create', payload });
                const handler = handlers[collectionName];
                if (!handler) throw new Error(`no create handler for ${collectionName}`);
                return handler('create', payload);
            },
            update: async (id: string, body: unknown) => {
                const payload = { id, body };
                calls.push({ collection: collectionName, method: 'update', payload });
                const handler = handlers[collectionName];
                if (!handler) throw new Error(`no update handler for ${collectionName}`);
                return handler('update', payload);
            },
        }),
    };
    return { client, calls };
}

// ---------------------------------------------------------------------------
// AC1 — framing, notifications, byte-accurate line cap
// ---------------------------------------------------------------------------

test('swarm-b: framing edges — ids, invalid shapes, notifications, UTF-8 byte cap', async () => {
    assert.equal(MAX_LINE_BYTES, 1_048_576);
    assert.equal(PRIMARY_VERSION, '2026-07-28');
    assert.deepEqual(SUPPORTED, ['2026-07-28', '2025-11-25', '2025-06-18', '2024-11-05']);

    const { backend, calls } = makeFakeBackend();
    const handler = makeHandler(backend);

    // String and numeric ids (including falsy 0 / empty string) are echoed exactly.
    for (const id of [0, -3, '', 'req-7']) {
        const raw = await handler.handleLine(JSON.stringify({ jsonrpc: '2.0', id, method: 'ping' }));
        assert.equal(raw, JSON.stringify({ jsonrpc: '2.0', id, result: {} }), `id ${JSON.stringify(id)}`);
    }

    // Invalid request with a valid id keeps that id; invalid ids collapse to null.
    const badJsonrpcWithId = JSON.parse(
        (await handler.handleLine('{"jsonrpc":"1.0","id":0,"method":"ping"}')) as string
    );
    assert.equal(badJsonrpcWithId.id, 0);
    assert.deepEqual(badJsonrpcWithId.error, ERR_INVALID_REQUEST);
    for (const badId of [false, [], {}]) {
        const response = JSON.parse(
            (await handler.handleLine(JSON.stringify({ jsonrpc: '2.0', id: badId, method: 'ping' }))) as string
        );
        assert.equal(response.id, null);
        assert.deepEqual(response.error, ERR_INVALID_REQUEST);
    }

    // Structurally invalid id-less messages are invalid requests, not silent.
    for (const raw of [
        '{"jsonrpc":"1.0","method":"notifications/initialized"}',
        '{"jsonrpc":"2.0"}',
        '{"jsonrpc":"2.0","method":""}',
        '{"jsonrpc":"2.0","method":5}',
    ]) {
        const response = JSON.parse((await handler.handleLine(raw)) as string);
        assert.equal(response.id, null);
        assert.deepEqual(response.error, ERR_INVALID_REQUEST, raw);
    }

    // Structurally valid id-less messages are always silent, even with odd params.
    for (const raw of [
        '{"jsonrpc":"2.0","method":"tools/list","params":"bad"}',
        '{"jsonrpc":"2.0","method":"tools/call","params":[]}',
        '{"jsonrpc":"2.0","method":"unknown/x","params":5}',
        '{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":1}}',
        '{"jsonrpc":"2.0","method":"notifications/initialized"}',
    ]) {
        assert.equal(await handler.handleLine(raw), null, raw);
    }

    // A notifications/* method with a falsy but valid id 0 still returns -32601.
    const notifId0 = JSON.parse(
        (await handler.handleLine('{"jsonrpc":"2.0","id":0,"method":"notifications/initialized"}')) as string
    );
    assert.deepEqual(notifId0, { jsonrpc: '2.0', id: 0, error: ERR_METHOD_NOT_FOUND });
    const cancelledWithId = JSON.parse(
        (await handler.handleLine('{"jsonrpc":"2.0","id":9,"method":"notifications/cancelled","params":{}}')) as string
    );
    assert.deepEqual(cancelledWithId, { jsonrpc: '2.0', id: 9, error: ERR_METHOD_NOT_FOUND });

    // Method matching is exact: whitespace/prefix variants are unknown methods.
    for (const [index, method] of [' ', 'tools/list ', ' Tools/list', 'ping\n'].entries()) {
        const raw = await handler.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 40 + index, method }));
        const response = JSON.parse(raw as string);
        assert.equal(response.id, 40 + index);
        assert.deepEqual(response.error, ERR_METHOD_NOT_FOUND, JSON.stringify(method));
    }

    // Defensive handleLine guard for non-string values.
    assert.equal(await handler.handleLine(undefined as unknown as string), null);
    assert.equal(await handler.handleLine(null as unknown as string), null);
    assert.equal(await handler.handleLine(42 as unknown as string), null);

    // Byte-accurate cap: multi-byte UTF-8 line of exactly MAX_LINE_BYTES is
    // accepted even though its JS string length is below the cap.
    const skeleton = requestLine(77, 'ping', { pad: '' });
    const remaining = MAX_LINE_BYTES - Buffer.byteLength(skeleton, 'utf8');
    assert.ok(remaining > 1);
    const pad = '\u00e9'.repeat(Math.floor(remaining / 2)) + (remaining % 2 === 1 ? 'a' : '');
    const exactLine = requestLine(77, 'ping', { pad });
    assert.equal(Buffer.byteLength(exactLine, 'utf8'), MAX_LINE_BYTES);
    assert.ok(exactLine.length < MAX_LINE_BYTES, 'expected fewer UTF-16 units than UTF-8 bytes');

    const exactResponse = JSON.parse((await handler.handleLine(exactLine)) as string);
    assert.deepEqual(exactResponse, { jsonrpc: '2.0', id: 77, result: {} });

    const exactCrlf = JSON.parse((await handler.handleLine(`${exactLine}\r`)) as string);
    assert.deepEqual(exactCrlf, { jsonrpc: '2.0', id: 77, result: {} });

    const overRaw = (await handler.handleLine(`${exactLine}a`)) as string;
    assert.ok(!overRaw.includes('\n'));
    const overResponse = JSON.parse(overRaw);
    assert.deepEqual(overResponse, {
        jsonrpc: '2.0',
        id: null,
        error: ERR_MESSAGE_TOO_LARGE,
    });

    assert.equal(calls.length, 0, 'id-less and ping messages must not reach the backend');
});

// ---------------------------------------------------------------------------
// AC1 — handshake transitions and metadata contract
// ---------------------------------------------------------------------------

test('swarm-b: version handshake transitions and _meta contract edges', async () => {
    const { backend } = makeFakeBackend();
    const h = makeHandler(backend);

    // Non-string initialize protocolVersion values are all INVALID_PARAMS.
    for (const [index, value] of [null, true, [], { v: 1 }].entries()) {
        const response = await rpc(h, `bad-init-${index}`, 'initialize', { protocolVersion: value });
        assert.deepEqual(response.error, ERR_INVALID_PARAMS, JSON.stringify(value));
    }

    // Malformed _meta is rejected on every method, even methods that require no version.
    for (const [index, method] of ['initialize', 'ping', 'server/discover'].entries()) {
        const response = await rpc(h, `bad-meta-${index}`, method, { _meta: 'not-an-object' });
        assert.deepEqual(response.error, ERR_INVALID_PARAMS, method);
    }
    const reservedNonStringOnInitialize = await rpc(h, 'bad-meta-init', 'initialize', {
        _meta: { protocolVersion: 123 },
    });
    assert.deepEqual(reservedNonStringOnInitialize.error, ERR_INVALID_PARAMS);

    // initialize 2025-06-18 -> handshake 2025-06-18; _meta downgrade is request-scoped.
    const init2025_06 = await rpc(h, 'init-1', 'initialize', { protocolVersion: '2025-06-18' });
    assert.deepEqual(init2025_06.result, {
        protocolVersion: '2025-06-18',
        capabilities: CAPABILITIES,
        serverInfo: SERVER_INFO,
    });
    assert.ok(!('resultType' in (init2025_06.result as Record<string, unknown>)));

    const listLegacy = await rpc(h, 'list-1', 'tools/list', {});
    const legacyResult = listLegacy.result as { tools: Array<Record<string, unknown>>; resultType?: string };
    assert.equal(legacyResult.tools.length, 2);
    assert.deepEqual(Object.keys(legacyResult.tools[0]), ['name', 'title', 'description', 'inputSchema', 'annotations']);
    assert.ok(!('resultType' in legacyResult));

    const listDowngraded = await rpc(h, 'list-2', 'tools/list', {
        _meta: { 'io.modelcontextprotocol/protocolVersion': '2024-11-05' },
    });
    const downgradedResult = listDowngraded.result as { tools: Array<Record<string, unknown>>; resultType?: string };
    assert.deepEqual(Object.keys(downgradedResult.tools[0]), ['name', 'description', 'inputSchema']);
    assert.ok(!('resultType' in downgradedResult));

    const listLegacyAgain = await rpc(h, 'list-3', 'tools/list', {});
    const legacyAgain = listLegacyAgain.result as { tools: Array<Record<string, unknown>>; resultType?: string };
    assert.deepEqual(Object.keys(legacyAgain.tools[0]), ['name', 'title', 'description', 'inputSchema', 'annotations']);
    assert.ok(!('resultType' in legacyAgain));

    // A second initialize with missing/unsupported string resets handshake to primary.
    const reinitMissing = await rpc(h, 'init-2', 'initialize', {});
    assert.deepEqual(reinitMissing.result, {
        protocolVersion: '2026-07-28',
        capabilities: CAPABILITIES,
        serverInfo: SERVER_INFO,
        resultType: 'complete',
    });
    const list2026 = await rpc(h, 'list-4', 'tools/list', {});
    const result2026 = list2026.result as { tools: Array<Record<string, unknown>>; resultType?: string };
    assert.equal(result2026.resultType, 'complete');
    assert.ok('annotations' in result2026.tools[0]);

    const reinitUnsupported = await rpc(h, 'init-3', 'initialize', { protocolVersion: '2099-01-01' });
    assert.equal((reinitUnsupported.result as Record<string, unknown>).protocolVersion, '2026-07-28');
    assert.equal((reinitUnsupported.result as Record<string, unknown>).resultType, 'complete');

    const reinit2024 = await rpc(h, 'init-4', 'initialize', { protocolVersion: '2024-11-05' });
    assert.ok(!('resultType' in (reinit2024.result as Record<string, unknown>)));
    const list2024 = await rpc(h, 'list-5', 'tools/list', {});
    const result2024 = list2024.result as { tools: Array<Record<string, unknown>>; resultType?: string };
    assert.deepEqual(Object.keys(result2024.tools[0]), ['name', 'description', 'inputSchema']);
    assert.ok(!('resultType' in result2024));

    // tools/call projection downgrade via _meta while handshake remains 2025-11-25.
    const h2 = makeHandler(backend);
    await rpc(h2, 'i', 'initialize', { protocolVersion: '2025-11-25' });
    const callDowngraded = await rpc(h2, 1, 'tools/call', {
        name: 'get_store_overview',
        arguments: {},
        _meta: { 'io.modelcontextprotocol/protocolVersion': '2024-11-05' },
    });
    assert.deepEqual(callDowngraded.result, {
        content: [{ type: 'text', text: okText('get_store_overview') }],
        isError: false,
    });
    const callHandshake = await rpc(h2, 2, 'tools/call', { name: 'get_store_overview', arguments: {} });
    const callResult = callHandshake.result as Record<string, unknown>;
    assert.equal(callResult.isError, false);
    assert.ok('structuredContent' in callResult);
    assert.ok(!('resultType' in callResult));

    // Fresh handler metadata edges.
    const fresh = makeHandler(backend);
    const unsupportedTrailingSpace = await rpc(fresh, 1, 'tools/list', meta('2026-07-28 '));
    assert.deepEqual(unsupportedTrailingSpace.error, ERR_UNSUPPORTED_VERSION);
    const unsupportedLegacyCall = await rpc(fresh, 2, 'tools/call', {
        name: 'get_store_overview',
        arguments: {},
        _meta: { protocolVersion: '2099-01-01' },
    });
    assert.deepEqual(unsupportedLegacyCall.error, ERR_UNSUPPORTED_VERSION);
    const emptyMeta = await rpc(fresh, 3, 'tools/list', { _meta: {} });
    assert.deepEqual(emptyMeta.error, ERR_MISSING_VERSION);
    const capsWithoutVersion = await rpc(fresh, 4, 'tools/list', {
        _meta: { 'io.modelcontextprotocol/clientCapabilities': {} },
    });
    assert.deepEqual(capsWithoutVersion.error, ERR_MISSING_VERSION);

    // Namespaced clientCapabilities win over the legacy key in both directions.
    const nsCapsValidLegacyCapsMalformed = await rpc(fresh, 41, 'tools/list', {
        _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientCapabilities': {},
            clientCapabilities: 'BAD',
        },
    });
    assert.equal((nsCapsValidLegacyCapsMalformed.result as Record<string, unknown>).resultType, 'complete');
    const nsCapsMalformedLegacyCapsValid = await rpc(fresh, 42, 'tools/list', {
        _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientCapabilities': 'BAD',
            clientCapabilities: {},
        },
    });
    assert.deepEqual(nsCapsMalformedLegacyCapsValid.error, ERR_INVALID_PARAMS);
    const legacyCapsMalformedOnly = await rpc(fresh, 43, 'tools/list', {
        _meta: { 'io.modelcontextprotocol/protocolVersion': '2025-11-25', clientCapabilities: [] },
    });
    assert.deepEqual(legacyCapsMalformedOnly.error, ERR_INVALID_PARAMS);
    const nestedCaps = await rpc(fresh, 5, 'tools/list', meta('2026-07-28', { roots: { listChanged: true }, sampling: null, nested: [1, 'x'] }));
    assert.equal((nestedCaps.result as Record<string, unknown>).resultType, 'complete');

    // Handshake version satisfies an empty _meta version slot.
    const h3 = makeHandler(backend);
    await rpc(h3, 'init', 'initialize', { protocolVersion: '2025-11-25' });
    const emptyMetaWithHandshake = await rpc(h3, 2, 'tools/list', { _meta: {} });
    assert.equal((emptyMetaWithHandshake.result as { tools: unknown[] }).tools.length, 2);

    // server/discover and ping ignore unsupported version strings (never require them).
    const discover = await rpc(fresh, 6, 'server/discover', meta('2099-01-01'));
    assert.deepEqual(discover.result, {
        protocolVersion: '2026-07-28',
        supportedVersions: SUPPORTED,
        capabilities: CAPABILITIES,
        serverInfo: SERVER_INFO,
        resultType: 'complete',
    });
    const ping = await rpc(fresh, 7, 'ping', meta('2099-01-01'));
    assert.deepEqual(ping.result, {});
    const pingMalformedMeta = await rpc(fresh, 8, 'ping', { _meta: [] });
    assert.deepEqual(pingMalformedMeta.error, ERR_INVALID_PARAMS);
});

function okText(name: string): string {
    return `ok:${name}`;
}

// ---------------------------------------------------------------------------
// AC1/AC6 — result projection edges and backend failure mapping
// ---------------------------------------------------------------------------

test('swarm-b: tool result projection and backend failure mapping edges', async () => {
    const resultWithoutData: ToolCallOutcome = {
        kind: 'result',
        text: 'text-only',
        structured: { summary: 'only-summary' },
        isError: false,
    };
    const backendNoData: McpBackend = {
        listTools: () => [READ_DESC],
        callTool: async () => resultWithoutData,
    };

    const h2026 = makeHandler(backendNoData);
    const r2026 = await rpc(h2026, 1, 'tools/call', { name: 'get_store_overview', arguments: {}, ...meta('2026-07-28') });
    assert.deepEqual(r2026.result, {
        content: [{ type: 'text', text: 'text-only' }],
        isError: false,
        resultType: 'complete',
    });
    for (const version of ['2025-11-25', '2025-06-18', '2024-11-05']) {
        const response = await rpc(makeHandler(backendNoData), 2, 'tools/call', {
            name: 'get_store_overview',
            arguments: {},
            ...meta(version),
        });
        assert.deepEqual(
            response.result,
            { content: [{ type: 'text', text: 'text-only' }], isError: false },
            version
        );
    }

    // isError results never carry structuredContent, for both 2025 versions.
    const errorOutcome: ToolCallOutcome = {
        kind: 'result',
        text: 'Tool execution failed.',
        structured: { summary: 'ignored', data: { leak: true } },
        isError: true,
    };
    for (const version of ['2025-11-25', '2025-06-18']) {
        const backend: McpBackend = { listTools: () => [READ_DESC], callTool: async () => errorOutcome };
        const response = await rpc(makeHandler(backend), 3, 'tools/call', {
            name: 'get_store_overview',
            arguments: {},
            ...meta(version),
        });
        assert.deepEqual(
            response.result,
            { content: [{ type: 'text', text: 'Tool execution failed.' }], isError: true },
            version
        );
    }

    // Synchronous callTool throw (not just async rejection) maps to isError + alive ping.
    const syncThrowBackend: McpBackend = {
        listTools: () => [READ_DESC],
        callTool: (() => {
            throw new Error('sync boom at C:/secret/file.ts:12');
        }) as unknown as McpBackend['callTool'],
    };
    const syncHandler = makeHandler(syncThrowBackend);
    const syncResponse = await rpc(syncHandler, 4, 'tools/call', {
        name: 'get_store_overview',
        arguments: {},
        ...meta('2026-07-28'),
    });
    assert.deepEqual(syncResponse.result, {
        content: [{ type: 'text', text: 'Tool execution failed.' }],
        isError: true,
        resultType: 'complete',
    });
    assert.ok(!JSON.stringify(syncResponse).includes('secret'));
    assert.ok(!JSON.stringify(syncResponse).includes(' at '));
    assert.deepEqual((await rpc(syncHandler, 5, 'ping')).result, {});

    // Non-array or invalid listTools results map to -32603 while ping stays alive.
    for (const value of [null, {}, '[]', 42, [null]]) {
        const backend: McpBackend = {
            listTools: () => value as unknown as McpToolDescriptor[],
            callTool: async () => ({ kind: 'result', text: 'x', isError: false }),
        };
        const handler = makeHandler(backend);
        const response = await rpc(handler, 6, 'tools/list', meta('2026-07-28'));
        assert.deepEqual(response.error, ERR_INTERNAL, `listTools value ${JSON.stringify(value)}`);
        assert.ok(!('result' in response));
        assert.deepEqual((await rpc(handler, 7, 'ping')).result, {});
    }

    // Invalid callTool outcomes map to -32603.
    for (const value of [null, undefined, { kind: 'mystery' }]) {
        const backend: McpBackend = {
            listTools: () => [READ_DESC],
            callTool: async () => value as unknown as ToolCallOutcome,
        };
        const handler = makeHandler(backend);
        const response = await rpc(handler, 8, 'tools/call', {
            name: 'get_store_overview',
            arguments: {},
            ...meta('2026-07-28'),
        });
        assert.deepEqual(response.error, ERR_INTERNAL, `callTool outcome ${JSON.stringify(value)}`);
        assert.deepEqual((await rpc(handler, 9, 'ping')).result, {});
    }

    // Backend rpc-error payloads pass through unchanged (including nested data).
    const structuredIssueError = {
        code: -32602,
        message: 'Invalid arguments.',
        data: { code: 'INVALID_ARGUMENTS', issues: [{ path: 'days', message: 'bad' }] },
    };
    const rpcErrorBackend: McpBackend = {
        listTools: () => [READ_DESC],
        callTool: async () => ({ kind: 'rpc-error', error: structuredIssueError }),
    };
    const passthrough = await rpc(makeHandler(rpcErrorBackend), 10, 'tools/call', {
        name: 'get_store_overview',
        arguments: {},
        ...meta('2026-07-28'),
    });
    assert.equal(passthrough.id, 10);
    assert.deepEqual(passthrough.error, structuredIssueError);

    // timeoutMs 0 times out a hanging call; a late resolve is ignored and ping stays alive.
    const hanging: McpBackend = {
        listTools: () => [READ_DESC],
        callTool: () => new Promise<ToolCallOutcome>(() => {}),
    };
    const zeroTimeout = makeHandler(hanging, 0);
    const timedOut = await rpc(zeroTimeout, 11, 'tools/call', {
        name: 'get_store_overview',
        arguments: {},
        ...meta('2026-07-28'),
    });
    assert.deepEqual(timedOut.result, {
        content: [{ type: 'text', text: 'Tool execution timed out.' }],
        isError: true,
        resultType: 'complete',
    });
    assert.deepEqual((await rpc(zeroTimeout, 12, 'ping')).result, {});

    const lateResolve: McpBackend = {
        listTools: () => [READ_DESC],
        callTool: () =>
            new Promise<ToolCallOutcome>((resolve) => {
                setTimeout(
                    () =>
                        resolve({
                            kind: 'result',
                            text: 'late-finish',
                            structured: { summary: 'late-finish', data: { ok: true } },
                            isError: false,
                        }),
                    80
                );
            }),
    };
    const lateHandler = makeHandler(lateResolve, 20);
    const lateTimedOut = await rpc(lateHandler, 13, 'tools/call', {
        name: 'get_store_overview',
        arguments: {},
        ...meta('2025-11-25'),
    });
    assert.deepEqual(lateTimedOut.result, {
        content: [{ type: 'text', text: 'Tool execution timed out.' }],
        isError: true,
    });
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.deepEqual((await rpc(lateHandler, 14, 'ping')).result, {});
});

// ---------------------------------------------------------------------------
// AC2 — catalog and schema contract invariants
// ---------------------------------------------------------------------------

function schemaRefPaths(value: unknown, trail = '$'): string[] {
    if (Array.isArray(value)) {
        return value.flatMap((item, index) => schemaRefPaths(item, `${trail}[${index}]`));
    }
    if (typeof value !== 'object' || value === null) return [];
    const found: string[] = [];
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
        if (key === '$ref') found.push(`${trail}.$ref`);
        found.push(...schemaRefPaths(child, `${trail}.${key}`));
    }
    return found;
}

test('swarm-b: catalog contract invariants — schema recursion, confirm copy, matrix', async () => {
    const expectedRead = toolsForProfile(getHarnessProfile('operator'))
        .filter((tool) => tool.kind === 'read')
        .map((tool) => tool.name);
    assert.equal(expectedRead.length, 10);
    assert.deepEqual([...expectedRead].sort(), [
        'get_expenses_summary',
        'get_low_stock',
        'get_order',
        'get_record_details',
        'get_sales_report',
        'get_store_overview',
        'list_invoices',
        'list_orders',
        'search_customers',
        'search_products',
    ]);

    for (const [profile, writesEnabled, expectedCount] of [
        ['analyst', false, 10],
        ['analyst', true, 10],
        ['operator', false, 10],
        ['operator', true, 12],
    ] as Array<['analyst' | 'operator', boolean, number]>) {
        const visible = selectVisibleTools(profile, writesEnabled);
        const descriptors = listToolDescriptors(profile, writesEnabled);
        assert.equal(visible.length, expectedCount, `${profile}/${writesEnabled}`);
        assert.deepEqual(
            descriptors.map((descriptor) => descriptor.name),
            visible.map((tool) => tool.name)
        );
        for (const [index, tool] of visible.entries()) {
            assert.equal(tool.kind, index < 10 ? 'read' : 'write');
        }
        for (const descriptor of descriptors) {
            assert.deepEqual(Object.keys(descriptor).sort(), [
                'annotations',
                'description',
                'inputSchema',
                'name',
                'title',
            ]);
            assert.ok(!('resultType' in descriptor));
            assert.equal(descriptor.title, findTool(descriptor.name)?.title);
            assert.deepEqual(Object.keys(descriptor.annotations), [
                'title',
                'readOnlyHint',
                'destructiveHint',
                'idempotentHint',
                'openWorldHint',
            ]);
        }
    }

    // Registry base schemas (write tools) are never mutated by descriptor building.
    for (const toolName of ['create_customer', 'add_order_note']) {
        const tool = findTool(toolName);
        assert.ok(tool);
        const before = JSON.stringify(z.toJSONSchema(tool!.input));
        const base = z.toJSONSchema(tool!.input) as Record<string, unknown>;
        assert.ok(!('confirm' in ((base.properties as Record<string, unknown>) ?? {})));
        for (const state of [
            ['analyst', false],
            ['operator', true],
        ] as Array<['analyst' | 'operator', boolean]>) {
            listToolDescriptors(state[0], state[1]);
        }
        assert.equal(JSON.stringify(z.toJSONSchema(tool!.input)), before, toolName);
    }

    const full = listToolDescriptors('operator', true);
    assert.equal(full.length, 12);
    for (const descriptor of full) {
        const schema = descriptor.inputSchema as {
            $schema?: string;
            type?: string;
            additionalProperties?: boolean;
            properties?: Record<string, Record<string, unknown>>;
            required?: unknown[];
        };
        assert.equal(schema.$schema, 'https://json-schema.org/draft/2020-12/schema');
        assert.equal(schema.type, 'object');
        assert.equal(schema.additionalProperties, false);
        const refs = schemaRefPaths(schema);
        assert.deepEqual(refs, [], `${descriptor.name} remote/local $ref forbidden`);
        const serialized = JSON.stringify(schema);
        assert.ok(serialized.length < 20000, `${descriptor.name} schema size ${serialized.length}`);
        // No URL other than the root $schema URI appears anywhere in a schema.
        const urls = serialized.match(/https?:\/\/[^"\\]+/g) ?? [];
        for (const url of urls) {
            assert.equal(url, 'https://json-schema.org/draft/2020-12/schema', descriptor.name);
        }
        const required = Array.isArray(schema.required) ? (schema.required as string[]) : [];
        assert.equal(new Set(required).size, required.length, `${descriptor.name} duplicate required`);
        const propertyNames = Object.keys(schema.properties ?? {});
        for (const key of required) {
            assert.ok(propertyNames.includes(key), `${descriptor.name} required ${key} not in properties`);
        }
        const isWrite = descriptor.name === 'create_customer' || descriptor.name === 'add_order_note';
        const confirm = schema.properties?.confirm;
        if (isWrite) {
            assert.deepEqual(confirm, {
                type: 'boolean',
                const: true,
                description: 'Must be true to confirm this write.',
            });
            assert.equal(required.filter((key) => key === 'confirm').length, 1);
        } else {
            assert.equal(confirm, undefined);
        }
    }

    // Registry schema boundary values surfaced in the catalog.
    const byName = new Map(full.map((descriptor) => [descriptor.name, descriptor.inputSchema as {
        properties?: Record<string, Record<string, unknown>>;
        required?: string[];
    }]));
    const overview = byName.get('get_store_overview')!;
    assert.deepEqual(overview.properties?.days, {
        default: 7,
        description: 'Rolling window in days for the revenue summary. Default 7.',
        type: 'integer',
        minimum: 1,
        maximum: 365,
    });
    assert.deepEqual(overview.required, ['days']);
    const products = byName.get('search_products')!;
    assert.equal(products.properties?.query?.maxLength, 120);
    assert.deepEqual(products.properties?.limit, {
        default: 10,
        type: 'integer',
        minimum: 1,
        maximum: 25,
    });
    const lowStock = byName.get('get_low_stock')!;
    assert.equal(lowStock.properties?.threshold?.minimum, 1);
    assert.equal(lowStock.properties?.threshold?.maximum, 100);
    const record = byName.get('get_record_details')!;
    assert.deepEqual(record.properties?.collection?.enum, ['products', 'product_variants']);
    assert.deepEqual(record.required, ['collection', 'id']);

    // 2024-11-05 projection drops title/annotations but keeps the confirm schema.
    const backend: McpBackend = {
        listTools: () => full,
        callTool: async () => ({ kind: 'result', text: 'ok', isError: false }),
    };
    const handler2024 = makeHandler(backend);
    const response2024 = await rpc(handler2024, 'l2024', 'tools/list', meta('2024-11-05'));
    const result2024 = response2024.result as { tools: Array<Record<string, unknown>>; resultType?: string };
    assert.equal(result2024.tools.length, 12);
    assert.ok(!('resultType' in result2024));
    for (const tool of result2024.tools) {
        assert.deepEqual(Object.keys(tool), ['name', 'description', 'inputSchema']);
    }
    const projectedCreate = result2024.tools.find((tool) => tool.name === 'create_customer');
    assert.ok(projectedCreate);
    const projectedSchema = projectedCreate!.inputSchema as {
        properties?: Record<string, Record<string, unknown>>;
        required?: string[];
    };
    assert.deepEqual(projectedSchema.properties?.confirm, {
        type: 'boolean',
        const: true,
        description: 'Must be true to confirm this write.',
    });
    assert.ok((projectedSchema.required ?? []).includes('confirm'));
});

// ---------------------------------------------------------------------------
// AC4 — validateToolCall ordering, exact boundaries, non-JSON args
// ---------------------------------------------------------------------------

test('swarm-b: validateToolCall ordering, boundaries and non-JSON guards', () => {
    const analyst = makeConfig();
    const analystWrites = makeConfig({ profile: 'analyst', writesEnabled: true });
    const operatorWritesOff = makeConfig({ profile: 'operator', writesEnabled: false });
    const operatorWritesOn = makeConfig({ profile: 'operator', writesEnabled: true });
    const baseWrite = { name: 'Ann', phone: '+919999900002' };

    // Name matching is exact (no trimming; non-strings are invalid names).
    expectValidateError(validateToolCall(' get_store_overview ', {}, analyst), 'TOOL_NOT_AVAILABLE', 'Tool is not available.');
    expectValidateError(
        validateToolCall(new String('get_store_overview'), {}, analyst),
        'INVALID_TOOL_NAME',
        'Invalid params.'
    );
    expectValidateError(validateToolCall('', {}, analyst), 'INVALID_TOOL_NAME', 'Invalid params.');

    // Visibility precedes the args-object check.
    expectValidateError(
        validateToolCall('create_customer', null, analystWrites),
        'TOOL_NOT_AVAILABLE',
        'Tool is not available.'
    );
    expectValidateError(
        validateToolCall('create_customer', null, operatorWritesOff),
        'TOOL_NOT_AVAILABLE',
        'Tool is not available.'
    );
    expectValidateError(validateToolCall('create_customer', null, operatorWritesOn), 'INVALID_PARAMS', 'Invalid params.');
    expectValidateError(validateToolCall('create_customer', [], operatorWritesOn), 'INVALID_PARAMS', 'Invalid params.');

    // Unknown-field check precedes the confirm gate and reports the first key.
    expectValidateError(
        validateToolCall('create_customer', { ...baseWrite, zzz: 1 }, operatorWritesOn),
        'UNKNOWN_ARGUMENT',
        'Invalid arguments.',
        { field: 'zzz' }
    );
    expectValidateError(
        validateToolCall('get_store_overview', { days: 7, zzz: 1, aaa: 2 }, analyst),
        'UNKNOWN_ARGUMENT',
        'Invalid arguments.',
        { field: 'zzz' }
    );

    // Confirm gate precedes size cap and zod validation.
    expectValidateError(
        validateToolCall('create_customer', { ...baseWrite, name: 'q'.repeat(25000) }, operatorWritesOn),
        'CONFIRM_REQUIRED',
        'Write tools require confirm: true.'
    );
    for (const [label, confirmValue] of [
        ['array', [true]],
        ['object', { value: true }],
        ['upper string', 'TRUE'],
        ['string-one', '1'],
        ['zero', 0],
        ['empty string', ''],
        ['undefined own key', undefined],
    ] as Array<[string, unknown]>) {
        const args: Record<string, unknown> = { ...baseWrite, confirm: confirmValue };
        expectValidateError(
            validateToolCall('create_customer', args, operatorWritesOn),
            'CONFIRM_REQUIRED',
            'Write tools require confirm: true.'
        );
        void label;
    }

    // Valid confirm is stripped; clean args are checked against exact 20,000-char boundary.
    const readSkeleton = JSON.stringify({ query: '' }).length;
    const readPad = 20000 - readSkeleton;
    const atReadCap = validateToolCall('search_products', { query: 'x'.repeat(readPad) }, analyst);
    assert.equal(atReadCap.ok, false);
    if (!atReadCap.ok) {
        assert.equal(atReadCap.error.code, -32602);
        assert.equal(atReadCap.error.message, 'Invalid arguments.');
        assert.equal(atReadCap.error.data.code, 'INVALID_ARGUMENTS');
        const issues = atReadCap.error.data.issues as Array<{ path: string; message: string }>;
        assert.equal(issues.length, 1);
        assert.equal(issues[0].path, 'query');
    }
    expectValidateError(
        validateToolCall('search_products', { query: 'x'.repeat(readPad + 1) }, analyst),
        'ARGUMENTS_TOO_LARGE',
        'Tool arguments are too large.',
        { maxChars: 20000 }
    );

    const writeSkeleton = JSON.stringify({ name: '', phone: '+919999900002' }).length;
    const writePad = 20000 - writeSkeleton;
    const writeArgsAtCap = { name: 'a'.repeat(writePad), phone: '+919999900002', confirm: true };
    assert.ok(JSON.stringify({ name: writeArgsAtCap.name, phone: writeArgsAtCap.phone }).length === 20000);
    assert.ok(JSON.stringify(writeArgsAtCap).length > 20000);
    const atWriteCap = validateToolCall('create_customer', writeArgsAtCap, operatorWritesOn);
    assert.equal(atWriteCap.ok, false);
    if (!atWriteCap.ok) assert.equal(atWriteCap.error.data.code, 'INVALID_ARGUMENTS');
    expectValidateError(
        validateToolCall(
            'create_customer',
            { name: 'a'.repeat(writePad + 1), phone: '+919999900002', confirm: true },
            operatorWritesOn
        ),
        'ARGUMENTS_TOO_LARGE',
        'Tool arguments are too large.',
        { maxChars: 20000 }
    );

    const originalArgs: Record<string, unknown> = { ...baseWrite, confirm: true };
    const okWrite = validateToolCall('create_customer', originalArgs, operatorWritesOn);
    assert.equal(okWrite.ok, true);
    if (okWrite.ok) {
        assert.deepEqual(Object.keys(okWrite).sort(), ['cleanArgs', 'ok', 'toolName']);
        assert.equal(okWrite.toolName, 'create_customer');
        assert.deepEqual(okWrite.cleanArgs, baseWrite);
        assert.notEqual(okWrite.cleanArgs, originalArgs);
    }
    assert.equal(originalArgs.confirm, true, 'input args object must not be mutated');
    assert.deepEqual(Object.keys(originalArgs).sort(), ['confirm', 'name', 'phone']);

    // Non-serializable known-field values report INVALID_ARGUMENTS without throwing.
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expectValidateError(
        validateToolCall('get_store_overview', { days: circular }, analyst),
        'INVALID_ARGUMENTS',
        'Invalid arguments.',
        { issues: [{ path: 'arguments', message: 'Arguments are not serializable.' }] }
    );
    expectValidateError(
        validateToolCall('get_store_overview', { days: 1n }, analyst),
        'INVALID_ARGUMENTS',
        'Invalid arguments.',
        { issues: [{ path: 'arguments', message: 'Arguments are not serializable.' }] }
    );

    // Zod issues: exactly five entries in schema order, never raw values.
    const zodFailures = validateToolCall(
        'create_customer',
        {
            name: 1,
            phone: 2,
            email: 'CANARY-not-an-email',
            city: 'x'.repeat(81) + 'CANARY-city',
            customerType: 'CANARY-type',
            confirm: true,
        },
        operatorWritesOn
    );
    assert.equal(zodFailures.ok, false);
    if (!zodFailures.ok) {
        assert.equal(zodFailures.error.code, -32602);
        assert.equal(zodFailures.error.message, 'Invalid arguments.');
        assert.equal(zodFailures.error.data.code, 'INVALID_ARGUMENTS');
        const issues = zodFailures.error.data.issues as Array<{ path: string; message: string }>;
        assert.equal(issues.length, 5);
        assert.deepEqual(
            issues.map((issue) => issue.path),
            ['name', 'phone', 'email', 'city', 'customerType']
        );
        for (const issue of issues) {
            assert.equal(typeof issue.message, 'string');
            assert.ok(issue.message.length > 0);
        }
        assert.ok(!JSON.stringify(zodFailures).includes('CANARY'));
    }

    // Schema boundary values for a read tool.
    for (const invalidDays of [0, 366, 1.5, '7', null]) {
        const result = validateToolCall('get_store_overview', { days: invalidDays }, analyst);
        assert.equal(result.ok, false, `days=${String(invalidDays)}`);
        if (!result.ok) {
            assert.equal(result.error.data.code, 'INVALID_ARGUMENTS');
            const issues = result.error.data.issues as Array<{ path: string; message: string }>;
            assert.equal(issues.length, 1);
            assert.equal(issues[0].path, 'days');
        }
    }
    for (const days of [1, 365]) {
        const ok = validateToolCall('get_store_overview', { days }, analyst);
        assert.equal(ok.ok, true);
        if (ok.ok) assert.deepEqual(ok.cleanArgs, { days });
    }
    const defaults = validateToolCall('get_store_overview', {}, analyst);
    assert.equal(defaults.ok, true);
    if (defaults.ok) assert.deepEqual(defaults.cleanArgs, {});
    const undefinedArgs = validateToolCall('get_store_overview', undefined, analyst);
    assert.equal(undefinedArgs.ok, true);
    if (undefinedArgs.ok) assert.deepEqual(undefinedArgs.cleanArgs, {});

    const noteOk = validateToolCall(
        'add_order_note',
        { orderNumber: 'SO-1', note: 'note', confirm: true },
        operatorWritesOn
    );
    assert.equal(noteOk.ok, true);
    if (noteOk.ok) assert.deepEqual(noteOk.cleanArgs, { orderNumber: 'SO-1', note: 'note' });
    const noteMissing = validateToolCall(
        'add_order_note',
        { orderNumber: 'SO-1', confirm: true },
        operatorWritesOn
    );
    assert.equal(noteMissing.ok, false);
    if (!noteMissing.ok) {
        assert.equal(noteMissing.error.data.code, 'INVALID_ARGUMENTS');
        assert.equal((noteMissing.error.data.issues as Array<{ path: string }>)[0].path, 'note');
    }
    const writeUndefinedArgs = validateToolCall('create_customer', undefined, operatorWritesOn);
    expectValidateError(writeUndefinedArgs, 'CONFIRM_REQUIRED', 'Write tools require confirm: true.');
});

// ---------------------------------------------------------------------------
// AC6 — sanitizeExecutionResult boundaries, cloning, redaction
// ---------------------------------------------------------------------------

test('swarm-b: sanitizeExecutionResult caps, clone and redaction boundaries', () => {
    // Summary boundary: exactly 12,000 kept; 12,001 truncated by capText layout.
    const exactSummary = 's'.repeat(12000);
    const keep = sanitizeExecutionResult({ summary: exactSummary }, []);
    assert.deepEqual(keep, { text: exactSummary, isError: false });
    const overSummary = sanitizeExecutionResult({ summary: 's'.repeat(12001) }, []);
    const expectedTruncated = 's'.repeat(11980) + TRUNCATION_MARKER;
    assert.equal(overSummary.text, expectedTruncated);
    assert.equal(overSummary.text.length, 11993);
    assert.ok(!('structured' in overSummary));

    // Redaction runs before capText: an expansion that stays <= 12,000 is not truncated.
    const secret = 'SECRET-X';
    const redacted = sanitizeExecutionResult({ summary: 'x'.repeat(11990) + secret }, [secret]);
    assert.equal(redacted.text, 'x'.repeat(11990) + '[redacted]');
    assert.equal(redacted.text.length, 12000);

    // Structured cap boundary: exactly 60,000 serialized chars kept, +1 omitted.
    const overhead = JSON.stringify({ summary: 's', data: { blob: '' } }).length;
    const fitLen = MAX_STRUCTURED_CONTENT_CHARS - overhead;
    const atCap = sanitizeExecutionResult({ summary: 's', data: { blob: 'x'.repeat(fitLen) } }, []);
    assert.equal(atCap.isError, false);
    assert.equal(atCap.structured !== undefined, true);
    if (atCap.structured) {
        assert.equal(JSON.stringify(atCap.structured).length, MAX_STRUCTURED_CONTENT_CHARS);
    }
    assert.equal(atCap.text, 's');

    const overCap = sanitizeExecutionResult({ summary: 's', data: { blob: 'x'.repeat(fitLen + 1) } }, []);
    assert.equal(overCap.isError, false);
    assert.equal(overCap.structured, undefined);
    assert.ok(!('structured' in overCap));
    assert.equal(overCap.text, `s${OMIT_SUFFIX}`);

    // Combined summary + omission suffix boundary.
    const suffixLimitLen = 12000 - OMIT_SUFFIX.length;
    const combinedFit = sanitizeExecutionResult(
        { summary: 'a'.repeat(suffixLimitLen), data: { blob: 'x'.repeat(70000) } },
        []
    );
    assert.equal(combinedFit.structured, undefined);
    assert.equal(combinedFit.text, 'a'.repeat(suffixLimitLen) + OMIT_SUFFIX);
    assert.equal(combinedFit.text.length, 12000);

    const combinedOver = sanitizeExecutionResult(
        { summary: 'a'.repeat(suffixLimitLen + 1), data: { blob: 'x'.repeat(70000) } },
        []
    );
    const expectedCombinedOver =
        ('a'.repeat(suffixLimitLen + 1) + OMIT_SUFFIX).slice(0, 11980) + TRUNCATION_MARKER;
    assert.equal(combinedOver.text, expectedCombinedOver);
    assert.equal(combinedOver.text.length, 11993);

    // Shared (acyclic) references are cloned independently; circular arrays fail.
    const shared = { v: 'shared' };
    const dag = sanitizeExecutionResult({ summary: 'dag', data: { a: shared, b: shared, arr: [shared, shared] } }, []);
    assert.equal(dag.isError, false);
    assert.deepEqual(dag.structured?.data, {
        a: { v: 'shared' },
        b: { v: 'shared' },
        arr: [{ v: 'shared' }, { v: 'shared' }],
    });
    const dagData = dag.structured?.data as { a: { v: string } };
    assert.notEqual(dagData.a, shared);

    const circularArray: unknown[] = [1];
    circularArray.push(circularArray);
    assert.deepEqual(sanitizeExecutionResult({ summary: 'circ', data: circularArray }, []), {
        text: TOOL_FAILED_TEXT,
        isError: true,
    });
    const nestedCircular: Record<string, unknown> = { ok: true };
    nestedCircular.self = nestedCircular;
    assert.deepEqual(sanitizeExecutionResult({ summary: 'circ', data: { list: [nestedCircular] } }, []), {
        text: TOOL_FAILED_TEXT,
        isError: true,
    });

    // Non-plain objects are dropped; arrays keep positions with null placeholders.
    class CustomValue {
        x = 1;
    }
    const nonPlain = sanitizeExecutionResult(
        {
            summary: 'np',
            data: { when: new Date(), map: new Map([['a', 1]]), set: new Set([1]), custom: new CustomValue() },
        },
        []
    );
    assert.deepEqual(nonPlain.structured, { summary: 'np', data: {} });
    for (const topLevel of [new Date(), new Map(), new Set()]) {
        const dropped = sanitizeExecutionResult({ summary: 'top', data: topLevel }, []);
        assert.deepEqual(dropped, { text: 'top', isError: false });
        assert.ok(!('structured' in dropped));
    }
    const arrayWithNonPlain = sanitizeExecutionResult(
        { summary: 'arr', data: [1, new Date(), 'x', undefined, 5n] },
        []
    );
    assert.deepEqual(arrayWithNonPlain.structured, { summary: 'arr', data: [1, null, 'x', null, null] });

    // auditError is dropped recursively (including array items); auditLogged kept.
    const auditData = sanitizeExecutionResult(
        {
            summary: 'audit',
            data: {
                auditLogged: false,
                auditError: 'boom',
                nested: { auditError: 'nested', keep: 1 },
                list: [{ auditError: 'hidden', ok: 2 }],
                AuditError: 'case-preserved',
            },
        },
        []
    );
    assert.deepEqual(auditData.structured?.data, {
        auditLogged: false,
        nested: { keep: 1 },
        list: [{ ok: 2 }],
        AuditError: 'case-preserved',
    });
    assert.ok(!JSON.stringify(auditData).includes('auditError'));

    // Secret redaction across summary and every nested string.
    const redactedAll = sanitizeExecutionResult(
        {
            summary: 'a CANARY-1 b CANARY-1',
            data: { list: ['CANARY-1', { deep: 'x CANARY-1 y' }], ok: true },
        },
        ['CANARY-1']
    );
    assert.equal(redactedAll.text, 'a [redacted] b [redacted]');
    assert.deepEqual(redactedAll.structured?.data, {
        list: ['[redacted]', { deep: 'x [redacted] y' }],
        ok: true,
    });
    assert.ok(!JSON.stringify(redactedAll).includes('CANARY-1'));

    // No data -> no structuredContent; null/booleans/numbers preserved normally.
    const noData = sanitizeExecutionResult({ summary: 'plain', data: undefined }, []);
    assert.deepEqual(noData, { text: 'plain', isError: false });
    assert.ok(!('structured' in noData));
    const primitives = sanitizeExecutionResult(
        { summary: 'prims', data: { nil: null, yes: true, no: false, n: 0, s: 'text' } },
        []
    );
    assert.deepEqual(primitives.structured?.data, { nil: null, yes: true, no: false, n: 0, s: 'text' });
});

// ---------------------------------------------------------------------------
// AC3/AC6 — backend adapter failure paths and context binding
// ---------------------------------------------------------------------------

test('swarm-b: backend adapter auth/failure paths and context binding', async () => {
    const invalidClients: unknown[] = [
        null,
        { authStore: null, collection: () => ({}) },
        { authStore: {}, collection: () => ({}) },
        { authStore: { isValid: 'true' }, collection: () => ({}) },
        { authStore: { isValid: 1 }, collection: () => ({}) },
    ];
    for (const [index, invalidClient] of invalidClients.entries()) {
        const backend = createLuminilaBackend(makeConfig(), {
            createClient: async () => invalidClient as { authStore: { isValid: boolean }; collection: (...args: unknown[]) => unknown },
            env: {},
        });
        const outcome = await backend.callTool('get_store_overview', { days: 7 });
        assert.deepEqual(outcome, { kind: 'result', text: BACKEND_UNAVAILABLE_TEXT, isError: true }, `client ${index}`);
        assert.ok(!JSON.stringify(outcome).includes('stack'));
    }

    const canary = 'CANARY-auth-error-secret';
    const rejectingAuth = createLuminilaBackend(makeConfig(), {
        createClient: async () => {
            throw new Error(`connection refused at secret-host ${canary}`);
        },
        env: {},
    });
    const rejectOutcome = await rejectingAuth.callTool('get_store_overview', { days: 7 });
    assert.deepEqual(rejectOutcome, { kind: 'result', text: BACKEND_UNAVAILABLE_TEXT, isError: true });
    assert.ok(!JSON.stringify(rejectOutcome).includes(canary));
    assert.ok(!JSON.stringify(rejectOutcome).includes('secret-host'));

    // Authenticated client whose collection throws maps to Tool execution failed.
    const failingClient = {
        authStore: { isValid: true },
        collection: () => ({
            getList: () => {
                throw new Error('db down at secret-path.ts:3');
            },
            getFirstListItem: () => {
                throw new Error('db down');
            },
            getOne: () => {
                throw new Error('db down');
            },
            create: () => {
                throw new Error('db down');
            },
            update: () => {
                throw new Error('db down');
            },
        }),
    };
    const queryFailing = createLuminilaBackend(makeConfig(), {
        createClient: async () => failingClient,
        env: {},
    });
    const queryOutcome = await queryFailing.callTool('get_store_overview', { days: 7 });
    assert.deepEqual(queryOutcome, { kind: 'result', text: TOOL_FAILED_TEXT, isError: true });

    // Validation failures never create a tenant client (visibility before args object).
    let createCalls = 0;
    const analystWrites = createLuminilaBackend(makeConfig({ profile: 'analyst', writesEnabled: true }), {
        createClient: async () => {
            createCalls += 1;
            return makeTenantClient().client;
        },
        env: {},
    });
    const hiddenOutcome = await analystWrites.callTool('create_customer', null);
    assert.equal(hiddenOutcome.kind, 'rpc-error');
    if (hiddenOutcome.kind === 'rpc-error') {
        assert.deepEqual(hiddenOutcome.error, {
            code: -32602,
            message: 'Tool is not available.',
            data: { code: 'TOOL_NOT_AVAILABLE' },
        });
    }
    assert.equal(createCalls, 0);

    // listTools is pure and never creates a client; operator+writes returns 12 full descriptors.
    const pureBackend = createLuminilaBackend(makeConfig({ profile: 'operator', writesEnabled: true }), {
        createClient: async () => {
            createCalls += 1;
            return makeTenantClient().client;
        },
        env: {},
    });
    const listed = pureBackend.listTools();
    assert.equal(listed.length, 12);
    assert.ok(listed.every((descriptor) => typeof descriptor.title === 'string'));
    assert.ok(listed.every((descriptor) => descriptor.annotations.openWorldHint === false));
    assert.equal(createCalls, 0);

    // Context binding: accountEmail and env pass through; fresh client per tools/call.
    const envRef: NodeJS.ProcessEnv = { CUSTOM_TEST_ENV: 'present' };
    const captured: Array<{ accountEmail: string; env: NodeJS.ProcessEnv }> = [];
    const { client } = makeTenantClient();
    const boundBackend = createLuminilaBackend(makeConfig({ accountEmail: 'Fixture-Admin@Swarm.Invalid' }), {
        createClient: async (accountEmail, env) => {
            captured.push({ accountEmail, env });
            return client;
        },
        env: envRef,
    });
    const firstOutcome = await boundBackend.callTool('get_store_overview', { days: 7 });
    assert.equal(firstOutcome.kind, 'result');
    if (firstOutcome.kind === 'result') assert.equal(firstOutcome.isError, false);
    await boundBackend.callTool('get_store_overview', { days: 7 });
    assert.equal(captured.length, 2);
    assert.equal(captured[0].accountEmail, 'Fixture-Admin@Swarm.Invalid');
    assert.equal(captured[0].env, envRef);
    assert.equal(captured[1].env, envRef);
});

// ---------------------------------------------------------------------------
// AC1/AC7 — config resolver boundaries
// ---------------------------------------------------------------------------

test('swarm-b: config resolver boundary invariants and secret selection', () => {
    const base: NodeJS.ProcessEnv = { ACCOUNT_EMAIL: MIN_ACCOUNT };
    const defaults = resolveMcpConfig(base);
    assert.deepEqual(Object.keys(defaults).sort(), [
        'accountEmail',
        'actor',
        'profile',
        'secretValues',
        'timeoutMs',
        'writesEnabled',
    ]);

    // Account precedence/trimming/case equality.
    assert.equal(resolveMcpConfig({ NEXT_PUBLIC_ACCOUNT_EMAIL: '  Public@X.Invalid ' }).accountEmail, 'public@x.invalid');
    assert.equal(
        resolveMcpConfig({ ACCOUNT_EMAIL: 'Same@Swarm.Invalid', NEXT_PUBLIC_ACCOUNT_EMAIL: ' same@swarm.invalid ' }).accountEmail,
        'same@swarm.invalid'
    );
    assert.equal(
        resolveMcpConfig({ ACCOUNT_EMAIL: 'server@swarm.invalid', NEXT_PUBLIC_ACCOUNT_EMAIL: '   ' }).accountEmail,
        'server@swarm.invalid'
    );
    expectConfigError({}, 'ACCOUNT_EMAIL_REQUIRED');
    expectConfigError({ ACCOUNT_EMAIL: '   ', NEXT_PUBLIC_ACCOUNT_EMAIL: '\t' }, 'ACCOUNT_EMAIL_REQUIRED');
    expectConfigError(
        { ACCOUNT_EMAIL: 'a@swarm.invalid', NEXT_PUBLIC_ACCOUNT_EMAIL: 'b@swarm.invalid' },
        'ACCOUNT_EMAIL_MISMATCH'
    );

    // Profile: exact lowercase values only (trimmed).
    assert.equal(resolveMcpConfig({ ...base, LUMINILA_MCP_PROFILE: ' operator ' }).profile, 'operator');
    expectConfigError({ ...base, LUMINILA_MCP_PROFILE: 'Analyst' }, 'INVALID_PROFILE');
    expectConfigError({ ...base, LUMINILA_MCP_PROFILE: 'OPERATOR' }, 'INVALID_PROFILE');

    // Writes flag: case-insensitive, trimmed; only 1/true and 0/false accepted.
    assert.equal(resolveMcpConfig({ ...base, LUMINILA_MCP_ENABLE_WRITES: ' 1 ' }).writesEnabled, true);
    assert.equal(resolveMcpConfig({ ...base, LUMINILA_MCP_ENABLE_WRITES: ' True ' }).writesEnabled, true);
    assert.equal(resolveMcpConfig({ ...base, LUMINILA_MCP_ENABLE_WRITES: ' 0 ' }).writesEnabled, false);
    assert.equal(resolveMcpConfig({ ...base, LUMINILA_MCP_ENABLE_WRITES: '  ' }).writesEnabled, false);
    for (const bad of ['yes', 'on', '2', 'truthy', 'enabled']) {
        expectConfigError({ ...base, LUMINILA_MCP_ENABLE_WRITES: bad }, 'INVALID_WRITES_FLAG');
    }

    // Actor: whitespace-only defaults; length is measured after trimming.
    assert.equal(resolveMcpConfig({ ...base, LUMINILA_MCP_ACTOR: '   ' }).actor, 'mcp-client');
    assert.equal(resolveMcpConfig({ ...base, LUMINILA_MCP_ACTOR: ` ${'a'.repeat(120)} ` }).actor, 'a'.repeat(120));
    expectConfigError({ ...base, LUMINILA_MCP_ACTOR: ` ${'a'.repeat(121)} ` }, 'INVALID_ACTOR');

    // Timeout: trimmed decimal integer boundaries; no floats/exponents/signs.
    assert.equal(resolveMcpConfig({ ...base, LUMINILA_MCP_TIMEOUT_MS: ' 100 ' }).timeoutMs, 100);
    assert.equal(resolveMcpConfig({ ...base, LUMINILA_MCP_TIMEOUT_MS: ' 120000 ' }).timeoutMs, 120000);
    for (const bad of ['99', '120001', '100.0', '100.5', '1e2', '+100', 'Infinity', '999999999999999999999']) {
        expectConfigError({ ...base, LUMINILA_MCP_TIMEOUT_MS: bad }, 'INVALID_TIMEOUT');
    }

    // Tenant mode: blank/whitespace is treated as unset; anything non-single fails closed.
    assert.equal(resolveMcpConfig({ ...base, TENANT_MODE: '   ', NEXT_PUBLIC_TENANT_MODE: '' }).profile, 'analyst');
    expectConfigError({ ...base, TENANT_MODE: ' multi ' }, 'MULTI_ACCOUNT_UNSUPPORTED');
    expectConfigError({ ...base, NEXT_PUBLIC_TENANT_MODE: 'MULTI' }, 'MULTI_ACCOUNT_UNSUPPORTED');

    // Secret collection: values of matching env keys, length >= 4, deduplicated.
    const secretCfg = resolveMcpConfig({
        ...base,
        X_PASSWORD: 'abcd',
        A_PASSWORD: 'abcd',
        Y_TOKEN: 'abc',
        Z_SECRET: 'abcdef',
        PASSWORD_HASH: 'hash-value',
        lower_key: 'KEYV',
        POCKETBASE_SUPERUSER_PASSWORD: undefined,
    });
    assert.deepEqual(secretCfg.secretValues.slice().sort(), ['KEYV', 'abcd', 'abcdef']);
});

// ---------------------------------------------------------------------------
// AC5 — bridge pure contract edges
// ---------------------------------------------------------------------------

test('swarm-b: bridge constants, arg parsing, request schedules and config edges', () => {
    assert.deepEqual([...FROZEN_MCP_ENV_KEYS], [
        'PB_URL',
        'ACCOUNT_EMAIL',
        'POCKETBASE_SUPERUSER_EMAIL',
        'POCKETBASE_SUPERUSER_PASSWORD',
        'LUMINILA_MCP_PROFILE',
        'LUMINILA_MCP_ENABLE_WRITES',
        'LUMINILA_MCP_ACTOR',
    ]);
    assert.equal(DEFAULT_TIMEOUT_MS, 30000);
    assert.equal(MIN_TIMEOUT_MS, 1000);
    assert.equal(MAX_TIMEOUT_MS, 120000);
    assert.equal(LEGACY_PROTOCOL_VERSION, '2025-11-25');
    assert.equal(MAX_RESPONSE_LINE_BYTES, 4 * 1024 * 1024);
    assert.deepEqual(CLIENT_INFO, { name: 'luminila-mcp-bridge', version: '1.0.0' });

    // parseBridgeArgs: options are accepted only before the subcommand.
    const parsedOk: Array<[string[], Partial<{ subcommand: string; argsSource: string; json: boolean; toolName: string; timeoutMs: number; protocol: string }>]> = [
        [['tools', '--json', '--json'], { subcommand: 'tools', json: true }],
        [['config', '--json', '--json'], { subcommand: 'config', json: true }],
        [['call', 'get_store_overview', '-', '--json'], { subcommand: 'call', argsSource: 'stdin', json: true, toolName: 'get_store_overview' }],
        [['call', 'get_store_overview', '--json', '{}'], { subcommand: 'call', argsSource: 'inline', json: true }],
        [['--timeout-ms', '1000', 'tools'], { timeoutMs: 1000 }],
        [['--timeout-ms', '120000', 'tools'], { timeoutMs: 120000 }],
        [['--protocol', 'legacy', 'tools'], { protocol: 'legacy' }],
        [['--protocol', '2026-07-28', 'tools'], { protocol: '2026-07-28' }],
    ];
    for (const [argv, expected] of parsedOk) {
        const parsed = parseBridgeArgs(argv, REPO_ROOT);
        assert.equal(parsed.ok, true, JSON.stringify(argv));
        if (!parsed.ok) continue;
        for (const [key, value] of Object.entries(expected)) {
            assert.equal((parsed.options as unknown as Record<string, unknown>)[key], value, `${JSON.stringify(argv)} ${key}`);
        }
    }
    const parsedBad: string[][] = [
        ['tools', '--protocol', '2026-07-28'],
        ['tools', '--timeout-ms', '5000'],
        ['tools', '--json', 'extra'],
        ['config', '--wat'],
        ['call', '--json', 'get_store_overview'],
        ['call', 'get_store_overview', '{}', '--server', 'x'],
        ['call', 'get_store_overview', '--wat'],
        ['--json', 'tools'],
        [''], // empty subcommand
        ['--server'],
        ['--protocol'],
        ['--timeout-ms'],
        ['--protocol', '2026-07-28 ', 'tools'],
        ['--protocol', 'LEGACY', 'tools'],
        ['--timeout-ms', '999', 'tools'],
        ['--timeout-ms', '120001', 'tools'],
        ['--timeout-ms', '1e3', 'tools'],
        ['--timeout-ms', '+1000', 'tools'],
        ['--timeout-ms', '1000.0', 'tools'],
        ['--timeout-ms', ' 1000', 'tools'],
    ];
    for (const argv of parsedBad) {
        const parsed = parseBridgeArgs(argv, REPO_ROOT);
        assert.equal(parsed.ok, false, `expected BRIDGE_USAGE for ${JSON.stringify(argv)}`);
        if (!parsed.ok) assert.equal(parsed.code, 'BRIDGE_USAGE');
    }

    // --server resolution: default, relative normalization, absolute preserved.
    assert.equal(resolveServerEntry(REPO_ROOT), path.join(REPO_ROOT, 'mcp', 'launcher.mjs'));
    assert.equal(
        resolveServerEntry(REPO_ROOT, 'mcp/../mcp/fixtures/fake-mcp-server.mjs'),
        path.resolve(REPO_ROOT, 'mcp', 'fixtures', 'fake-mcp-server.mjs')
    );
    assert.equal(resolveServerEntry(REPO_ROOT, FIXTURE_ABS), FIXTURE_ABS);

    // parseCallArguments edges.
    assert.deepEqual(parseCallArguments('{"days":7}', false), { ok: true, args: { days: 7 } });
    assert.deepEqual(
        parseCallArguments(' \r\n\t { "a": [1, null, "é"], "b": {} } \r\n', false),
        { ok: true, args: { a: [1, null, 'é'], b: {} } }
    );
    assert.deepEqual(parseCallArguments('{}', false), { ok: true, args: {} });
    assert.deepEqual(parseCallArguments('', true), { ok: true, args: {} });
    assert.deepEqual(parseCallArguments('  \r\n\t ', true), { ok: true, args: {} });
    for (const bad of ['', '   ', 'null', 'true', '123', '"x"', '[]', '[{}]', '{bad']) {
        const result = parseCallArguments(bad, false);
        assert.equal(result.ok, false, JSON.stringify(bad));
    }
    for (const bad of ['null', 'true', '123', '"x"', '[]', '[{}]', '{bad']) {
        const result = parseCallArguments(bad, true);
        assert.equal(result.ok, false, JSON.stringify(bad));
    }

    // Request schedule builders: exact ids/order/_meta and verbatim arguments.
    assert.deepEqual(buildInitializeRequest(7).payload, {
        jsonrpc: '2.0',
        id: 7,
        method: 'initialize',
        params: {
            protocolVersion: '2025-11-25',
            capabilities: {},
            clientInfo: { name: 'luminila-mcp-bridge', version: '1.0.0' },
        },
    });
    assert.deepEqual(buildToolsListRequest(9, 'legacy').payload, {
        jsonrpc: '2.0',
        id: 9,
        method: 'tools/list',
        params: {},
    });
    assert.deepEqual(buildToolsListRequest(9, '2026-07-28').payload, {
        jsonrpc: '2.0',
        id: 9,
        method: 'tools/list',
        params: {
            _meta: {
                'io.modelcontextprotocol/protocolVersion': '2026-07-28',
                'io.modelcontextprotocol/clientCapabilities': {},
            },
        },
    });
    const legacyTools = buildToolsRequests('legacy');
    assert.deepEqual(legacyTools.map((r) => r.id), [1, undefined, 2]);
    assert.deepEqual(legacyTools.map((r) => r.expectResponse), [true, false, true]);
    assert.deepEqual(legacyTools[1].payload, { jsonrpc: '2.0', method: 'notifications/initialized' });
    const tools2026 = buildToolsRequests('2026-07-28');
    assert.deepEqual(tools2026.map((r) => r.id), [1, 2]);
    assert.ok(tools2026.every((r) => r.payload.method !== 'initialize'));

    const nestedArgs = { name: 'x', days: 7, nested: { a: [1, null, 'é'], b: false } };
    const call2026 = buildCallRequests('2026-07-28', 'get_store_overview', nestedArgs);
    assert.equal(call2026.length, 1);
    assert.deepEqual(call2026[0], {
        id: 1,
        expectResponse: true,
        payload: {
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: {
                name: 'get_store_overview',
                arguments: nestedArgs,
                _meta: {
                    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
                    'io.modelcontextprotocol/clientCapabilities': {},
                },
            },
        },
    });
    const callLegacy = buildCallRequests('legacy', 'get_store_overview', nestedArgs);
    assert.deepEqual(callLegacy.map((r) => r.id), [1, undefined, 2]);
    assert.deepEqual(callLegacy.map((r) => r.expectResponse), [true, false, true]);
    assert.deepEqual(callLegacy[2].payload, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'get_store_overview', arguments: nestedArgs },
    });

    // buildConfigOutput: whitespace fallback, fixed keys/values, secrets never copied.
    const secretEnv: NodeJS.ProcessEnv = {
        PB_URL: '   ',
        ACCOUNT_EMAIL: '   ',
        NEXT_PUBLIC_ACCOUNT_EMAIL: '  Public@Example.Test ',
        POCKETBASE_SUPERUSER_PASSWORD: 'CANARY-CONFIG-SECRET-1',
        PB_ADMIN_PASSWORD: 'CANARY-CONFIG-SECRET-2',
        JWT_SECRET: 'CANARY-CONFIG-SECRET-3',
        CUSTOMER_SESSION_SECRET: 'CANARY-CONFIG-SECRET-4',
        API_TOKEN: 'CANARY-CONFIG-SECRET-5',
        LUMINILA_MCP_PROFILE: 'operator',
        LUMINILA_MCP_ENABLE_WRITES: '1',
        LUMINILA_MCP_ACTOR: 'attacker',
    };
    const configOut = buildConfigOutput(REPO_ROOT, secretEnv);
    const serializedConfig = JSON.stringify(configOut);
    for (const value of [
        'CANARY-CONFIG-SECRET-1',
        'CANARY-CONFIG-SECRET-2',
        'CANARY-CONFIG-SECRET-3',
        'CANARY-CONFIG-SECRET-4',
        'CANARY-CONFIG-SECRET-5',
        'attacker',
    ]) {
        assert.equal(serializedConfig.includes(value), false, `leaked ${value}`);
    }
    assert.deepEqual(Object.keys(configOut.mcpServers.luminila.env), [...FROZEN_MCP_ENV_KEYS]);
    assert.deepEqual(configOut.mcpServers.luminila.env, {
        PB_URL: 'http://127.0.0.1:8090',
        ACCOUNT_EMAIL: 'Public@Example.Test',
        POCKETBASE_SUPERUSER_EMAIL: '<set-superuser-email>',
        POCKETBASE_SUPERUSER_PASSWORD: '<set-superuser-password>',
        LUMINILA_MCP_PROFILE: 'analyst',
        LUMINILA_MCP_ENABLE_WRITES: '0',
        LUMINILA_MCP_ACTOR: 'mcp-client',
    });
    assert.equal(configOut.mcpServers.luminila.args.length, 1);
    assert.ok(path.isAbsolute(configOut.mcpServers.luminila.args[0]));
    assert.equal(configOut.mcpServers.luminila.args[0], path.join(REPO_ROOT, 'mcp', 'launcher.mjs'));

    // Secret collection: length >= 4 boundary and undefined values skipped.
    assert.deepEqual(
        collectSecretValues({
            POCKETBASE_SUPERUSER_PASSWORD: 'abcd',
            PB_ADMIN_PASSWORD: 'abc',
            JWT_SECRET: 'SECRET-9999',
            API_TOKEN: 'TOKEN-7777',
            MY_KEY: 'KEY-5',
            UNDEFINED_TOKEN: undefined,
            ACCOUNT_EMAIL: 'not-a-secret@example.test',
        }).sort(),
        ['KEY-5', 'SECRET-9999', 'TOKEN-7777', 'abcd']
    );
    assert.deepEqual(redactForwardedStderr('a SECRET-1 b SECRET-2', ['SECRET-1', 'SECRET-2']), '[server] a [redacted] b [redacted]');
});

// ---------------------------------------------------------------------------
// AC1/AC6 — launcher config error, UTF-8/EOF stdio boundaries, entry guard
// ---------------------------------------------------------------------------

test('swarm-b: launcher EOF limits, invalid actor config error, entrypoint guard', async () => {
    const skeleton = requestLine(31, 'ping', { pad: '' });
    const padLen = MAX_LINE_BYTES - 1 - Buffer.byteLength(skeleton, 'utf8');
    assert.ok(padLen > 0);
    const maxMinusOneLine = requestLine(31, 'ping', { pad: 'x'.repeat(padLen) });
    assert.equal(Buffer.byteLength(maxMinusOneLine, 'utf8'), MAX_LINE_BYTES - 1);

    const actorCanary = 'CANARY-config-actor-secret';
    const guardEnv = minimalLauncherEnv();
    delete guardEnv.ACCOUNT_EMAIL;

    const [overCapEof, exactCrEof, actorError, entryGuard] = await Promise.all([
        runLauncher(minimalLauncherEnv(), 'x'.repeat(MAX_LINE_BYTES + 7)),
        runLauncher(minimalLauncherEnv(), `${maxMinusOneLine}\r`),
        runLauncher(
            minimalLauncherEnv({
                LUMINILA_MCP_ACTOR: 'a'.repeat(121),
                POCKETBASE_SUPERUSER_PASSWORD: actorCanary,
            }),
            ''
        ),
        runProcess(
            process.execPath,
            ['--import', 'tsx', '--input-type=module', '-e', "await import('./mcp/server.ts')"],
            { cwd: REPO_ROOT, env: guardEnv, input: '', timeoutMs: 90000 }
        ),
    ]);

    // EOF pending buffer over the cap emits exactly one MESSAGE_TOO_LARGE, exit 0.
    assert.equal(overCapEof.code, 0, overCapEof.stderr);
    const overLines = parseStdoutMessages(overCapEof.stdout);
    assert.equal(overLines.length, 1, overCapEof.stdout);
    assert.deepEqual(overLines[0], { jsonrpc: '2.0', id: null, error: ERR_MESSAGE_TOO_LARGE });

    // EOF pending buffer of MAX-1 JSON bytes plus trailing CR is accepted after CR trim.
    assert.equal(exactCrEof.code, 0, exactCrEof.stderr);
    const exactLines = parseStdoutMessages(exactCrEof.stdout);
    assert.equal(exactLines.length, 1, exactCrEof.stdout);
    assert.deepEqual(exactLines[0], { jsonrpc: '2.0', id: 31, result: {} });
    assert.ok(!exactCrEof.stdout.includes('MESSAGE_TOO_LARGE'));

    // Config failure on the launcher path: exit 2, empty stdout, single error line, no secret.
    assert.equal(actorError.code, 2, actorError.stderr);
    assert.equal(actorError.stdout, '');
    const configErrorLines = actorError.stderr.split(/\r?\n/).filter((line) => line.startsWith('MCP_CONFIG_ERROR:'));
    assert.deepEqual(configErrorLines, ['MCP_CONFIG_ERROR: INVALID_ACTOR']);
    assert.equal(actorError.stderr.includes(actorCanary), false);
    assert.equal(actorError.stderr.includes(' at '), false);

    // Importing server.ts must not execute main() (no config error when env is absent).
    assert.equal(entryGuard.code, 0, entryGuard.stderr);
    assert.equal(entryGuard.stdout, '');
    assert.equal(entryGuard.stderr.includes('MCP_CONFIG_ERROR'), false);
    assert.equal(entryGuard.stderr.includes('[luminila-mcp]'), false);
});

// ---------------------------------------------------------------------------
// AC1 — interactive over-cap discard/resync and multi-line handling
// ---------------------------------------------------------------------------

test('swarm-b: stdio discard resync, repeated over-cap lines and EOF pending ping', async () => {
    const child = spawn(process.execPath, [LAUNCHER], {
        cwd: REPO_ROOT,
        env: minimalLauncherEnv(),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
    });
    child.stdin.on('error', () => {});
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
        stdout += chunk;
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
        stderr += chunk;
    });
    const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
        child.on('close', (code, signal) => resolve({ code, signal }));
    });
    try {
        child.stdin.write(`${requestLine('ready', 'ping')}\n`);
        await waitUntilOutput(() => stdout, (output) => output.includes('"id":"ready"'));

        // Over-cap line with no newline: enters discard mode and emits once immediately.
        child.stdin.write('x'.repeat(MAX_LINE_BYTES + 16));
        await waitUntilOutput(
            () => stdout,
            (output) => (output.match(/MESSAGE_TOO_LARGE/g) ?? []).length === 1
        );

        // The terminator, a blank CRLF line and two pings resynchronize cleanly.
        child.stdin.write(`\r\n\r\n${requestLine(2, 'ping')}\n${requestLine(3, 'ping')}\r\n`);
        await waitUntilOutput(
            () => stdout,
            (output) => output.includes('"id":2') && output.includes('"id":3')
        );

        // Two over-cap lines in one write each yield their own error, then EOF pending ping.
        child.stdin.write(
            `${'y'.repeat(MAX_LINE_BYTES + 3)}\n${'z'.repeat(MAX_LINE_BYTES + 4)}\r\n${requestLine(4, 'ping')}`
        );
        child.stdin.end();
        let closeTimer: ReturnType<typeof setTimeout> | undefined;
        const closeTimeout = new Promise<never>((_, reject) => {
            closeTimer = setTimeout(() => reject(new Error('close timeout')), 90000);
        });
        let result: { code: number | null; signal: NodeJS.Signals | null };
        try {
            result = await Promise.race([closed, closeTimeout]);
        } finally {
            if (closeTimer) clearTimeout(closeTimer);
        }
        assert.equal(result.code, 0, `exit=${String(result.code)} signal=${String(result.signal)} stderr=${stderr}`);

        const messages = parseStdoutMessages(stdout);
        assert.equal(messages.length, 7, stdout);
        assert.deepEqual(messages[0], { jsonrpc: '2.0', id: 'ready', result: {} });
        assert.deepEqual(messages[1], { jsonrpc: '2.0', id: null, error: ERR_MESSAGE_TOO_LARGE });
        assert.deepEqual(messages[2], { jsonrpc: '2.0', id: 2, result: {} });
        assert.deepEqual(messages[3], { jsonrpc: '2.0', id: 3, result: {} });
        assert.deepEqual(messages[4], { jsonrpc: '2.0', id: null, error: ERR_MESSAGE_TOO_LARGE });
        assert.deepEqual(messages[5], { jsonrpc: '2.0', id: null, error: ERR_MESSAGE_TOO_LARGE });
        assert.deepEqual(messages[6], { jsonrpc: '2.0', id: 4, result: {} });
    } finally {
        if (child.exitCode === null) child.kill();
    }
});

// ---------------------------------------------------------------------------
// AC5 — bridge response-line chunk boundary regressions (R4-M1 / SIM P16)
// ---------------------------------------------------------------------------

function writeChunkedResponseServer(dir: string, fileName: string, script: string[]): string {
    const file = path.join(dir, fileName);
    writeFileSync(file, script.join('\n'));
    return file;
}

const CHUNKED_SERVER_PREAMBLE = [
    "process.stdin.setEncoding('utf8');",
    "let buf = '';",
    "const writes = (process.stdout.write.bind(process.stdout));",
    'function writeChunk(data, delay, next) {',
    '  const ok = writes(data);',
    '  const go = () => setTimeout(next, delay);',
    "  if (ok) go(); else process.stdout.once('drain', go);",
    '}',
    'function onRequest() {',
];

function chunkedResponseScript(extraLines: string[]): string[] {
    return [
        ...CHUNKED_SERVER_PREAMBLE,
        ...extraLines,
        '}',
        "process.stdin.on('data', (chunk) => {",
        "  buf += chunk;",
        "  if (buf.includes('\\n')) { buf = ''; onRequest(); }",
        '});',
        "process.stdin.on('end', () => process.exit(0));",
    ];
}

function bodyBuilderLines(contentBytes: number): string[] {
    return [
        "  const prefix = '{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"pad\":\"';",
        "  const suffix = '\"}}';",
        `  const body = prefix + 'A'.repeat(${contentBytes} - prefix.length - suffix.length) + suffix;`,
    ];
}

test('swarm-b: bridge response-line chunk boundaries — multi-chunk CRLF and held CR', async () => {
    const dir = makeTempDir();
    try {
        const splitThree = writeChunkedResponseServer(
            dir,
            'three-chunk-crlf.mjs',
            chunkedResponseScript([
                ...bodyBuilderLines(MAX_RESPONSE_LINE_BYTES),
                '  writeChunk(body.slice(0, 4096), 60, () => {',
                "    writeChunk(body.slice(4096) + '\\r', 60, () => {",
                "      writeChunk('\\n', 0, () => {});",
                '    });',
                '  });',
            ])
        );

        const heldCrOver = writeChunkedResponseServer(
            dir,
            'held-cr-over.mjs',
            chunkedResponseScript([
                ...bodyBuilderLines(MAX_RESPONSE_LINE_BYTES - 1),
                "  writeChunk(body + '\\r', 90, () => {",
                "    writeChunk(' \\n', 0, () => {});",
                '  });',
            ])
        );

        const heldCrExact = writeChunkedResponseServer(
            dir,
            'held-cr-exact.mjs',
            chunkedResponseScript([
                ...bodyBuilderLines(MAX_RESPONSE_LINE_BYTES - 2),
                "  writeChunk(body + '\\r', 90, () => {",
                "    writeChunk(' \\n', 0, () => {});",
                '  });',
            ])
        );

        const callArgs = ['--protocol', '2026-07-28', 'call', 'get_store_overview', '{}'];
        const [accepted, rejectedOver, acceptedExact] = await Promise.all([
            runBridge(['--server', splitThree, ...callArgs]),
            runBridge(['--server', heldCrOver, ...callArgs]),
            runBridge(['--server', heldCrExact, ...callArgs]),
        ]);

        // Exact 4 MiB content + CRLF split across three stdout chunks is accepted.
        assert.equal(accepted.code, 0, accepted.stderr);
        const acceptedEnvelope = singleJsonLine(accepted.stdout);
        assert.equal(acceptedEnvelope.ok, true);
        assert.equal(acceptedEnvelope.tool, 'get_store_overview');
        assert.equal(acceptedEnvelope.protocolVersion, '2026-07-28');
        assert.deepEqual(acceptedEnvelope.content, []);

        // A pending CR followed by a non-LF byte is content: 4 MiB - 1 + CR + space is too large.
        assert.equal(rejectedOver.code, 2);
        const rejectedEnvelope = singleJsonLine(rejectedOver.stdout);
        assert.deepEqual(rejectedEnvelope, {
            ok: false,
            tool: 'get_store_overview',
            error: {
                code: 'BRIDGE_SERVER_EXIT',
                message: 'The MCP server exited before responding.',
            },
        });

        // 4 MiB - 2 + CR + space = exactly 4 MiB content: trailing JSON whitespace is accepted.
        assert.equal(acceptedExact.code, 0, acceptedExact.stderr);
        const exactEnvelope = singleJsonLine(acceptedExact.stdout);
        assert.equal(exactEnvelope.ok, true);
        assert.equal(exactEnvelope.tool, 'get_store_overview');
        assert.deepEqual(exactEnvelope.content, []);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

// ---------------------------------------------------------------------------
// AC5 — bridge stdin passthrough, 2026 human output, 2026 tools RPC error
// ---------------------------------------------------------------------------

function expectedCall2026(id: number, name: string, args: Record<string, unknown>): Record<string, unknown> {
    return {
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: {
            name,
            arguments: args,
            _meta: {
                'io.modelcontextprotocol/protocolVersion': '2026-07-28',
                'io.modelcontextprotocol/clientCapabilities': {},
            },
        },
    };
}

test('swarm-b: bridge stdin passthrough, 2026 human tools, 2026 tools RPC error', async () => {
    const dir = makeTempDir();
    try {
        const logFile = path.join(dir, 'call.jsonl');
        const args = {
            days: 7,
            nested: { a: [1, 2, null], b: true },
            u: 'héllo',
            empty: {},
        };
        const [passthrough, human2026, rpcTools] = await Promise.all([
            runBridge(
                ['--server', FIXTURE_REL, '--protocol', '2026-07-28', 'call', 'get_store_overview', '-', '--json'],
                {
                    env: { FAKE_MCP_MODE: 'normal', FAKE_MCP_LOG: logFile },
                    stdin: `  \r\n${JSON.stringify(args)}\r\n\t`,
                }
            ),
            runBridge(
                ['--server', FIXTURE_REL, '--protocol', '2026-07-28', 'tools'],
                {
                    env: {
                        FAKE_MCP_MODE: 'normal',
                        LUMINILA_MCP_PROFILE: 'operator',
                        LUMINILA_MCP_ENABLE_WRITES: 'true',
                    },
                }
            ),
            runBridge(['--server', FIXTURE_REL, '--protocol', '2026-07-28', 'tools', '--json'], {
                env: { FAKE_MCP_MODE: 'rpc-error' },
            }),
        ]);

        // Stdin args: trimmed CRLF/whitespace, nested/unicode values preserved verbatim.
        assert.equal(passthrough.code, 0, passthrough.stderr);
        const passthroughEnvelope = singleJsonLine(passthrough.stdout);
        assert.equal(passthroughEnvelope.ok, true);
        assert.equal(passthroughEnvelope.tool, 'get_store_overview');
        assert.equal(passthroughEnvelope.protocolVersion, '2026-07-28');
        const callLog = readLog(logFile);
        assert.equal(callLog.length, 1);
        assert.deepEqual(callLog[0].request, expectedCall2026(1, 'get_store_overview', args));
        assert.deepEqual(callLog[0].response, {
            jsonrpc: '2.0',
            id: 1,
            result: {
                content: [{ type: 'text', text: 'Fixture overview.' }],
                structuredContent: {
                    summary: 'Fixture overview.',
                    data: { windowDays: 7, revenue: 1500 },
                },
                isError: false,
                resultType: 'complete',
            },
        });

        // 2026 human output lists name<TAB>title lines in fixture order.
        assert.equal(human2026.code, 0, human2026.stderr);
        assert.equal(
            human2026.stdout,
            'get_store_overview\tStore overview\ncreate_customer\tCreate customer\n'
        );

        // 2026 tools RPC error: exit 1 JSON_RPC_ERROR envelope without tool/protocolVersion.
        assert.equal(rpcTools.code, 1, rpcTools.stderr);
        const rpcEnvelope = singleJsonLine(rpcTools.stdout);
        assert.deepEqual(rpcEnvelope, {
            ok: false,
            error: {
                code: 'JSON_RPC_ERROR',
                rpcCode: -32602,
                message: 'Tool is not available.',
                data: { code: 'TOOL_NOT_AVAILABLE' },
            },
        });
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

// ---------------------------------------------------------------------------
// AC5 — bridge stderr CRLF/blank lines + no-newline tail flush
// ---------------------------------------------------------------------------

test('swarm-b: bridge skips blank/CRLF response lines and flushes stderr tail redacted', async () => {
    const dir = makeTempDir();
    try {
        const canaryPassword = 'CANARY-BRIDGE-EDGE-1';
        const canarySecret = 'CANARY-BRIDGE-EDGE-2';
        const server = writeChunkedResponseServer(dir, 'edge-stderr-server.mjs', [
            "process.stdin.setEncoding('utf8');",
            "let buf = '';",
            'function respond(id, result) {',
            "  process.stdout.write('\\r\\n' + JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\r\\n');",
            '}',
            'function handle(message) {',
            "  if (message.method === 'initialize') {",
            "    respond(message.id, { protocolVersion: '2025-11-25', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'luminila-mcp', version: '1.0.0' } });",
            '    return;',
            '  }',
            "  if (message.method === 'tools/call') {",
            "    respond(message.id, { content: [{ type: 'text', text: 'edge ok' }], structuredContent: { summary: 'edge ok', data: { ok: true } }, isError: false });",
            `    process.stderr.write('first line ${canaryPassword} ${canarySecret}\\n');`,
            `    process.stderr.write('tail-fragment ${canarySecret}');`,
            '  }',
            '}',
            "process.stdin.on('data', (chunk) => {",
            '  buf += chunk;',
            '  let nl = buf.indexOf("\\n");',
            '  while (nl !== -1) {',
            '    const line = buf.slice(0, nl).replace(/\\r$/, "");',
            '    buf = buf.slice(nl + 1);',
            '    if (line.trim() !== "") handle(JSON.parse(line));',
            '    nl = buf.indexOf("\\n");',
            '  }',
            '});',
            "process.stdin.on('end', () => { setTimeout(() => process.exit(0), 10); });",
        ]);

        const result = await runBridge(
            ['--server', server, 'call', 'get_store_overview', '{"days":7}'],
            {
                env: {
                    POCKETBASE_SUPERUSER_PASSWORD: canaryPassword,
                    JWT_SECRET: canarySecret,
                    FAKE_MCP_MODE: 'normal',
                },
            }
        );
        assert.equal(result.code, 0, result.stderr);
        const envelope = singleJsonLine(result.stdout);
        assert.deepEqual(envelope, {
            ok: true,
            tool: 'get_store_overview',
            protocolVersion: '2025-11-25',
            content: [{ type: 'text', text: 'edge ok' }],
            structuredContent: { summary: 'edge ok', data: { ok: true } },
        });
        assert.equal(result.stdout.includes(canaryPassword), false);
        assert.equal(result.stdout.includes(canarySecret), false);
        assert.equal(result.stderr.includes(canaryPassword), false);
        assert.equal(result.stderr.includes(canarySecret), false);
        const stderrLines = result.stderr
            .split(/\r?\n/)
            .filter((line) => line.startsWith('[server] '));
        assert.deepEqual(stderrLines, [
            '[server] first line [redacted] [redacted]',
            '[server] tail-fragment [redacted]',
        ]);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

// ---------------------------------------------------------------------------
// AC5 — bridge server exits between initialize and tools/call
// ---------------------------------------------------------------------------

test('swarm-b: bridge reports BRIDGE_SERVER_EXIT when server exits after initialize', async () => {
    const dir = makeTempDir();
    try {
        const server = writeChunkedResponseServer(dir, 'exit-after-init-server.mjs', [
            "process.stdin.setEncoding('utf8');",
            "let buf = '';",
            "process.stdin.on('data', (chunk) => {",
            '  buf += chunk;',
            '  let nl = buf.indexOf("\\n");',
            '  while (nl !== -1) {',
            '    const line = buf.slice(0, nl);',
            '    buf = buf.slice(nl + 1);',
            '    if (line.trim() !== "") {',
            '      const message = JSON.parse(line);',
            "      if (message.method === 'initialize') {",
            "        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-11-25', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'luminila-mcp', version: '1.0.0' } } }) + '\\n');",
            '        setTimeout(() => process.exit(3), 40);',
            '      }',
            '    }',
            '    nl = buf.indexOf("\\n");',
            '  }',
            '});',
        ]);
        const result = await runBridge(['--server', server, 'call', 'get_store_overview', '{"days":7}']);
        assert.equal(result.code, 2, result.stderr);
        assert.deepEqual(singleJsonLine(result.stdout), {
            ok: false,
            tool: 'get_store_overview',
            error: {
                code: 'BRIDGE_SERVER_EXIT',
                message: 'The MCP server exited before responding.',
            },
        });
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

// ---------------------------------------------------------------------------
// AC5 — bridge bad inline args and options-after-subcommand never spawn
// ---------------------------------------------------------------------------

test('swarm-b: bridge empty inline args and misplaced options exit 2 without spawning', async () => {
    const dir = makeTempDir();
    try {
        const logEmpty = path.join(dir, 'empty.jsonl');
        const logSpace = path.join(dir, 'space.jsonl');
        const logUsage = path.join(dir, 'usage.jsonl');

        const [emptyInline, spaceInline, misplacedOption] = await Promise.all([
            runBridge(['--server', FIXTURE_REL, 'call', 'get_store_overview', ''], {
                env: { FAKE_MCP_MODE: 'normal', FAKE_MCP_LOG: logEmpty },
            }),
            runBridge(['--server', FIXTURE_REL, 'call', 'get_store_overview', '   \t '], {
                env: { FAKE_MCP_MODE: 'normal', FAKE_MCP_LOG: logSpace },
            }),
            runBridge(['--server', FIXTURE_REL, 'tools', '--protocol', '2026-07-28'], {
                env: { FAKE_MCP_MODE: 'normal', FAKE_MCP_LOG: logUsage },
            }),
        ]);

        for (const [label, result] of [
            ['empty', emptyInline],
            ['space', spaceInline],
        ] as Array<[string, RunResult]>) {
            assert.equal(result.code, 2, label);
            assert.deepEqual(singleJsonLine(result.stdout), {
                ok: false,
                tool: 'get_store_overview',
                error: { code: 'BRIDGE_BAD_ARGS', message: 'Tool arguments must be a JSON object.' },
            });
        }

        assert.equal(misplacedOption.code, 2);
        const usageEnvelope = singleJsonLine(misplacedOption.stdout);
        assert.equal(usageEnvelope.ok, false);
        assert.deepEqual(usageEnvelope.error, {
            code: 'BRIDGE_USAGE',
            message: 'Invalid argument for tools: --protocol',
        });
        assert.equal(
            usageEnvelope.usage,
            'node mcp/bridge.mjs [--server <entry>] [--protocol legacy|2026-07-28] [--timeout-ms <n>] <tools|call|config> [args]'
        );

        assert.equal(existsSync(logEmpty), false, 'empty inline args must not spawn a server');
        assert.equal(existsSync(logSpace), false, 'space inline args must not spawn a server');
        assert.equal(existsSync(logUsage), false, 'usage error must not spawn a server');
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

// ---------------------------------------------------------------------------
// AC8 — verifier gating edges
// ---------------------------------------------------------------------------

test('swarm-b: verify-mcp-live gating env-flag, partial env and URL normalization edges', async () => {
    const unreachable: Record<string, string | undefined> = {
        PB_SUPERUSER_EMAIL: 'dummy@example.test',
        PB_SUPERUSER_PASSWORD: 'dummy-password',
        ACCOUNT_EMAIL: MIN_ACCOUNT,
        PB_URL: 'http://127.0.0.1:1',
    };
    const runVerifier = (
        args: string[],
        overrides: Record<string, string | undefined>
    ): Promise<RunResult> =>
        runProcess(process.execPath, ['--import', 'tsx', VERIFY_SCRIPT, ...args], {
            cwd: REPO_ROOT,
            env: cleanEnv(overrides),
            input: '',
            timeoutMs: 60000,
        });

    const [flagTrue, flagZero, partialEnv, trailingSlash] = await Promise.all([
        runVerifier([], { ...unreachable, LUMINILA_MCP_REQUIRE_LIVE: ' TRUE ' }),
        runVerifier([], { ...unreachable, LUMINILA_MCP_REQUIRE_LIVE: '0' }),
        runVerifier(['--require-live'], {
            PB_SUPERUSER_EMAIL: 'only@example.test',
            ACCOUNT_EMAIL: '   ',
        }),
        runVerifier(['--require-live'], { ...unreachable, PB_URL: 'http://127.0.0.1:1///' }),
    ]);

    assert.equal(flagTrue.code, 3, flagTrue.stderr);
    assert.ok(
        flagTrue.stdout.includes(
            'LIVE_CHECK_BLOCKED: PocketBase is not reachable at http://127.0.0.1:1/api/health'
        ),
        flagTrue.stdout
    );

    assert.equal(flagZero.code, 0, flagZero.stderr);
    assert.ok(
        flagZero.stdout.includes(
            'SKIP verify-mcp-live: PocketBase is not reachable at http://127.0.0.1:1/api/health'
        ),
        flagZero.stdout
    );
    assert.equal(flagZero.stdout.includes('LIVE_CHECK_BLOCKED'), false);

    assert.equal(partialEnv.code, 3, partialEnv.stderr);
    assert.ok(
        partialEnv.stdout.includes('LIVE_CHECK_BLOCKED: missing env PB_SUPERUSER_PASSWORD, ACCOUNT_EMAIL'),
        partialEnv.stdout
    );
    assert.equal(partialEnv.stdout.includes('PocketBase'), false, 'missing env must short-circuit health probe');

    assert.equal(trailingSlash.code, 3, trailingSlash.stderr);
    assert.ok(
        trailingSlash.stdout.includes(
            'LIVE_CHECK_BLOCKED: PocketBase is not reachable at http://127.0.0.1:1/api/health'
        ),
        trailingSlash.stdout
    );
    assert.ok(!trailingSlash.stdout.includes('1///'));
});

// ---------------------------------------------------------------------------
// AC7 — env template comment-only section and package script integrity
// ---------------------------------------------------------------------------

test('swarm-b: env.example MCP section is comment-only and package test chain is single-appended', () => {
    const envRaw = readFileSync(path.join(REPO_ROOT, 'env.example.txt'), 'utf8').replace(/\r\n/g, '\n');
    const marker = '# ===========================================\n# MCP SERVER (Optional - Gemini CLI / Antigravity / Task-mode bridge)';
    const index = envRaw.indexOf(marker);
    assert.ok(index > 0, 'MCP section marker must exist');
    const section = envRaw.slice(index);
    const nonEmptyLines = section.split('\n').filter((line) => line.trim() !== '');
    for (const line of nonEmptyLines) {
        assert.ok(line.trimStart().startsWith('#'), `uncommented line in MCP section: ${line}`);
    }
    for (const key of [
        'PB_URL',
        'ACCOUNT_EMAIL',
        'NEXT_PUBLIC_ACCOUNT_EMAIL',
        'POCKETBASE_SUPERUSER_EMAIL',
        'POCKETBASE_SUPERUSER_PASSWORD',
        'PB_ADMIN_EMAIL',
        'PB_ADMIN_PASSWORD',
        'LUMINILA_MCP_PROFILE',
        'LUMINILA_MCP_ENABLE_WRITES',
        'LUMINILA_MCP_ACTOR',
        'LUMINILA_MCP_TIMEOUT_MS',
    ]) {
        const matches = section.match(new RegExp(`^# ${key}=`, 'gm')) ?? [];
        assert.equal(matches.length, 1, `expected exactly one commented ${key} entry, got ${matches.length}`);
    }

    const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as {
        scripts?: Record<string, string>;
    };
    const scripts = pkg.scripts ?? {};
    const testChain = scripts.test ?? '';
    const countOccurrences = (haystack: string, needle: string): number => haystack.split(needle).length - 1;
    assert.equal(countOccurrences(testChain, 'tsx src/scripts/test-mcp-server.ts'), 1);
    assert.equal(countOccurrences(testChain, 'tsx src/scripts/test-mcp-bridge.ts'), 1);
    assert.equal(scripts['test:mcp'], 'tsx src/scripts/test-mcp-server.ts && tsx src/scripts/test-mcp-bridge.ts');
    assert.equal(scripts['verify:mcp'], 'tsx src/scripts/verify-mcp-live.ts');
    for (const relative of [
        'src/scripts/test-mcp-server.ts',
        'src/scripts/test-mcp-bridge.ts',
        'src/scripts/verify-mcp-live.ts',
    ]) {
        assert.equal(existsSync(path.join(REPO_ROOT, relative)), true, `missing ${relative}`);
    }
});
