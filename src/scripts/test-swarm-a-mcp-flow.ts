/**
 * Swarm Phase 4 — competing test writer A (behavior + integration).
 *
 * Marker: swarm-a.
 * Run from the tests-a worktree:
 *   node --import tsx src/scripts/test-swarm-a-mcp-flow.ts
 *
 * This suite is deliberately independent of src/scripts/test-mcp-server.ts and
 * src/scripts/test-mcp-bridge.ts. It exercises cross-module behavior over real
 * child processes (launcher, server, bridge, verifier) plus the composed
 * createMcpHandler + createLuminilaBackend + resolveMcpConfig path with fake
 * clients. No PocketBase, no network services, no browser.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { resolveMcpConfig } from '../../mcp/config';
import type { McpConfig } from '../../mcp/config';
import { createMcpHandler, MAX_LINE_BYTES, SUPPORTED_VERSIONS } from '../../mcp/protocol';
import type { McpBackend, McpToolDescriptor, ToolCallOutcome } from '../../mcp/protocol';
import { BACKEND_UNAVAILABLE_TEXT, createLuminilaBackend } from '../../mcp/runtime';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const LAUNCHER = path.join(REPO_ROOT, 'mcp', 'launcher.mjs');
const BRIDGE = path.join(REPO_ROOT, 'mcp', 'bridge.mjs');
const VERIFY_SCRIPT = path.join(REPO_ROOT, 'src', 'scripts', 'verify-mcp-live.ts');
const README_PATH = path.join(REPO_ROOT, 'mcp', 'README.md');
const ENV_EXAMPLE_PATH = path.join(REPO_ROOT, 'env.example.txt');
const EXAMPLE_CONFIG_PATH = path.join(REPO_ROOT, 'mcp', 'gemini-config.example.json');
const PACKAGE_JSON_PATH = path.join(REPO_ROOT, 'package.json');

const MIN_ACCOUNT = 'fixture-admin@swarm.invalid';
const CONTRACT_MAX_LINE_BYTES = 1_048_576;
const SERVER_INFO = { name: 'luminila-mcp', version: '1.0.0' };
const CAPABILITIES = { tools: { listChanged: false } };
const BACKEND_UNAVAILABLE = 'The data store is unavailable. Check the MCP server configuration and try again.';

const READ_TOOLS = [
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
] as const;
const WRITE_TOOLS = ['create_customer', 'add_order_note'] as const;
const ALL_TOOLS = [...READ_TOOLS, ...WRITE_TOOLS] as const;

const TOOL_TITLES: Record<string, string> = {
    get_store_overview: 'Store overview',
    search_products: 'Search products',
    get_low_stock: 'Low-stock variants',
    search_customers: 'Search customers',
    list_orders: 'List sales orders',
    get_order: 'Get sales order',
    list_invoices: 'List invoices',
    get_sales_report: 'Sales report',
    get_expenses_summary: 'Expenses summary',
    get_record_details: 'Get product record by id',
    create_customer: 'Create customer',
    add_order_note: 'Append internal order note',
};

const CONFIRM_SCHEMA = {
    type: 'boolean',
    const: true,
    description: 'Must be true to confirm this write.',
};

const META_2026 = {
    _meta: {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientCapabilities': {},
    },
};

function metaFor(version: string): { _meta: Record<string, unknown> } {
    return {
        _meta: {
            'io.modelcontextprotocol/protocolVersion': version,
            'io.modelcontextprotocol/clientCapabilities': {},
        },
    };
}

const EXPECTED_PARSE_ERROR = {
    code: -32700,
    message: 'Parse error.',
    data: { code: 'PARSE_ERROR' },
};
const EXPECTED_BATCH_ERROR = {
    code: -32600,
    message: 'Invalid Request.',
    data: { code: 'BATCH_NOT_SUPPORTED' },
};
const EXPECTED_METHOD_NOT_FOUND = {
    code: -32601,
    message: 'Method not found.',
    data: { code: 'METHOD_NOT_FOUND' },
};
const EXPECTED_INVALID_PARAMS = {
    code: -32602,
    message: 'Invalid params.',
    data: { code: 'INVALID_PARAMS' },
};
const EXPECTED_TOOL_NOT_AVAILABLE = {
    code: -32602,
    message: 'Tool is not available.',
    data: { code: 'TOOL_NOT_AVAILABLE' },
};
const EXPECTED_CONFIRM_REQUIRED = {
    code: -32602,
    message: 'Write tools require confirm: true.',
    data: { code: 'CONFIRM_REQUIRED' },
};
const EXPECTED_INTERNAL_ERROR = {
    code: -32603,
    message: 'Internal error.',
    data: { code: 'INTERNAL_ERROR' },
};
const EXPECTED_UNSUPPORTED_VERSION = {
    code: -32602,
    message: 'Unsupported protocol version.',
    data: { code: 'UNSUPPORTED_PROTOCOL_VERSION', supportedVersions: [...SUPPORTED_VERSIONS] },
};

// ---------------------------------------------------------------------------
// Process + environment helpers
// ---------------------------------------------------------------------------

const STRIPPED_ENV_KEYS = new Set([
    'PB_URL',
    'NEXT_PUBLIC_POCKETBASE_URL',
    'POCKETBASE_URL',
    'NEXT_PUBLIC_ACCOUNT_EMAIL',
    'ACCOUNT_EMAIL',
    'POCKETBASE_SUPERUSER_EMAIL',
    'POCKETBASE_SUPERUSER_PASSWORD',
    'PB_SUPERUSER_EMAIL',
    'PB_SUPERUSER_PASSWORD',
    'PB_ADMIN_EMAIL',
    'PB_ADMIN_PASSWORD',
    'TENANT_MODE',
    'NEXT_PUBLIC_TENANT_MODE',
]);

function applyOverrides(env: NodeJS.ProcessEnv, overrides: Record<string, string | undefined>): void {
    for (const [key, value] of Object.entries(overrides)) {
        if (value === undefined) delete env[key];
        else env[key] = value;
    }
}

/** Copy the process env with all MCP/PB/secret-looking keys removed. */
function cleanBaseEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const key of Object.keys(env)) {
        if (
            STRIPPED_ENV_KEYS.has(key) ||
            key.startsWith('LUMINILA_MCP_') ||
            key.startsWith('FAKE_MCP_') ||
            /(PASSWORD|SECRET|TOKEN|KEY)$/i.test(key)
        ) {
            delete env[key];
        }
    }
    return env;
}

function minimalLauncherEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
    const env = cleanBaseEnv();
    env.ACCOUNT_EMAIL = MIN_ACCOUNT;
    env.LUMINILA_MCP_PROFILE = 'analyst';
    env.LUMINILA_MCP_ENABLE_WRITES = '0';
    applyOverrides(env, overrides);
    return env;
}

function minimalBridgeEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
    const env = cleanBaseEnv();
    env.ACCOUNT_EMAIL = MIN_ACCOUNT;
    env.LUMINILA_MCP_PROFILE = 'analyst';
    env.LUMINILA_MCP_ENABLE_WRITES = '0';
    applyOverrides(env, overrides);
    return env;
}

interface ProcessResult {
    code: number | null;
    signal: NodeJS.Signals | null;
    stdout: string;
    stderr: string;
}

interface RunProcessOptions {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    input?: string;
    timeoutMs?: number;
}

function runProcess(command: string, args: string[], options: RunProcessOptions = {}): Promise<ProcessResult> {
    return new Promise<ProcessResult>((resolve, reject) => {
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
        child.stdin.on('error', () => {});
        const timer = setTimeout(() => {
            child.kill();
            reject(new Error(`[swarm-a] process timed out: ${command} ${args.join(' ')}`));
        }, options.timeoutMs ?? 90000);
        child.on('error', (error) => {
            clearTimeout(timer);
            reject(error);
        });
        child.on('close', (code, signal) => {
            clearTimeout(timer);
            resolve({ code, signal, stdout, stderr });
        });
        if (options.input !== undefined) child.stdin.write(options.input);
        child.stdin.end();
    });
}

function requestLine(id: number | string, method: string, params?: unknown): string {
    const message: Record<string, unknown> = { jsonrpc: '2.0', id, method };
    if (params !== undefined) message.params = params;
    return JSON.stringify(message);
}

function nonEmptyLines(text: string): string[] {
    return text.split(/\r?\n/).filter((line) => line.trim().length > 0);
}

function assertNoStackOrSecret(text: string, label: string, forbidden: string[] = []): void {
    assert.ok(!text.includes(' at '), `[swarm-a] ${label} contains stack frame text: ${text.slice(0, 400)}`);
    assert.ok(!text.includes('.ts:'), `[swarm-a] ${label} contains source path: ${text.slice(0, 400)}`);
    assert.ok(!text.includes('account_email='), `[swarm-a] ${label} contains filter text`);
    for (const value of forbidden) {
        assert.ok(!text.includes(value), `[swarm-a] ${label} contains forbidden value ${value}`);
    }
}

// ---------------------------------------------------------------------------
// Interactive launcher session (real child process over stdio)
// ---------------------------------------------------------------------------

type RpcLine = Record<string, unknown>;

interface Waiter {
    resolve: (line: RpcLine) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
}

function startLauncherSession(options: { cwd?: string; env: NodeJS.ProcessEnv }) {
    const child = spawn(process.execPath, [LAUNCHER], {
        cwd: options.cwd ?? REPO_ROOT,
        env: options.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
    });
    child.stdin.on('error', () => {});
    let stdoutBuffer = '';
    let stderrText = '';
    let parsedCount = 0;
    let exited = false;
    let exitCode: number | null = null;
    const queue: RpcLine[] = [];
    const waiters: Waiter[] = [];
    const badLines: string[] = [];

    const deliver = (line: RpcLine): void => {
        parsedCount += 1;
        const waiter = waiters.shift();
        if (waiter) {
            clearTimeout(waiter.timer);
            waiter.resolve(line);
        } else {
            queue.push(line);
        }
    };

    const handleRawLine = (raw: string): void => {
        const trimmedCr = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
        if (trimmedCr.trim().length === 0) {
            badLines.push(`blank-line:${JSON.stringify(raw)}`);
            return;
        }
        let parsed: unknown;
        try {
            parsed = JSON.parse(trimmedCr);
        } catch {
            badLines.push(`invalid-json:${trimmedCr.slice(0, 160)}`);
            return;
        }
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
            badLines.push(`non-object:${trimmedCr.slice(0, 160)}`);
            return;
        }
        deliver(parsed as RpcLine);
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
        stdoutBuffer += chunk;
        let newline = stdoutBuffer.indexOf('\n');
        while (newline !== -1) {
            const raw = stdoutBuffer.slice(0, newline);
            stdoutBuffer = stdoutBuffer.slice(newline + 1);
            handleRawLine(raw);
            newline = stdoutBuffer.indexOf('\n');
        }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
        stderrText += chunk;
    });

    const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
        child.on('close', (code, signal) => {
            if (stdoutBuffer.length > 0) {
                handleRawLine(stdoutBuffer);
                stdoutBuffer = '';
            }
            exited = true;
            exitCode = code;
            while (waiters.length > 0) {
                const waiter = waiters.shift() as Waiter;
                clearTimeout(waiter.timer);
                waiter.reject(
                    new Error(
                        `[swarm-a] launcher exited (code=${String(code)}) before response; stderr=${stderrText.slice(0, 500)}`
                    )
                );
            }
            resolve({ code, signal });
        });
    });

    const nextLine = (label: string, timeoutMs = 60000): Promise<RpcLine> => {
        const queued = queue.shift();
        if (queued) return Promise.resolve(queued);
        if (exited) {
            return Promise.reject(
                new Error(
                    `[swarm-a] launcher already exited (code=${String(exitCode)}) before ${label}; stderr=${stderrText.slice(0, 500)}`
                )
            );
        }
        return new Promise<RpcLine>((resolve, reject) => {
            const waiter: Waiter = {
                resolve,
                reject,
                timer: setTimeout(() => {
                    const index = waiters.indexOf(waiter);
                    if (index !== -1) waiters.splice(index, 1);
                    reject(
                        new Error(
                            `[swarm-a] timed out waiting for ${label}; parsed=${parsedCount}; stderr=${stderrText.slice(0, 500)}`
                        )
                    );
                }, timeoutMs),
            };
            waiters.push(waiter);
        });
    };

    return {
        nextLine,
        exitPromise,
        sendRaw: (text: string): void => {
            child.stdin.write(text);
        },
        sendLine: (line: string): void => {
            child.stdin.write(line.endsWith('\n') ? line : `${line}\n`);
        },
        end: (): void => {
            try {
                child.stdin.end();
            } catch {
                // already closed
            }
        },
        kill: (): void => {
            if (!exited) child.kill();
        },
        badLines,
        get stderrText(): string {
            return stderrText;
        },
        get parsedCount(): number {
            return parsedCount;
        },
        get unconsumedCount(): number {
            return queue.length;
        },
        get exited(): boolean {
            return exited;
        },
    };
}

// ---------------------------------------------------------------------------
// Descriptor helpers
// ---------------------------------------------------------------------------

function expectedAnnotations(name: string): Record<string, unknown> {
    if ((READ_TOOLS as readonly string[]).includes(name)) {
        return {
            title: TOOL_TITLES[name],
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false,
        };
    }
    if (name === 'create_customer') {
        return {
            title: TOOL_TITLES[name],
            readOnlyHint: false,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false,
        };
    }
    return {
        title: TOOL_TITLES[name],
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
    };
}

function assertDescriptorShape(tool: unknown, name: string, mode: 'full' | '2024'): void {
    assert.ok(typeof tool === 'object' && tool !== null, `[swarm-a] descriptor for ${name} is not an object`);
    const record = tool as Record<string, unknown>;
    assert.equal(record.name, name);
    if (mode === '2024') {
        assert.deepEqual(Object.keys(record).sort(), ['description', 'inputSchema', 'name']);
    } else {
        assert.deepEqual(Object.keys(record).sort(), [
            'annotations',
            'description',
            'inputSchema',
            'name',
            'title',
        ]);
        assert.equal(record.title, TOOL_TITLES[name]);
        assert.deepEqual(record.annotations, expectedAnnotations(name));
    }
    assert.equal(typeof record.description, 'string');
    assert.ok((record.description as string).length > 0);
    const schema = record.inputSchema as Record<string, unknown>;
    assert.equal(typeof schema, 'object');
    assert.equal(schema.$schema, 'https://json-schema.org/draft/2020-12/schema');
    assert.equal(schema.type, 'object');
    assert.equal(schema.additionalProperties, false);
    const serialized = JSON.stringify(schema);
    assert.ok(serialized.length < 20000, `[swarm-a] schema for ${name} is too large (${serialized.length})`);
    const refs = Array.from(serialized.matchAll(/"\$ref":"([^"]*)"/g)).map((match) => match[1]);
    for (const ref of refs) {
        assert.ok(ref.startsWith('#'), `[swarm-a] schema for ${name} has external $ref: ${ref}`);
    }
    const isWrite = (WRITE_TOOLS as readonly string[]).includes(name);
    if (isWrite) {
        const properties = schema.properties as Record<string, unknown>;
        assert.deepEqual(properties.confirm, CONFIRM_SCHEMA);
        const required = schema.required as unknown[];
        assert.ok(required.includes('confirm'), `[swarm-a] ${name} required must include confirm`);
    }
}

function assertDescriptorList(tools: unknown, expectedNames: readonly string[], mode: 'full' | '2024'): void {
    assert.ok(Array.isArray(tools), '[swarm-a] tools must be an array');
    const list = tools as unknown[];
    assert.deepEqual(
        list.map((tool) => (tool as Record<string, unknown>).name),
        [...expectedNames]
    );
    for (const tool of list) {
        const record = tool as Record<string, unknown>;
        assertDescriptorShape(record, String(record.name), mode);
    }
}

function assertResultError(response: Record<string, unknown>, id: number | string | null, error: Record<string, unknown>): void {
    assert.deepEqual(response, { jsonrpc: '2.0', id, error });
}

// ---------------------------------------------------------------------------
// 1. Real launcher full protocol session
// ---------------------------------------------------------------------------

test('swarm-a: real launcher full stdio protocol session (PB-env-free, foreign cwd)', async () => {
    assert.equal(BACKEND_UNAVAILABLE_TEXT, BACKEND_UNAVAILABLE);
    assert.equal(MAX_LINE_BYTES, CONTRACT_MAX_LINE_BYTES, '[swarm-a] line cap must match contract 1 MiB');
    const session = startLauncherSession({ cwd: os.tmpdir(), env: minimalLauncherEnv() });
    const consumedIds: Array<number | string | null> = [];
    let nextId = 1;

    const consume = async (label: string, expectedId: number | string | null): Promise<RpcLine> => {
        const line = await session.nextLine(label);
        consumedIds.push(expectedId);
        assert.equal(line.jsonrpc, '2.0', `[swarm-a] ${label}: jsonrpc must be 2.0`);
        assert.equal(line.id, expectedId, `[swarm-a] ${label}: unexpected id; line=${JSON.stringify(line).slice(0, 300)}`);
        assert.deepEqual(
            Object.keys(line).sort(),
            line.error ? ['error', 'id', 'jsonrpc'] : ['id', 'jsonrpc', 'result'],
            `[swarm-a] ${label}: unexpected response keys`
        );
        return line;
    };

    const rpcCall = async (
        method: string,
        params?: unknown
    ): Promise<{ id: number; line: RpcLine; result?: Record<string, unknown>; error?: Record<string, unknown> }> => {
        const id = nextId;
        nextId += 1;
        const message: Record<string, unknown> = { jsonrpc: '2.0', id, method };
        if (params !== undefined) message.params = params;
        session.sendLine(JSON.stringify(message));
        const line = await consume(`${method} id=${id}`, id);
        return {
            id,
            line,
            result: line.result as Record<string, unknown> | undefined,
            error: line.error as Record<string, unknown> | undefined,
        };
    };

    try {
        // server/discover — exact golden payload without handshake or metadata.
        const discover = await rpcCall('server/discover');
        assert.deepEqual(discover.line, {
            jsonrpc: '2.0',
            id: discover.id,
            result: {
                protocolVersion: '2026-07-28',
                supportedVersions: ['2026-07-28', '2025-11-25', '2025-06-18', '2024-11-05'],
                capabilities: CAPABILITIES,
                serverInfo: SERVER_INFO,
                resultType: 'complete',
            },
        });

        // ping — {} always, no metadata.
        const ping = await rpcCall('ping');
        assert.deepEqual(ping.result, {});

        // Stateless 2026-07-28 tools/list with no prior initialize.
        const list2026 = await rpcCall('tools/list', META_2026);
        assert.deepEqual(Object.keys(list2026.result ?? {}).sort(), ['resultType', 'tools']);
        assert.equal(list2026.result?.resultType, 'complete');
        assertDescriptorList(list2026.result?.tools, READ_TOOLS, 'full');

        // tools/call without credentials -> fixed BACKEND_UNAVAILABLE (no throw, no network).
        const callRead = await rpcCall('tools/call', {
            name: 'get_store_overview',
            arguments: { days: 7 },
            ...META_2026,
        });
        assert.deepEqual(callRead.result, {
            content: [{ type: 'text', text: BACKEND_UNAVAILABLE }],
            isError: true,
            resultType: 'complete',
        });

        // Hidden write tool in analyst/0 -> TOOL_NOT_AVAILABLE before any backend I/O.
        const hiddenWrite = await rpcCall('tools/call', {
            name: 'create_customer',
            arguments: { name: 'Swarm A', phone: '+919999900002', confirm: true },
            ...META_2026,
        });
        assertResultError(hiddenWrite.line, hiddenWrite.id, EXPECTED_TOOL_NOT_AVAILABLE);

        // Unknown argument rejected with exact data.field.
        const unknownArg = await rpcCall('tools/call', {
            name: 'get_store_overview',
            arguments: { days: 7, extraThing: true },
            ...META_2026,
        });
        assertResultError(unknownArg.line, unknownArg.id, {
            code: -32602,
            message: 'Invalid arguments.',
            data: { code: 'UNKNOWN_ARGUMENT', field: 'extraThing' },
        });

        // Zod failure over the real wire -> INVALID_ARGUMENTS with bounded issues.
        const badArgs = await rpcCall('tools/call', {
            name: 'get_store_overview',
            arguments: { days: 0 },
            ...META_2026,
        });
        assert.equal(badArgs.error?.code, -32602);
        assert.equal(badArgs.error?.message, 'Invalid arguments.');
        const badData = badArgs.error?.data as Record<string, unknown>;
        assert.equal(badData.code, 'INVALID_ARGUMENTS');
        const badIssues = badData.issues as Array<{ path: string; message: string }>;
        assert.ok(Array.isArray(badIssues) && badIssues.length >= 1 && badIssues.length <= 5);
        assert.equal(badIssues[0].path, 'days');
        assert.equal(typeof badIssues[0].message, 'string');
        assert.ok(badIssues[0].message.length > 0);

        // Non-string reserved protocolVersion under _meta is INVALID_PARAMS on ping too.
        const pingBadMeta = await rpcCall('ping', {
            _meta: { 'io.modelcontextprotocol/protocolVersion': 123 },
        });
        assertResultError(pingBadMeta.line, pingBadMeta.id, EXPECTED_INVALID_PARAMS);

        // Namespaced keys win over malformed legacy keys for both metadata fields.
        const precedence = await rpcCall('tools/list', {
            _meta: {
                'io.modelcontextprotocol/protocolVersion': '2026-07-28',
                protocolVersion: 123,
                'io.modelcontextprotocol/clientCapabilities': {},
                clientCapabilities: 'not-an-object',
            },
        });
        assert.equal(precedence.result?.resultType, 'complete');
        assertDescriptorList(precedence.result?.tools, READ_TOOLS, 'full');

        // Legacy capabilities key is active when the namespaced key is absent and must be an object.
        const legacyCapsMalformed = await rpcCall('tools/list', {
            _meta: {
                'io.modelcontextprotocol/protocolVersion': '2026-07-28',
                clientCapabilities: [],
            },
        });
        assertResultError(legacyCapsMalformed.line, legacyCapsMalformed.id, EXPECTED_INVALID_PARAMS);

        // Notification-form calls never execute and never produce output.
        session.sendRaw(
            `${JSON.stringify({
                jsonrpc: '2.0',
                method: 'tools/call',
                params: { name: 'get_store_overview', arguments: { days: 7 }, ...META_2026 },
            })}\n`
        );
        session.sendRaw(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
        session.sendRaw(
            `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 99 } })}\n`
        );
        session.sendRaw(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/unknown/probe' })}\n`);
        const afterNotifications = await rpcCall('ping');
        assert.deepEqual(afterNotifications.result, {});

        // Framing errors and recovery on the same stream.
        session.sendLine('not json {');
        const parseError = await consume('invalid JSON', null);
        assert.deepEqual(
            { jsonrpc: parseError.jsonrpc, id: parseError.id, error: parseError.error },
            { jsonrpc: '2.0', id: null, error: EXPECTED_PARSE_ERROR }
        );

        session.sendLine('[{"jsonrpc":"2.0","id":90,"method":"ping"}]');
        const batchError = await consume('batch array', null);
        assert.deepEqual(
            { jsonrpc: batchError.jsonrpc, id: batchError.id, error: batchError.error },
            { jsonrpc: '2.0', id: null, error: EXPECTED_BATCH_ERROR }
        );

        session.sendRaw('\n   \n\r\n');
        const afterBlank = await rpcCall('ping');
        assert.deepEqual(afterBlank.result, {});

        const unknownMethod = await rpcCall('resources/list');
        assertResultError(unknownMethod.line, unknownMethod.id, EXPECTED_METHOD_NOT_FOUND);

        const notificationWithId = await rpcCall('notifications/initialized');
        assertResultError(notificationWithId.line, notificationWithId.id, EXPECTED_METHOD_NOT_FOUND);

        // Legacy 2025-11-25 handshake -> full descriptors, no resultType.
        const init2025 = await rpcCall('initialize', {
            protocolVersion: '2025-11-25',
            capabilities: {},
            clientInfo: { name: 'swarm-a', version: '1.0.0' },
        });
        assert.deepEqual(init2025.result, {
            protocolVersion: '2025-11-25',
            capabilities: CAPABILITIES,
            serverInfo: SERVER_INFO,
        });
        const listLegacy2025 = await rpcCall('tools/list', {});
        assert.deepEqual(Object.keys(listLegacy2025.result ?? {}), ['tools']);
        assertDescriptorList(listLegacy2025.result?.tools, READ_TOOLS, 'full');

        // 2024-11-05 handshake -> minimal descriptors.
        const init2024 = await rpcCall('initialize', { protocolVersion: '2024-11-05' });
        assert.deepEqual(init2024.result, {
            protocolVersion: '2024-11-05',
            capabilities: CAPABILITIES,
            serverInfo: SERVER_INFO,
        });
        const listLegacy2024 = await rpcCall('tools/list', {});
        assert.deepEqual(Object.keys(listLegacy2024.result ?? {}), ['tools']);
        assertDescriptorList(listLegacy2024.result?.tools, READ_TOOLS, '2024');

        // _meta 2026 wins over the 2024 handshake for one request.
        const listMetaWins = await rpcCall('tools/list', META_2026);
        assert.equal(listMetaWins.result?.resultType, 'complete');
        assertDescriptorList(listMetaWins.result?.tools, READ_TOOLS, 'full');

        // Unsupported _meta version -> exact error with supportedVersions list.
        const unsupported = await rpcCall('tools/call', {
            name: 'get_store_overview',
            arguments: { days: 7 },
            ...metaFor('1999-01-01'),
        });
        assertResultError(unsupported.line, unsupported.id, EXPECTED_UNSUPPORTED_VERSION);

        // Non-string handshake protocolVersion -> INVALID_PARAMS.
        const initNonString = await rpcCall('initialize', { protocolVersion: 5 });
        assertResultError(initNonString.line, initNonString.id, EXPECTED_INVALID_PARAMS);

        // Plain legacy _meta key remains tolerated.
        const legacyMeta = await rpcCall('tools/list', { _meta: { protocolVersion: '2025-11-25' } });
        assert.deepEqual(Object.keys(legacyMeta.result ?? {}), ['tools']);
        assertDescriptorList(legacyMeta.result?.tools, READ_TOOLS, 'full');

        // Missing initialize protocolVersion selects primary 2026-07-28 with resultType.
        const initMissing = await rpcCall('initialize', {});
        assert.deepEqual(initMissing.result, {
            protocolVersion: '2026-07-28',
            capabilities: CAPABILITIES,
            serverInfo: SERVER_INFO,
            resultType: 'complete',
        });
        // Unsupported string initialize also selects primary.
        const initUnsupportedString = await rpcCall('initialize', { protocolVersion: '1999-01-01' });
        assert.deepEqual(initUnsupportedString.result, {
            protocolVersion: '2026-07-28',
            capabilities: CAPABILITIES,
            serverInfo: SERVER_INFO,
            resultType: 'complete',
        });
        // Handshake now 2026-07-28 -> tools/list without _meta carries resultType.
        const listFromHandshake = await rpcCall('tools/list', {});
        assert.equal(listFromHandshake.result?.resultType, 'complete');
        assertDescriptorList(listFromHandshake.result?.tools, READ_TOOLS, 'full');

        // A line one byte over the 1 MiB cap emits one MESSAGE_TOO_LARGE and resynchronizes.
        session.sendRaw(`${'x'.repeat(CONTRACT_MAX_LINE_BYTES + 1)}\n`);
        const tooLarge = await consume('over-cap line', null);
        assert.deepEqual(tooLarge.error, {
            code: -32600,
            message: 'Message too large.',
            data: { code: 'MESSAGE_TOO_LARGE', maxBytes: CONTRACT_MAX_LINE_BYTES },
        });
        const afterTooLarge = await rpcCall('ping');
        assert.deepEqual(afterTooLarge.result, {});

        // Final pending buffer at EOF: exact MAX_LINE_BYTES line ending in CR with no LF.
        const finalId = nextId;
        nextId += 1;
        const skeleton = JSON.stringify({
            jsonrpc: '2.0',
            id: finalId,
            method: 'ping',
            params: { pad: '' },
        });
        const padLength = CONTRACT_MAX_LINE_BYTES - Buffer.byteLength(skeleton, 'utf8');
        assert.ok(padLength > 200);
        const exactMaxLine = JSON.stringify({
            jsonrpc: '2.0',
            id: finalId,
            method: 'ping',
            params: { pad: 'x'.repeat(padLength) },
        });
        assert.equal(Buffer.byteLength(exactMaxLine, 'utf8'), CONTRACT_MAX_LINE_BYTES);
        session.sendRaw(`${exactMaxLine}\r`);
        session.end();
        const finalLine = await consume('EOF pending exact-MAX CR line', finalId);
        assert.deepEqual(finalLine.result, {});

        const exit = await session.exitPromise;
        assert.equal(exit.code, 0, `[swarm-a] launcher exit code; stderr=${session.stderrText.slice(0, 600)}`);
        assert.equal(session.badLines.length, 0, `[swarm-a] bad stdout lines: ${session.badLines.join(' | ')}`);
        assert.equal(session.unconsumedCount, 0, '[swarm-a] unexpected extra stdout lines');
        assert.equal(session.parsedCount, consumedIds.length, '[swarm-a] parsed line count mismatch');
        assert.ok(!session.stderrText.includes('CANARY'), '[swarm-a] stderr leaked a canary');
        assert.ok(session.stderrText.length < 4000, '[swarm-a] stderr unexpectedly large');
    } finally {
        session.kill();
    }
});

// ---------------------------------------------------------------------------
// 2. Real launcher backend failure with canary credentials
// ---------------------------------------------------------------------------

test('swarm-a: real launcher backend failure with canary credentials stays alive and redacts', async () => {
    const canary = 'CANARY-swarm-a-pw-7d1e4b90';
    const adminCanary = 'CANARY-swarm-a-admin-0f2c6e11';
    const env = minimalLauncherEnv({
        PB_URL: 'http://127.0.0.1:1',
        POCKETBASE_SUPERUSER_EMAIL: 'fixture-superuser@swarm.invalid',
        POCKETBASE_SUPERUSER_PASSWORD: canary,
        PB_ADMIN_PASSWORD: adminCanary,
    });
    const session = startLauncherSession({ cwd: os.tmpdir(), env });
    try {
        const callId = 1;
        const pingId = 2;
        session.sendLine(
            requestLine(callId, 'tools/call', {
                name: 'get_store_overview',
                arguments: { days: 7 },
                ...META_2026,
            })
        );
        session.sendLine(requestLine(pingId, 'ping'));
        const first = await session.nextLine('first response');
        const second = await session.nextLine('second response');
        const byId = new Map<number, RpcLine>([
            [first.id as number, first],
            [second.id as number, second],
        ]);
        assert.deepEqual([...byId.keys()].sort(), [callId, pingId]);
        const callResponse = byId.get(callId) as RpcLine;
        assert.deepEqual(callResponse.result, {
            content: [{ type: 'text', text: BACKEND_UNAVAILABLE }],
            isError: true,
            resultType: 'complete',
        });
        assert.deepEqual((byId.get(pingId) as RpcLine).result, {});

        session.end();
        const exit = await session.exitPromise;
        assert.equal(exit.code, 0, `[swarm-a] launcher exit code; stderr=${session.stderrText.slice(0, 600)}`);
        assert.equal(session.badLines.length, 0, `[swarm-a] bad stdout lines: ${session.badLines.join(' | ')}`);
        const stdoutText = JSON.stringify([callResponse, byId.get(pingId)]);
        assert.ok(!stdoutText.includes(canary));
        assert.ok(!stdoutText.includes(adminCanary));
        assert.ok(!stdoutText.includes('127.0.0.1:1'), '[swarm-a] stdout must not leak PB_URL');
        assertNoStackOrSecret(stdoutText, 'stdout', [canary, adminCanary]);
        assertNoStackOrSecret(session.stderrText, 'stderr', [canary, adminCanary]);
        for (const line of nonEmptyLines(session.stderrText)) {
            if (line.includes('[luminila-mcp]')) {
                assert.ok(
                    line.startsWith('[luminila-mcp] '),
                    `[swarm-a] console scrub prefix missing: ${line.slice(0, 200)}`
                );
            }
        }
    } finally {
        session.kill();
    }
});

// ---------------------------------------------------------------------------
// 3. Config errors over real launcher (every fail-closed code) + valid boundaries
// ---------------------------------------------------------------------------

test('swarm-a: launcher config errors fail closed for every code and valid boundaries are accepted', async () => {
    const base = minimalLauncherEnv();
    const withoutAccount = minimalLauncherEnv({ ACCOUNT_EMAIL: undefined });
    const cases: Array<{ label: string; code: string; env: NodeJS.ProcessEnv }> = [
        { label: 'missing account', code: 'ACCOUNT_EMAIL_REQUIRED', env: withoutAccount },
        {
            label: 'mismatched account',
            code: 'ACCOUNT_EMAIL_MISMATCH',
            env: minimalLauncherEnv({
                ACCOUNT_EMAIL: 'a@swarm.invalid',
                NEXT_PUBLIC_ACCOUNT_EMAIL: 'b@swarm.invalid',
            }),
        },
        {
            label: 'TENANT_MODE multi',
            code: 'MULTI_ACCOUNT_UNSUPPORTED',
            env: minimalLauncherEnv({ TENANT_MODE: 'multi' }),
        },
        {
            label: 'NEXT_PUBLIC_TENANT_MODE multi',
            code: 'MULTI_ACCOUNT_UNSUPPORTED',
            env: minimalLauncherEnv({ NEXT_PUBLIC_TENANT_MODE: 'multi' }),
        },
        { label: 'bad profile', code: 'INVALID_PROFILE', env: minimalLauncherEnv({ LUMINILA_MCP_PROFILE: 'Admin' }) },
        {
            label: 'bad writes flag',
            code: 'INVALID_WRITES_FLAG',
            env: minimalLauncherEnv({ LUMINILA_MCP_ENABLE_WRITES: 'yes' }),
        },
        {
            label: 'actor too long',
            code: 'INVALID_ACTOR',
            env: minimalLauncherEnv({ LUMINILA_MCP_ACTOR: 'x'.repeat(121) }),
        },
        {
            label: 'timeout non-numeric',
            code: 'INVALID_TIMEOUT',
            env: minimalLauncherEnv({ LUMINILA_MCP_TIMEOUT_MS: 'abc' }),
        },
        {
            label: 'timeout below min',
            code: 'INVALID_TIMEOUT',
            env: minimalLauncherEnv({ LUMINILA_MCP_TIMEOUT_MS: '99' }),
        },
        {
            label: 'timeout above max',
            code: 'INVALID_TIMEOUT',
            env: minimalLauncherEnv({ LUMINILA_MCP_TIMEOUT_MS: '120001' }),
        },
    ];

    const results = await Promise.all(
        cases.map(async (entry, index) => {
            const password = `CANARY-swarm-a-cfg-${index}-${entry.code}`;
            const adminPassword = `CANARY-swarm-a-cfgadmin-${index}`;
            const env: NodeJS.ProcessEnv = { ...entry.env };
            env.POCKETBASE_SUPERUSER_PASSWORD = password;
            env.PB_ADMIN_PASSWORD = adminPassword;
            const result = await runProcess(process.execPath, [LAUNCHER], {
                cwd: os.tmpdir(),
                env,
                input: '',
            });
            return { entry, result, password, adminPassword };
        })
    );

    for (const { entry, result, password, adminPassword } of results) {
        const context = `${entry.label} (${entry.code})`;
        assert.equal(result.code, 2, `[swarm-a] ${context}: exit code; stderr=${result.stderr}`);
        assert.equal(result.stdout, '', `[swarm-a] ${context}: stdout must be empty`);
        const lines = nonEmptyLines(result.stderr);
        const configLines = lines.filter((line) => line.includes('MCP_CONFIG_ERROR:'));
        assert.equal(configLines.length, 1, `[swarm-a] ${context}: expected one config error line`);
        assert.equal(configLines[0], `MCP_CONFIG_ERROR: ${entry.code}`, `[swarm-a] ${context}: wrong config code`);
        for (const line of lines) {
            assert.ok(
                line === `MCP_CONFIG_ERROR: ${entry.code}` || line.includes('DEP0205'),
                `[swarm-a] ${context}: unexpected stderr line ${line.slice(0, 200)}`
            );
        }
        assert.ok(!result.stderr.includes(password), `[swarm-a] ${context}: stderr leaked password`);
        assert.ok(!result.stderr.includes(adminPassword), `[swarm-a] ${context}: stderr leaked admin password`);
        assertNoStackOrSecret(result.stderr, `${context} stderr`, [password, adminPassword]);
    }
    assert.equal(base.ACCOUNT_EMAIL, MIN_ACCOUNT);

    // Valid boundaries accepted: padding, mixed case equality, writes TRUE,
    // actor exactly 120 chars, timeout 100, explicit single tenant mode.
    const validEnv = minimalLauncherEnv({
        ACCOUNT_EMAIL: '  Fixture-Admin@SWARM.Invalid  ',
        NEXT_PUBLIC_ACCOUNT_EMAIL: 'fixture-admin@swarm.invalid',
        LUMINILA_MCP_PROFILE: 'operator',
        LUMINILA_MCP_ENABLE_WRITES: 'TRUE',
        LUMINILA_MCP_ACTOR: 'a'.repeat(120),
        LUMINILA_MCP_TIMEOUT_MS: '100',
        TENANT_MODE: 'single',
        NEXT_PUBLIC_TENANT_MODE: 'single',
        POCKETBASE_SUPERUSER_PASSWORD: 'CANARY-swarm-a-valid-pw-01',
    });
    const toolsRequest = requestLine(1, 'tools/list', META_2026);
    const pingRequest = requestLine(2, 'ping');
    const valid = await runProcess(process.execPath, [LAUNCHER], {
        cwd: os.tmpdir(),
        env: validEnv,
        input: `${toolsRequest}\n${pingRequest}\n`,
    });
    assert.equal(valid.code, 0, `[swarm-a] valid boundary env failed; stderr=${valid.stderr}`);
    const validLines = nonEmptyLines(valid.stdout).map((line) => JSON.parse(line) as RpcLine);
    assert.equal(validLines.length, 2);
    assert.equal(validLines[0].id, 1);
    const toolsResult = validLines[0].result as Record<string, unknown>;
    assert.equal(toolsResult.resultType, 'complete');
    assertDescriptorList(toolsResult.tools, ALL_TOOLS, 'full');
    assert.equal(validLines[1].id, 2);
    assert.deepEqual(validLines[1].result, {});
    assert.ok(!valid.stderr.includes('CANARY-swarm-a-valid-pw-01'));
    assert.ok(!valid.stderr.includes(' at '));
});

// ---------------------------------------------------------------------------
// 4. Bridge <-> real launcher integration
// ---------------------------------------------------------------------------

interface BridgeRun {
    label: string;
    code: number | null;
    stdout: string;
    stderr: string;
}

test('swarm-a: bridge drives the real launcher across catalog, call, gating and error paths', async () => {
    const canary = 'CANARY-swarm-a-bridge-pw-4a19';
    const tempDir = mkdtempSync(path.join(os.tmpdir(), 'swarm-a-bridge-cwd-'));
    try {
        const analyst = minimalBridgeEnv();
        const analystCanary = minimalBridgeEnv({ POCKETBASE_SUPERUSER_PASSWORD: canary });
        const operator = minimalBridgeEnv({
            LUMINILA_MCP_PROFILE: 'operator',
            LUMINILA_MCP_ENABLE_WRITES: 'TRUE',
        });
        const specs: Array<{ label: string; args: string[]; env: NodeJS.ProcessEnv; cwd?: string; stdin?: string }> = [
            {
                label: 'tools2026',
                args: ['--protocol', '2026-07-28', 'tools', '--json'],
                env: analystCanary,
                cwd: tempDir,
            },
            { label: 'toolsLegacy', args: ['--protocol', 'legacy', 'tools', '--json'], env: analyst },
            { label: 'toolsOperator', args: ['--protocol', '2026-07-28', 'tools', '--json'], env: operator },
            {
                label: 'callRead2026',
                args: ['--protocol', '2026-07-28', 'call', 'get_store_overview', '{"days":7}'],
                env: analyst,
            },
            {
                label: 'callReadLegacy',
                args: ['call', 'get_store_overview', '{"days":7}'],
                env: analyst,
            },
            {
                label: 'callHiddenWrite',
                args: [
                    '--protocol',
                    '2026-07-28',
                    'call',
                    'create_customer',
                    '{"name":"Swarm A","phone":"+919999900002","confirm":true}',
                ],
                env: analystCanary,
            },
            {
                label: 'callNoConfirm',
                args: [
                    '--protocol',
                    '2026-07-28',
                    'call',
                    'create_customer',
                    '{"name":"Swarm A","phone":"+919999900002"}',
                ],
                env: operator,
            },
            {
                label: 'callBadArgs',
                args: ['--protocol', '2026-07-28', 'call', 'get_store_overview', '{"days":0}'],
                env: analyst,
            },
            {
                label: 'callStdinBadArgs',
                args: ['--protocol', '2026-07-28', 'call', 'get_store_overview', '-'],
                env: analyst,
                stdin: '{"days":0}',
            },
        ];

        const runs = await Promise.all(
            specs.map(async (spec): Promise<BridgeRun> => {
                const result = await runProcess(process.execPath, [BRIDGE, ...spec.args], {
                    cwd: spec.cwd ?? REPO_ROOT,
                    env: spec.env,
                    input: spec.stdin ?? '',
                });
                return { label: spec.label, code: result.code, stdout: result.stdout, stderr: result.stderr };
            })
        );
        const byLabel = new Map(runs.map((run) => [run.label, run]));

        const parseEnvelope = (label: string, expectedExit: number): Record<string, unknown> => {
            const run = byLabel.get(label);
            assert.ok(run, `[swarm-a] missing bridge run ${label}`);
            assert.equal(run.code, expectedExit, `[swarm-a] ${label}: exit; stdout=${run.stdout} stderr=${run.stderr}`);
            const lines = nonEmptyLines(run.stdout);
            assert.equal(lines.length, 1, `[swarm-a] ${label}: stdout must be one JSON line; got ${JSON.stringify(run.stdout)}`);
            const parsed = JSON.parse(lines[0]) as unknown;
            assert.ok(typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed));
            assert.ok(!run.stdout.includes(canary), `[swarm-a] ${label}: stdout leaked canary`);
            assert.ok(!run.stderr.includes(canary), `[swarm-a] ${label}: stderr leaked canary`);
            for (const line of nonEmptyLines(run.stderr)) {
                if (line.includes('[luminila-mcp]')) {
                    assert.ok(
                        line.startsWith('[server] '),
                        `[swarm-a] ${label}: server stderr not prefixed: ${line.slice(0, 200)}`
                    );
                }
            }
            return parsed as Record<string, unknown>;
        };

        // 2026 tools --json from a foreign cwd (default --server path).
        const tools2026 = parseEnvelope('tools2026', 0);
        assert.deepEqual(Object.keys(tools2026).sort(), ['ok', 'protocolVersion', 'tools']);
        assert.equal(tools2026.ok, true);
        assert.equal(tools2026.protocolVersion, '2026-07-28');
        assertDescriptorList(tools2026.tools, READ_TOOLS, 'full');

        // Legacy tools --json.
        const toolsLegacy = parseEnvelope('toolsLegacy', 0);
        assert.equal(toolsLegacy.ok, true);
        assert.equal(toolsLegacy.protocolVersion, '2025-11-25');
        assertDescriptorList(toolsLegacy.tools, READ_TOOLS, 'full');

        // Operator + writes TRUE exposes both write tools with confirm schema.
        const toolsOperator = parseEnvelope('toolsOperator', 0);
        assert.equal(toolsOperator.ok, true);
        assert.equal(toolsOperator.protocolVersion, '2026-07-28');
        assertDescriptorList(toolsOperator.tools, ALL_TOOLS, 'full');

        // Read call failure envelopes (2026 and legacy default).
        for (const [label, version] of [
            ['callRead2026', '2026-07-28'],
            ['callReadLegacy', '2025-11-25'],
        ] as Array<[string, string]>) {
            const envelope = parseEnvelope(label, 1);
            assert.deepEqual(envelope, {
                ok: false,
                tool: 'get_store_overview',
                protocolVersion: version,
                isError: true,
                content: [{ type: 'text', text: BACKEND_UNAVAILABLE }],
                error: { code: 'TOOL_ERROR', message: BACKEND_UNAVAILABLE },
            });
        }

        // Hidden write -> JSON_RPC_ERROR TOOL_NOT_AVAILABLE, no protocolVersion key.
        const hidden = parseEnvelope('callHiddenWrite', 1);
        assert.deepEqual(hidden, {
            ok: false,
            tool: 'create_customer',
            error: {
                code: 'JSON_RPC_ERROR',
                rpcCode: -32602,
                message: 'Tool is not available.',
                data: { code: 'TOOL_NOT_AVAILABLE' },
            },
        });

        // Operator writes on, confirm missing -> CONFIRM_REQUIRED before backend.
        const noConfirm = parseEnvelope('callNoConfirm', 1);
        assert.deepEqual(noConfirm, {
            ok: false,
            tool: 'create_customer',
            error: {
                code: 'JSON_RPC_ERROR',
                rpcCode: -32602,
                message: 'Write tools require confirm: true.',
                data: { code: 'CONFIRM_REQUIRED' },
            },
        });

        // Zod validation failure through inline args and stdin args.
        for (const label of ['callBadArgs', 'callStdinBadArgs']) {
            const envelope = parseEnvelope(label, 1);
            assert.deepEqual(Object.keys(envelope).sort(), ['error', 'ok', 'tool']);
            assert.equal(envelope.ok, false);
            assert.equal(envelope.tool, 'get_store_overview');
            const error = envelope.error as Record<string, unknown>;
            assert.equal(error.code, 'JSON_RPC_ERROR');
            assert.equal(error.rpcCode, -32602);
            assert.equal(error.message, 'Invalid arguments.');
            const data = error.data as Record<string, unknown>;
            assert.equal(data.code, 'INVALID_ARGUMENTS');
            const issues = data.issues as Array<{ path: string; message: string }>;
            assert.ok(Array.isArray(issues) && issues.length >= 1 && issues.length <= 5);
            assert.equal(issues[0].path, 'days');
            assert.equal(typeof issues[0].message, 'string');
        }
    } finally {
        rmSync(tempDir, { recursive: true, force: true });
    }
});

// ---------------------------------------------------------------------------
// In-process fake tenant client + handlers for handler/runtime flows
// ---------------------------------------------------------------------------

type FakeMethod = 'getList' | 'getFirstListItem' | 'create' | 'update' | 'getOne';
type FakeHandler = (method: FakeMethod, payload: Record<string, unknown>) => unknown | Promise<unknown>;

interface FakeCall {
    collection: string;
    method: FakeMethod;
    payload: Record<string, unknown>;
}

function createFakeClient(handlers: Record<string, FakeHandler> = {}, isValid = true) {
    const calls: FakeCall[] = [];
    const client = {
        authStore: { isValid },
        collection: (...args: unknown[]) => {
            const collectionName = String(args[0] ?? '');
            const invoke = (method: FakeMethod, payload: Record<string, unknown>): Promise<unknown> => {
                calls.push({ collection: collectionName, method, payload });
                const handler = handlers[collectionName];
                if (!handler) {
                    if (method === 'getList') return Promise.resolve({ items: [], totalItems: 0 });
                    if (method === 'getFirstListItem') {
                        const error = Object.assign(new Error('not found'), { status: 404 });
                        return Promise.reject(error);
                    }
                    return Promise.reject(new Error(`[swarm-a] no fake handler for ${collectionName}.${method}`));
                }
                try {
                    return Promise.resolve(handler(method, payload));
                } catch (error) {
                    return Promise.reject(error);
                }
            };
            return {
                getList: (page: unknown, perPage: unknown, options: Record<string, unknown> = {}) =>
                    invoke('getList', { ...options, page, perPage }),
                getFirstListItem: (filter: string, options: Record<string, unknown> = {}) =>
                    invoke('getFirstListItem', { ...options, filter }),
                create: (body: unknown) => invoke('create', { body }),
                update: (id: string, body: unknown) => invoke('update', { id, body }),
                getOne: (id: string, options: Record<string, unknown> = {}) => invoke('getOne', { ...options, id }),
            };
        },
    };
    return { client, calls };
}

function makeTenantState(auditFailureMessage?: string) {
    const customers: Array<Record<string, unknown>> = [];
    const orders: Array<{ id: string; order_number: string; internal_notes: string }> = [
        { id: 'order1', order_number: 'SO-240001', internal_notes: '' },
    ];
    const logs: Array<Record<string, unknown>> = [];
    const handlers: Record<string, FakeHandler> = {
        customers: (method, payload) => {
            if (method === 'getList') return { items: customers.map((row) => ({ ...row })) };
            if (method === 'create') {
                const body = payload.body as Record<string, unknown>;
                const record = { id: `cust${customers.length + 1}`, ...body };
                customers.push(record);
                return record;
            }
            throw new Error(`[swarm-a] unexpected customers method ${method}`);
        },
        activity_logs: (method, payload) => {
            if (method === 'create') {
                if (auditFailureMessage) throw new Error(auditFailureMessage);
                logs.push((payload.body ?? {}) as Record<string, unknown>);
                return { id: `log${logs.length + 1}` };
            }
            throw new Error(`[swarm-a] unexpected activity_logs method ${method}`);
        },
        sales_orders: (method, payload) => {
            if (method === 'getFirstListItem') {
                const filter = String(payload.filter ?? '');
                const match = orders.find((order) => filter.includes(order.order_number));
                if (!match) {
                    const error = Object.assign(new Error('not found'), { status: 404 });
                    throw error;
                }
                return { ...match };
            }
            if (method === 'update') {
                const id = String(payload.id);
                const target = orders.find((order) => order.id === id);
                if (!target) throw new Error('[swarm-a] missing order');
                Object.assign(target, payload.body as Record<string, unknown>);
                return { ...target };
            }
            if (method === 'getOne') {
                const target = orders.find((order) => order.id === String(payload.id));
                if (!target) throw new Error('[swarm-a] missing order');
                return { ...target };
            }
            throw new Error(`[swarm-a] unexpected sales_orders method ${method}`);
        },
    };
    return { handlers, customers, orders, logs };
}

function configFrom(overrides: Record<string, string | undefined> = {}): McpConfig {
    const env: NodeJS.ProcessEnv = {
        ACCOUNT_EMAIL: '  Fixture-Admin@Swarm.Invalid  ',
        LUMINILA_MCP_PROFILE: 'analyst',
        LUMINILA_MCP_ENABLE_WRITES: '0',
    };
    applyOverrides(env, overrides);
    return resolveMcpConfig(env);
}

function makeRuntimeBackend(config: McpConfig, handlers: Record<string, FakeHandler> = {}) {
    const fake = createFakeClient(handlers);
    const createClientCalls: string[] = [];
    const backend = createLuminilaBackend(config, {
        createClient: async (accountEmail: string) => {
            createClientCalls.push(accountEmail);
            return fake.client;
        },
        env: {},
    });
    return { backend, calls: fake.calls, createClientCalls };
}

function makeHandler(backend: McpBackend, timeoutMs: number) {
    return createMcpHandler({ backend, serverInfo: SERVER_INFO, timeoutMs });
}

async function sendRpc(
    handler: ReturnType<typeof createMcpHandler>,
    message: Record<string, unknown>
): Promise<Record<string, unknown>> {
    const raw = await handler.handleLine(JSON.stringify(message));
    assert.ok(raw !== null, `[swarm-a] expected a response line for ${String(message.method)}`);
    return JSON.parse(raw) as Record<string, unknown>;
}

async function callToolRpc(
    handler: ReturnType<typeof createMcpHandler>,
    id: number,
    name: unknown,
    args: unknown,
    meta: { _meta: Record<string, unknown> } = META_2026
): Promise<Record<string, unknown>> {
    return sendRpc(handler, {
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name, arguments: args, ...meta },
    });
}

// ---------------------------------------------------------------------------
// 5. Handler + runtime gating matrix
// ---------------------------------------------------------------------------

test('swarm-a: handler + runtime gating matrix across all four profile/writes states', async () => {
    const states: Array<{
        profile: 'analyst' | 'operator';
        writes: '0' | '1';
        visible: readonly string[];
        writesAllowed: boolean;
    }> = [
        { profile: 'analyst', writes: '0', visible: READ_TOOLS, writesAllowed: false },
        { profile: 'analyst', writes: '1', visible: READ_TOOLS, writesAllowed: false },
        { profile: 'operator', writes: '0', visible: READ_TOOLS, writesAllowed: false },
        { profile: 'operator', writes: '1', visible: ALL_TOOLS, writesAllowed: true },
    ];

    for (const state of states) {
        const config = configFrom({
            LUMINILA_MCP_PROFILE: state.profile,
            LUMINILA_MCP_ENABLE_WRITES: state.writes,
        });
        assert.equal(config.profile, state.profile);
        assert.equal(config.writesEnabled, state.writes === '1');
        assert.equal(config.accountEmail, MIN_ACCOUNT);
        const tenant = makeTenantState();
        const { backend, calls, createClientCalls } = makeRuntimeBackend(config, tenant.handlers);
        const handler = makeHandler(backend, config.timeoutMs);

        const listed = await sendRpc(handler, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: META_2026 });
        const listResult = listed.result as Record<string, unknown>;
        assert.equal(listResult.resultType, 'complete');
        assertDescriptorList(listResult.tools, state.visible, 'full');

        if (!state.writesAllowed) {
            const rejected = await callToolRpc(handler, 2, 'create_customer', {
                name: 'Swarm A Customer',
                phone: '+919999900002',
                confirm: true,
            });
            assert.deepEqual(rejected.error, EXPECTED_TOOL_NOT_AVAILABLE);
            assert.equal(createClientCalls.length, 0, '[swarm-a] hidden write must not create a client');
            assert.equal(calls.length, 0, '[swarm-a] hidden write must not query PocketBase');
            continue;
        }

        // Operator + writes on: every rejection happens before client creation.
        const badConfirms: Array<Record<string, unknown>> = [
            { name: 'Swarm A Customer', phone: '+919999900002' },
            { name: 'Swarm A Customer', phone: '+919999900002', confirm: false },
            { name: 'Swarm A Customer', phone: '+919999900002', confirm: 'true' },
            { name: 'Swarm A Customer', phone: '+919999900002', confirm: 1 },
        ];
        for (let index = 0; index < badConfirms.length; index += 1) {
            const rejected = await callToolRpc(handler, 10 + index, 'create_customer', badConfirms[index]);
            assert.deepEqual(rejected.error, EXPECTED_CONFIRM_REQUIRED);
        }
        const unknownField = await callToolRpc(handler, 20, 'create_customer', {
            name: 'Swarm A Customer',
            phone: '+919999900002',
            confirm: true,
            extra: 1,
        });
        assert.deepEqual(unknownField.error, {
            code: -32602,
            message: 'Invalid arguments.',
            data: { code: 'UNKNOWN_ARGUMENT', field: 'extra' },
        });
        const confirmOnRead = await callToolRpc(handler, 21, 'get_store_overview', { days: 7, confirm: true });
        assert.deepEqual(confirmOnRead.error, {
            code: -32602,
            message: 'Invalid arguments.',
            data: { code: 'UNKNOWN_ARGUMENT', field: 'confirm' },
        });
        assert.equal(createClientCalls.length, 0);
        assert.equal(calls.length, 0);

        // confirm is stripped before the 20,000-char cap: exactly 20,000 clean
        // chars plus confirm reaches zod (INVALID_ARGUMENTS), 20,001 is rejected
        // as ARGUMENTS_TOO_LARGE before any client creation.
        const skeletonLength = JSON.stringify({ name: '', phone: '+919999900002' }).length;
        const padLength = 20000 - skeletonLength;
        const atCapName = 'a'.repeat(padLength);
        const cleanAtCap = JSON.stringify({ name: atCapName, phone: '+919999900002' });
        assert.equal(cleanAtCap.length, 20000);
        const atCapArgs = { name: atCapName, phone: '+919999900002', confirm: true };
        assert.ok(JSON.stringify(atCapArgs).length > 20000);
        const atCapResponse = await callToolRpc(handler, 24, 'create_customer', atCapArgs);
        assert.equal(atCapResponse.error?.code, -32602);
        assert.equal(atCapResponse.error?.message, 'Invalid arguments.');
        assert.equal((atCapResponse.error?.data as Record<string, unknown>).code, 'INVALID_ARGUMENTS');
        const overCapResponse = await callToolRpc(handler, 25, 'create_customer', {
            name: 'a'.repeat(padLength + 1),
            phone: '+919999900002',
            confirm: true,
        });
        assert.deepEqual(overCapResponse.error, {
            code: -32602,
            message: 'Tool arguments are too large.',
            data: { code: 'ARGUMENTS_TOO_LARGE', maxChars: 20000 },
        });
        assert.equal(createClientCalls.length, 0);
        assert.equal(calls.length, 0);

        // Confirmed write succeeds once, with bound tenant/actor context.
        const created = await callToolRpc(handler, 22, 'create_customer', {
            name: 'Swarm A Customer',
            phone: '+919999900002',
            confirm: true,
        });
        const createdResult = created.result as Record<string, unknown>;
        assert.equal(createdResult.isError, false);
        assert.equal(createdResult.resultType, 'complete');
        const content = createdResult.content as Array<{ type: string; text: string }>;
        const structured = createdResult.structuredContent as { summary: string; data: Record<string, unknown> };
        assert.equal(content.length, 1);
        assert.equal(content[0].type, 'text');
        assert.equal(content[0].text, structured.summary);
        assert.equal(structured.data.created, true);
        assert.equal(structured.data.auditLogged, true);
        assert.equal('auditError' in structured.data, false);
        assert.equal(structured.data.name, 'Swarm A Customer');
        assert.equal(structured.data.phone, '+919999900002');
        assert.ok(!JSON.stringify(createdResult).includes('"confirm"'));
        assert.deepEqual(createClientCalls, [MIN_ACCOUNT]);
        assert.equal(tenant.customers.length, 1);
        assert.equal(tenant.customers[0].account_email, MIN_ACCOUNT);
        assert.equal(tenant.customers[0].source, 'ai_assistant');
        assert.equal(tenant.logs.length, 1);
        assert.equal(tenant.logs[0].action, 'create');
        assert.equal(tenant.logs[0].entity_type, 'customer');
        assert.equal(tenant.logs[0].account_email, MIN_ACCOUNT);
        assert.equal(tenant.logs[0].user_name, 'mcp-client');
        assert.equal(tenant.logs[0].user_id, '');
        assert.ok(String(tenant.logs[0].description).includes('Swarm A Customer'));
        const metadata = tenant.logs[0].metadata as Record<string, unknown>;
        assert.ok(metadata && typeof metadata === 'object' && metadata.new_values);

        // Phone dedupe survives the handler round trip; a fresh client is created per call.
        const duplicate = await callToolRpc(handler, 23, 'create_customer', {
            name: 'Swarm A Customer',
            phone: '+91 99999 00002',
            confirm: true,
        });
        const duplicateResult = duplicate.result as Record<string, unknown>;
        const duplicateData = (duplicateResult.structuredContent as { data: Record<string, unknown> }).data;
        assert.equal(duplicateData.created, false);
        assert.equal(tenant.customers.length, 1);
        assert.equal(tenant.logs.length, 1);
        assert.equal(createClientCalls.length, 2);
    }
});

// ---------------------------------------------------------------------------
// 6. Handler + runtime read/write projection, redaction, audit failure, timeout
// ---------------------------------------------------------------------------

test('swarm-a: handler + runtime flows project versions, redact secrets, drop auditError and time out', async () => {
    const canary = 'CANARY-swarm-a-runtime-secret-7e2b';
    const config = configFrom({
        LUMINILA_MCP_PROFILE: 'operator',
        LUMINILA_MCP_ENABLE_WRITES: 'true',
        LUMINILA_MCP_ACTOR: 'swarm-a-actor',
        LUMINILA_MCP_TIMEOUT_MS: '150',
        POCKETBASE_SUPERUSER_PASSWORD: canary,
    });
    assert.equal(config.profile, 'operator');
    assert.equal(config.writesEnabled, true);
    assert.equal(config.actor, 'swarm-a-actor');
    assert.equal(config.timeoutMs, 150);
    assert.equal(config.accountEmail, MIN_ACCOUNT);
    assert.deepEqual(config.secretValues, [canary]);

    const tenant = makeTenantState();
    tenant.handlers.products = () => ({
        items: [
            {
                id: 'p1',
                name: `Gold Ring ${canary}`,
                sku: 'SKU-A',
                category: 'rings',
                base_price: 100,
                is_active: true,
            },
        ],
    });
    tenant.handlers.product_variants = () => ({
        items: [{ id: 'v1', product: 'p1', variant_name: 'Size 6', stock_level: 2, price_adjustment: 0 }],
    });
    const { backend, calls, createClientCalls } = makeRuntimeBackend(config, tenant.handlers);
    const handler = makeHandler(backend, config.timeoutMs);

    // 2026 read: summary + nested data are redacted; structuredContent present.
    const read2026 = await callToolRpc(handler, 1, 'search_products', { query: 'Ring', limit: 5 });
    const result2026 = read2026.result as Record<string, unknown>;
    assert.equal(result2026.isError, false);
    assert.equal(result2026.resultType, 'complete');
    const content2026 = result2026.content as Array<{ type: string; text: string }>;
    const structured2026 = result2026.structuredContent as {
        summary: string;
        data: { count: number; products: Array<Record<string, unknown>> };
    };
    assert.equal(content2026[0].text, structured2026.summary);
    assert.equal(structured2026.data.count, 1);
    assert.equal(structured2026.data.products[0].name, 'Gold Ring [redacted]');
    assert.ok(structured2026.summary.includes('Gold Ring [redacted]'));
    assert.ok(content2026[0].text.includes('[redacted]'));
    assert.ok(!JSON.stringify(read2026).includes(canary), '[swarm-a] canary leaked through handler response');
    assert.deepEqual(createClientCalls, [MIN_ACCOUNT]);
    const productsQuery = calls.find((call) => call.collection === 'products');
    assert.ok(productsQuery, '[swarm-a] expected a products query');
    assert.ok(String(productsQuery.payload.filter).includes(`account_email="${MIN_ACCOUNT}"`));

    // 2025-06-18: structuredContent kept, resultType omitted, still redacted.
    const read2025 = await callToolRpc(handler, 2, 'search_products', { query: 'Ring' }, metaFor('2025-06-18'));
    const result2025 = read2025.result as Record<string, unknown>;
    assert.equal('resultType' in result2025, false);
    assert.equal('structuredContent' in result2025, true);
    assert.equal(result2025.isError, false);
    assert.ok(!JSON.stringify(read2025).includes(canary));
    assert.ok((result2025.content as Array<{ text: string }>)[0].text.includes('[redacted]'));

    // 2024-11-05: no structuredContent, no resultType, redacted text only.
    const read2024 = await callToolRpc(handler, 3, 'search_products', { query: 'Ring' }, metaFor('2024-11-05'));
    const result2024 = read2024.result as Record<string, unknown>;
    assert.deepEqual(Object.keys(result2024).sort(), ['content', 'isError']);
    assert.equal(result2024.isError, false);
    assert.ok((result2024.content as Array<{ text: string }>)[0].text.includes('[redacted]'));
    assert.ok(!JSON.stringify(read2024).includes(canary));

    // Confirmed add_order_note (2026) binds actor/tenant and writes audit metadata.
    const note = await callToolRpc(handler, 4, 'add_order_note', {
        orderNumber: 'SO-240001',
        note: 'swarm-a note',
        confirm: true,
    });
    const noteResult = note.result as Record<string, unknown>;
    assert.equal(noteResult.isError, false);
    assert.equal(noteResult.resultType, 'complete');
    const noteData = (noteResult.structuredContent as { data: Record<string, unknown> }).data;
    assert.equal(noteData.updated, true);
    assert.equal(noteData.orderId, 'order1');
    assert.equal(noteData.orderNumber, 'SO-240001');
    assert.equal(noteData.note, 'swarm-a note');
    assert.equal(noteData.auditLogged, true);
    assert.ok(tenant.orders[0].internal_notes.includes('swarm-a-actor via AI assistant'));
    assert.ok(tenant.orders[0].internal_notes.includes('swarm-a note'));
    assert.equal(tenant.logs.length, 1);
    assert.equal(tenant.logs[0].action, 'update');
    assert.equal(tenant.logs[0].entity_type, 'order');
    assert.equal(tenant.logs[0].user_id, '');
    assert.equal(tenant.logs[0].user_name, 'swarm-a-actor');
    assert.equal(tenant.logs[0].account_email, MIN_ACCOUNT);
    assert.ok(String(tenant.logs[0].description).includes('SO-240001'));
    assert.ok((tenant.logs[0].metadata as Record<string, unknown>).new_values);

    // Same write on 2024-11-05: minimal result shape, side effect still applied.
    const note2024 = await callToolRpc(
        handler,
        5,
        'add_order_note',
        { orderNumber: 'SO-240001', note: 'second note', confirm: true },
        metaFor('2024-11-05')
    );
    const note2024Result = note2024.result as Record<string, unknown>;
    assert.deepEqual(Object.keys(note2024Result).sort(), ['content', 'isError']);
    assert.equal(note2024Result.isError, false);
    assert.ok((note2024Result.content as Array<{ text: string }>)[0].text.includes('SO-240001'));
    assert.ok(tenant.orders[0].internal_notes.includes('second note'));
    assert.equal(tenant.logs.length, 2);

    // Timeout is driven by the config-resolved timeoutMs (150).
    const timeoutConfig = configFrom({ LUMINILA_MCP_TIMEOUT_MS: '150' });
    assert.equal(timeoutConfig.timeoutMs, 150);
    const hanging = createFakeClient({ products: () => new Promise(() => {}) });
    const timeoutBackend = createLuminilaBackend(timeoutConfig, {
        createClient: async () => hanging.client,
        env: {},
    });
    const timeoutHandler = makeHandler(timeoutBackend, timeoutConfig.timeoutMs);
    const started = Date.now();
    const timedOut = await callToolRpc(timeoutHandler, 1, 'search_products', { query: 'Ring' });
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 100, `[swarm-a] timeout fired too early (${elapsed} ms)`);
    assert.ok(elapsed < 10000, `[swarm-a] timeout took too long (${elapsed} ms)`);
    assert.deepEqual(timedOut.result, {
        content: [{ type: 'text', text: 'Tool execution timed out.' }],
        isError: true,
        resultType: 'complete',
    });
    assert.ok(hanging.calls.some((call) => call.collection === 'products'));
    const pingAfterTimeout = await sendRpc(timeoutHandler, { jsonrpc: '2.0', id: 2, method: 'ping' });
    assert.deepEqual(pingAfterTimeout.result, {});

    // Audit failure: auditError is dropped, auditLogged false kept, no leak.
    const auditFailureMessage = `audit write failed ${canary} account_email="${MIN_ACCOUNT}"`;
    const auditTenant = makeTenantState(auditFailureMessage);
    const auditConfig = configFrom({
        LUMINILA_MCP_PROFILE: 'operator',
        LUMINILA_MCP_ENABLE_WRITES: '1',
        POCKETBASE_SUPERUSER_PASSWORD: canary,
    });
    const auditFake = createFakeClient(auditTenant.handlers);
    const auditBackend = createLuminilaBackend(auditConfig, {
        createClient: async () => auditFake.client,
        env: {},
    });
    const auditHandler = makeHandler(auditBackend, auditConfig.timeoutMs);
    const originalWarn = console.warn;
    console.warn = () => {};
    let auditResponse: Record<string, unknown>;
    try {
        auditResponse = await callToolRpc(auditHandler, 1, 'create_customer', {
            name: 'Swarm A Audit',
            phone: '+919999900003',
            confirm: true,
        });
    } finally {
        console.warn = originalWarn;
    }
    const auditResult = auditResponse.result as Record<string, unknown>;
    assert.equal(auditResult.isError, false);
    assert.equal(auditResult.resultType, 'complete');
    const auditStructured = auditResult.structuredContent as { summary: string; data: Record<string, unknown> };
    assert.equal(auditStructured.data.created, true);
    assert.equal(auditStructured.data.auditLogged, false);
    assert.equal('auditError' in auditStructured.data, false);
    assert.ok(auditStructured.summary.includes('WARNING: the audit log entry could not be written'));
    const auditRaw = JSON.stringify(auditResponse);
    assert.ok(!auditRaw.includes(canary), '[swarm-a] audit failure leaked canary');
    assert.ok(!auditRaw.includes('account_email='), '[swarm-a] audit failure leaked filter');
    assert.ok(!auditRaw.includes('auditError'), '[swarm-a] auditError key leaked');
    assertNoStackOrSecret(auditRaw, 'audit failure response', [canary]);
});

// ---------------------------------------------------------------------------
// 7. Handler error containment on malformed/throwing backends
// ---------------------------------------------------------------------------

test('swarm-a: handler contains backend failures, malformed outcomes and late rejections', async () => {
    const descriptor: McpToolDescriptor = {
        name: 'get_store_overview',
        title: 'Store overview',
        description: 'fixture',
        inputSchema: { $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object', additionalProperties: false },
        annotations: {
            title: 'Store overview',
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false,
        },
    };

    const makeStub = (options: { listTools?: () => unknown; callTool?: (name: unknown, args: unknown) => unknown }) => {
        const calls: Array<{ name: unknown; args: unknown }> = [];
        const backend: McpBackend = {
            listTools: () => {
                if (options.listTools) return options.listTools() as McpToolDescriptor[];
                return [descriptor];
            },
            callTool: async (name: unknown, args: unknown): Promise<ToolCallOutcome> => {
                calls.push({ name, args });
                if (options.callTool) return (await options.callTool(name, args)) as ToolCallOutcome;
                return { kind: 'result', text: 'ok', structured: { summary: 'ok', data: {} }, isError: false };
            },
        };
        return { backend, calls };
    };

    const toolsListRequest = (id: number) => ({
        jsonrpc: '2.0',
        id,
        method: 'tools/list',
        params: META_2026,
    });

    // listTools throws synchronously -> INTERNAL_ERROR, ping works afterward.
    const throwingList = makeStub({
        listTools: () => {
            throw new Error('listTools boom at /repo/mcp/runtime.ts:10');
        },
    });
    const throwingHandler = makeHandler(throwingList.backend, 500);
    const listError = await sendRpc(throwingHandler, toolsListRequest(1));
    assert.deepEqual(listError, {
        jsonrpc: '2.0',
        id: 1,
        error: EXPECTED_INTERNAL_ERROR,
    });
    assert.ok(!JSON.stringify(listError).includes('runtime.ts'));
    assert.ok(!JSON.stringify(listError).includes(' at '));
    assert.deepEqual((await sendRpc(throwingHandler, { jsonrpc: '2.0', id: 2, method: 'ping' })).result, {});

    // Non-array listTools results -> INTERNAL_ERROR.
    for (const [index, value] of [null, {}, 'nope', 42].entries()) {
        const badList = makeStub({ listTools: () => value });
        const handler = makeHandler(badList.backend, 500);
        const response = await sendRpc(handler, toolsListRequest(10 + index));
        assert.deepEqual(response.error, EXPECTED_INTERNAL_ERROR);
    }

    // Rejected callTool -> fixed tool error; no stack/filter leak; ping works.
    const rejecting = makeStub({
        callTool: async () => {
            throw new Error('boom at /repo/mcp/runtime.ts:1 account_email="x" CANARY-err');
        },
    });
    const rejectingHandler = makeHandler(rejecting.backend, 500);
    const rejectedResponse = await callToolRpc(rejectingHandler, 1, 'get_store_overview', { days: 7 });
    assert.deepEqual(rejectedResponse.result, {
        content: [{ type: 'text', text: 'Tool execution failed.' }],
        isError: true,
        resultType: 'complete',
    });
    assertNoStackOrSecret(JSON.stringify(rejectedResponse), 'rejected call', ['CANARY-err', 'boom']);
    assert.deepEqual(
        (await sendRpc(rejectingHandler, { jsonrpc: '2.0', id: 2, method: 'ping' })).result,
        {}
    );

    // Synchronous throw inside callTool maps to the same tool error.
    const syncThrow = makeStub({
        callTool: () => {
            throw new Error('sync boom');
        },
    });
    const syncHandler = makeHandler(syncThrow.backend, 500);
    const syncResponse = await callToolRpc(syncHandler, 1, 'get_store_overview', { days: 7 });
    assert.deepEqual(syncResponse.result, {
        content: [{ type: 'text', text: 'Tool execution failed.' }],
        isError: true,
        resultType: 'complete',
    });

    // Malformed outcomes -> INTERNAL_ERROR.
    for (const [index, outcome] of [null, {}, { kind: 'bogus' }].entries()) {
        const malformed = makeStub({ callTool: () => outcome });
        const handler = makeHandler(malformed.backend, 500);
        const response = await callToolRpc(handler, 20 + index, 'get_store_overview', { days: 7 });
        assert.deepEqual(response.error, EXPECTED_INTERNAL_ERROR);
    }

    // An isError outcome never carries structuredContent even if the backend supplies it.
    const errorWithStructured = makeStub({
        callTool: () => ({
            kind: 'result',
            text: 'bad data',
            structured: { summary: 'bad data', data: { secret: true } },
            isError: true,
        }),
    });
    const structuredHandler = makeHandler(errorWithStructured.backend, 500);
    const structuredResponse = await callToolRpc(structuredHandler, 1, 'get_store_overview', { days: 7 });
    assert.deepEqual(structuredResponse.result, {
        content: [{ type: 'text', text: 'bad data' }],
        isError: true,
        resultType: 'complete',
    });

    // Omitted arguments default to {} and are passed to the backend.
    const spy = makeStub({});
    const spyHandler = makeHandler(spy.backend, 500);
    await sendRpc(spyHandler, {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'get_store_overview', ...META_2026 },
    });
    assert.deepEqual(spy.calls[0], { name: 'get_store_overview', args: {} });

    // Late rejection after timeout is suppressed (no unhandledRejection) and ping still works.
    let lateSettled: (() => void) | undefined;
    const settledSignal = new Promise<void>((resolve) => {
        lateSettled = resolve;
    });
    let unhandled = 0;
    const onUnhandled = (): void => {
        unhandled += 1;
    };
    process.on('unhandledRejection', onUnhandled);
    try {
        const late = makeStub({
            callTool: () =>
                new Promise((_resolve, reject) => {
                    setTimeout(() => {
                        if (lateSettled) lateSettled();
                        reject(new Error('late-canary-failure'));
                    }, 150);
                }),
        });
        const lateHandler = makeHandler(late.backend, 60);
        const lateResponse = await callToolRpc(lateHandler, 1, 'get_store_overview', { days: 7 });
        assert.deepEqual(lateResponse.result, {
            content: [{ type: 'text', text: 'Tool execution timed out.' }],
            isError: true,
            resultType: 'complete',
        });
        await settledSignal;
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(unhandled, 0, '[swarm-a] timed-out promise rejection was not suppressed');
        assert.deepEqual((await sendRpc(lateHandler, { jsonrpc: '2.0', id: 2, method: 'ping' })).result, {});
    } finally {
        process.off('unhandledRejection', onUnhandled);
    }
});

// ---------------------------------------------------------------------------
// 8. Bridge config output (no spawn) + docs/env/package consistency
// ---------------------------------------------------------------------------

test('swarm-a: bridge config is paste-ready and never spawns; docs/env/package stay consistent', async () => {
    const canary = 'CANARY-swarm-a-config-pw-9b3f';
    const adminCanary = 'CANARY-swarm-a-config-admin-2c7d';
    const tempDir = mkdtempSync(path.join(os.tmpdir(), 'swarm-a-config-'));
    const markerPath = path.join(tempDir, 'server-was-spawned.marker');
    const trapServer = path.join(tempDir, 'trap-server.mjs');
    writeFileSync(
        trapServer,
        `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(markerPath)}, 'spawned');\n`,
        'utf8'
    );
    try {
        const env = minimalBridgeEnv({
            PB_URL: 'http://127.0.0.1:8095',
            ACCOUNT_EMAIL: undefined,
            NEXT_PUBLIC_ACCOUNT_EMAIL: 'fallback@swarm.invalid',
            POCKETBASE_SUPERUSER_EMAIL: 'real-superuser@example.invalid',
            POCKETBASE_SUPERUSER_PASSWORD: canary,
            PB_ADMIN_PASSWORD: adminCanary,
            LUMINILA_MCP_PROFILE: 'operator',
            LUMINILA_MCP_ENABLE_WRITES: '1',
            LUMINILA_MCP_ACTOR: 'custom-actor',
        });
        const result = await runProcess(
            process.execPath,
            [BRIDGE, '--server', trapServer, 'config', '--json'],
            { cwd: tempDir, env, input: '' }
        );
        assert.equal(result.code, 0, `[swarm-a] config exit; stderr=${result.stderr}`);
        assert.equal(existsSync(markerPath), false, '[swarm-a] config must never spawn the server entry');
        const lines = nonEmptyLines(result.stdout);
        assert.equal(lines.length, 1, `[swarm-a] config must print one JSON line; got ${JSON.stringify(result.stdout)}`);
        const output = JSON.parse(lines[0]) as {
            mcpServers?: {
                luminila?: { command?: string; args?: string[]; env?: Record<string, string> };
            };
        };
        assert.deepEqual(Object.keys(output), ['mcpServers']);
        assert.deepEqual(Object.keys(output.mcpServers ?? {}), ['luminila']);
        const luminila = output.mcpServers?.luminila;
        assert.ok(luminila);
        assert.deepEqual(Object.keys(luminila).sort(), ['args', 'command', 'env']);
        assert.equal(luminila.command, 'node');
        assert.deepEqual(luminila.args, [LAUNCHER]);
        assert.equal(existsSync(String(luminila.args?.[0])), true, '[swarm-a] config args[0] must exist on disk');
        const expectedKeys = [
            'PB_URL',
            'ACCOUNT_EMAIL',
            'POCKETBASE_SUPERUSER_EMAIL',
            'POCKETBASE_SUPERUSER_PASSWORD',
            'LUMINILA_MCP_PROFILE',
            'LUMINILA_MCP_ENABLE_WRITES',
            'LUMINILA_MCP_ACTOR',
        ];
        assert.deepEqual(Object.keys(luminila.env ?? {}), expectedKeys);
        assert.deepEqual(luminila.env, {
            PB_URL: 'http://127.0.0.1:8095',
            ACCOUNT_EMAIL: 'fallback@swarm.invalid',
            POCKETBASE_SUPERUSER_EMAIL: '<set-superuser-email>',
            POCKETBASE_SUPERUSER_PASSWORD: '<set-superuser-password>',
            LUMINILA_MCP_PROFILE: 'analyst',
            LUMINILA_MCP_ENABLE_WRITES: '0',
            LUMINILA_MCP_ACTOR: 'mcp-client',
        });
        assert.ok(!result.stdout.includes(canary));
        assert.ok(!result.stderr.includes(canary));
        assert.ok(!result.stdout.includes(adminCanary));
        assert.ok(!result.stdout.includes('real-superuser@example.invalid'));
        assert.ok(!result.stdout.includes('custom-actor'));
        assert.ok(!result.stderr.includes(' at '));

        // README must document the exact commands this suite exercised.
        const readme = readFileSync(README_PATH, 'utf8');
        const readmeLines = readme.split(/\r?\n/).map((line) => line.trim());
        for (const command of [
            'node mcp/bridge.mjs tools',
            'node mcp/bridge.mjs tools --json',
            'node mcp/bridge.mjs call get_store_overview "{\\"days\\":7}"',
            'node mcp/bridge.mjs config --json',
        ]) {
            assert.ok(
                readmeLines.includes(command),
                `[swarm-a] README missing exercised command: ${command}`
            );
        }
        for (const phrase of [
            'user-performed',
            'not verified by shell probes',
            'DEP0205',
            '--require-live',
            'MCP_CONFIG_ERROR',
            'PB_ADMIN_EMAIL',
            'PB_ADMIN_PASSWORD',
            'LUMINILA_MCP_TIMEOUT_MS',
            'confirm',
        ]) {
            assert.ok(readme.includes(phrase), `[swarm-a] README missing required phrase: ${phrase}`);
        }

        // env.example.txt MCP section documents every server/bridge key as comments only.
        const envExample = readFileSync(ENV_EXAMPLE_PATH, 'utf8');
        const mcpHeader = '# MCP SERVER';
        const headerIndex = envExample.indexOf(mcpHeader);
        assert.ok(headerIndex > 0, '[swarm-a] env.example.txt missing MCP section header');
        const mcpSection = envExample.slice(headerIndex);
        const requiredKeys = [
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
        ];
        for (const key of requiredKeys) {
            const commented = new RegExp(`^#\\s*${key}=`, 'm');
            assert.ok(commented.test(mcpSection), `[swarm-a] env.example MCP section missing commented ${key}=`);
        }
        for (const secretKey of ['POCKETBASE_SUPERUSER_PASSWORD', 'PB_ADMIN_PASSWORD']) {
            const uncommented = new RegExp(`^\\s*${secretKey}=`, 'm');
            assert.equal(uncommented.test(mcpSection), false, `[swarm-a] env.example has uncommented ${secretKey}=`);
        }
        assert.equal(/\bCANARY\b/.test(mcpSection), false, '[swarm-a] env.example MCP section has CANARY');
        assert.equal(/-----BEGIN/.test(mcpSection), false, '[swarm-a] env.example MCP section has a PEM key');
        assert.equal(/sk-[A-Za-z0-9_-]{20,}/.test(mcpSection), false, '[swarm-a] env.example MCP section has an sk- token');
        assert.equal(/shpat_/.test(mcpSection), false, '[swarm-a] env.example MCP section has a Shopify token');

        // Example config and generated config share the same 7 keys and fixed values.
        const example = JSON.parse(readFileSync(EXAMPLE_CONFIG_PATH, 'utf8')) as {
            mcpServers?: {
                luminila?: { command?: string; args?: string[]; env?: Record<string, string> };
            };
        };
        const exampleLuminila = example.mcpServers?.luminila;
        assert.ok(exampleLuminila);
        assert.equal(exampleLuminila.command, 'node');
        assert.deepEqual(exampleLuminila.args, ['<ABS_REPO_PATH>/mcp/launcher.mjs']);
        assert.deepEqual(Object.keys(exampleLuminila.env ?? {}), expectedKeys);
        for (const key of expectedKeys) {
            if (key === 'PB_URL' || key === 'ACCOUNT_EMAIL') continue;
            assert.equal(
                exampleLuminila.env?.[key],
                luminila.env?.[key],
                `[swarm-a] example config differs from generated config for ${key}`
            );
        }
        assert.equal(exampleLuminila.env?.PB_URL, 'http://127.0.0.1:8090');
        assert.equal(exampleLuminila.env?.ACCOUNT_EMAIL, '<set-your-account-email>');
        const normalizedExampleArg = path.normalize(
            String(exampleLuminila.args?.[0]).replace('<ABS_REPO_PATH>', REPO_ROOT)
        );
        assert.equal(normalizedExampleArg, path.normalize(String(luminila.args?.[0])));

        // package.json MCP script targets exist and the test chain ends with them.
        const pkg = JSON.parse(readFileSync(PACKAGE_JSON_PATH, 'utf8')) as {
            scripts?: Record<string, string>;
        };
        const scripts = pkg.scripts ?? {};
        const scriptFiles = (value: string): string[] =>
            Array.from(value.matchAll(/(?:^|\s)tsx\s+([^\s&]+)/g)).map((match) => match[1]);
        for (const name of ['test:mcp', 'verify:mcp']) {
            const files = scriptFiles(scripts[name] ?? '');
            assert.ok(files.length > 0, `[swarm-a] script ${name} has no tsx target`);
            for (const file of files) {
                assert.equal(existsSync(path.join(REPO_ROOT, file)), true, `[swarm-a] ${name} target missing: ${file}`);
            }
        }
        for (const file of ['src/scripts/test-mcp-server.ts', 'src/scripts/test-mcp-bridge.ts', 'src/scripts/verify-mcp-live.ts']) {
            assert.equal(existsSync(path.join(REPO_ROOT, file)), true, `[swarm-a] missing MCP script ${file}`);
        }
        assert.equal(
            String(scripts.test ?? '').endsWith(
                ' && tsx src/scripts/test-mcp-server.ts && tsx src/scripts/test-mcp-bridge.ts'
            ),
            true,
            '[swarm-a] package.json test chain must end with both MCP test scripts'
        );
    } finally {
        rmSync(tempDir, { recursive: true, force: true });
    }
});

// ---------------------------------------------------------------------------
// 9. Live verifier gating (local preconditions only, no live PB, no evidence writes)
// ---------------------------------------------------------------------------

test('swarm-a: verifier gates with exact reasons under --require-live, env flag and skip mode', async () => {
    const canary = 'CANARY-swarm-a-verify-4c81';
    const baseEnv = cleanBaseEnv();
    const missingEnv: Record<string, string | undefined> = {
        PB_URL: 'http://127.0.0.1:1',
        PB_SUPERUSER_EMAIL: undefined,
        PB_SUPERUSER_PASSWORD: undefined,
        ACCOUNT_EMAIL: undefined,
        NEXT_PUBLIC_ACCOUNT_EMAIL: undefined,
        LUMINILA_MCP_REQUIRE_LIVE: undefined,
    };
    const fullEnv: Record<string, string | undefined> = {
        ...missingEnv,
        PB_SUPERUSER_EMAIL: 'fixture-superuser@swarm.invalid',
        PB_SUPERUSER_PASSWORD: canary,
        ACCOUNT_EMAIL: 'fixture-admin@swarm.invalid',
    };
    const makeEnv = (overrides: Record<string, string | undefined>): NodeJS.ProcessEnv => {
        const env: NodeJS.ProcessEnv = { ...baseEnv };
        applyOverrides(env, overrides);
        return env;
    };
    const runVerifier = (args: string[], overrides: Record<string, string | undefined>) =>
        runProcess(process.execPath, ['--import', 'tsx', VERIFY_SCRIPT, ...args], {
            cwd: REPO_ROOT,
            env: makeEnv(overrides),
            input: '',
            timeoutMs: 90000,
        });

    const cases: Array<{
        label: string;
        args: string[];
        env: Record<string, string | undefined>;
        exit: number;
        expected: string;
    }> = [
        {
            label: 'unreachable PB + --require-live',
            args: ['--require-live'],
            env: fullEnv,
            exit: 3,
            expected: 'LIVE_CHECK_BLOCKED: PocketBase is not reachable at http://127.0.0.1:1/api/health',
        },
        {
            label: 'unreachable PB without require-live',
            args: [],
            env: fullEnv,
            exit: 0,
            expected: 'SKIP verify-mcp-live: PocketBase is not reachable at http://127.0.0.1:1/api/health',
        },
        {
            label: 'missing env + --require-live',
            args: ['--require-live'],
            env: missingEnv,
            exit: 3,
            expected: 'LIVE_CHECK_BLOCKED: missing env PB_SUPERUSER_EMAIL, PB_SUPERUSER_PASSWORD, ACCOUNT_EMAIL',
        },
        {
            label: 'missing env + LUMINILA_MCP_REQUIRE_LIVE=true',
            args: [],
            env: { ...missingEnv, LUMINILA_MCP_REQUIRE_LIVE: 'true' },
            exit: 3,
            expected: 'LIVE_CHECK_BLOCKED: missing env PB_SUPERUSER_EMAIL, PB_SUPERUSER_PASSWORD, ACCOUNT_EMAIL',
        },
        {
            label: 'missing env + LUMINILA_MCP_REQUIRE_LIVE=0',
            args: [],
            env: { ...missingEnv, LUMINILA_MCP_REQUIRE_LIVE: '0' },
            exit: 0,
            expected: 'SKIP verify-mcp-live: missing env PB_SUPERUSER_EMAIL, PB_SUPERUSER_PASSWORD, ACCOUNT_EMAIL',
        },
    ];

    const results = await Promise.all(
        cases.map(async (entry) => ({ entry, result: await runVerifier(entry.args, entry.env) }))
    );
    for (const { entry, result } of results) {
        const context = `${entry.label}`;
        assert.equal(result.code, entry.exit, `[swarm-a] ${context}: exit code; stdout=${result.stdout} stderr=${result.stderr}`);
        assert.equal(result.stdout.trim(), entry.expected, `[swarm-a] ${context}: stdout reason mismatch`);
        assert.ok(!result.stdout.includes(canary), `[swarm-a] ${context}: stdout leaked canary`);
        assert.ok(!result.stderr.includes(canary), `[swarm-a] ${context}: stderr leaked canary`);
        assert.ok(!result.stdout.includes('FAIL '), `[swarm-a] ${context}: unexpected check output`);
        assert.ok(!result.stdout.includes('MCP_LIVE_RESULT:'), `[swarm-a] ${context}: live body must not run`);
    }
});
