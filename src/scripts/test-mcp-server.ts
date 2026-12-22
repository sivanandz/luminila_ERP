/**
 * Team A tests for the Luminila MCP server core.
 *
 * Run: node --import tsx src/scripts/test-mcp-server.ts
 *
 * Covers config, protocol framing/versions/notifications/timeouts/error table,
 * launcher behavior, and (in later slices) catalog/read dispatch, write gate,
 * sanitization and redaction. No live PocketBase required.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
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
import { getHarnessProfile } from '../lib/ai/harness';
import { findTool, toolsForProfile } from '../lib/ai/tools/registry';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const LAUNCHER = path.join(REPO_ROOT, 'mcp', 'launcher.mjs');
const MIN_ACCOUNT = 'fixture-admin@swarm.invalid';

const READ_DESC: McpToolDescriptor = {
    name: 'get_store_overview',
    title: 'Store overview',
    description: 'Fixture read tool.',
    inputSchema: {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        type: 'object',
        properties: { days: { type: 'integer' } },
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

const META_2026 = {
    _meta: {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientCapabilities': {},
    },
};

const META_2025_11 = {
    _meta: {
        'io.modelcontextprotocol/protocolVersion': '2025-11-25',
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

interface FakeBackendOptions {
    tools?: McpToolDescriptor[];
    listTools?: () => unknown;
    callTool?: (name: unknown, args: unknown) => unknown;
}

function makeFakeBackend(options: FakeBackendOptions = {}) {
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
    return createMcpHandler({
        backend,
        serverInfo: { name: 'luminila-mcp', version: '1.0.0' },
        timeoutMs,
    });
}

function requestLine(id: string | number, method: string, params?: unknown): string {
    const message: Record<string, unknown> = { jsonrpc: '2.0', id, method };
    if (params !== undefined) message.params = params;
    return JSON.stringify(message);
}

async function rpc(
    handler: ReturnType<typeof createMcpHandler>,
    id: string | number,
    method: string,
    params?: unknown
): Promise<Record<string, unknown>> {
    const raw = await handler.handleLine(requestLine(id, method, params));
    assert.ok(raw !== null, `expected a response line for ${method}`);
    return JSON.parse(raw) as Record<string, unknown>;
}

function cleanMinimalEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env };
    const stripped = /^(PB_URL|NEXT_PUBLIC_POCKETBASE_URL|NEXT_PUBLIC_ACCOUNT_EMAIL|ACCOUNT_EMAIL|POCKETBASE_SUPERUSER_EMAIL|POCKETBASE_SUPERUSER_PASSWORD|PB_ADMIN_EMAIL|PB_ADMIN_PASSWORD|TENANT_MODE|NEXT_PUBLIC_TENANT_MODE)$/;
    for (const key of Object.keys(env)) {
        if (stripped.test(key) || key.startsWith('LUMINILA_MCP_')) delete env[key];
    }
    env.ACCOUNT_EMAIL = MIN_ACCOUNT;
    env.LUMINILA_MCP_PROFILE = 'analyst';
    env.LUMINILA_MCP_ENABLE_WRITES = '0';
    for (const [key, value] of Object.entries(extra)) env[key] = value;
    return env;
}

interface RunResult {
    code: number | null;
    signal: NodeJS.Signals | null;
    stdout: string;
    stderr: string;
}

function runProcess(
    command: string,
    args: string[],
    options: {
        cwd?: string;
        env?: NodeJS.ProcessEnv;
        input?: string;
        timeoutMs?: number;
    } = {}
): Promise<RunResult> {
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
        if (options.input !== undefined) child.stdin.write(options.input);
        child.stdin.end();
    });
}

function baseEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
    return { NEXT_PUBLIC_ACCOUNT_EMAIL: 'Fixture-Admin@Swarm.Invalid', ...extra };
}

function waitUntil(predicate: () => boolean, timeoutMs = 30000): Promise<void> {
    return new Promise<void>((resolve, reject) => {
        const started = Date.now();
        const check = (): void => {
            if (predicate()) {
                resolve();
                return;
            }
            if (Date.now() - started > timeoutMs) {
                reject(new Error('waitUntil timed out'));
                return;
            }
            setTimeout(check, 25);
        };
        check();
    });
}

function expectConfigError(env: NodeJS.ProcessEnv, code: string): void {
    let caught: unknown;
    try {
        resolveMcpConfig(env);
    } catch (error) {
        caught = error;
    }
    assert.ok(caught instanceof McpConfigError, `expected McpConfigError ${code}`);
    assert.equal((caught as McpConfigError).code, code);
}

// ---------------------------------------------------------------------------
// Config resolution
// ---------------------------------------------------------------------------

test('config: defaults and account precedence', () => {
    const cfg = resolveMcpConfig(baseEnv());
    assert.equal(cfg.accountEmail, 'fixture-admin@swarm.invalid');
    assert.equal(cfg.profile, 'analyst');
    assert.equal(cfg.writesEnabled, false);
    assert.equal(cfg.actor, 'mcp-client');
    assert.equal(cfg.timeoutMs, 15000);
    assert.deepEqual(cfg.secretValues, []);

    const serverOnly = resolveMcpConfig({ ACCOUNT_EMAIL: '  Mixed@Case.Invalid ' });
    assert.equal(serverOnly.accountEmail, 'mixed@case.invalid');

    const bothEqual = resolveMcpConfig({
        ACCOUNT_EMAIL: 'same@swarm.invalid',
        NEXT_PUBLIC_ACCOUNT_EMAIL: ' SAME@swarm.invalid ',
    });
    assert.equal(bothEqual.accountEmail, 'same@swarm.invalid');
});

test('config: profile, writes, actor and timeout parsing', () => {
    const operator = resolveMcpConfig(
        baseEnv({
            LUMINILA_MCP_PROFILE: ' operator ',
            LUMINILA_MCP_ENABLE_WRITES: ' TRUE ',
            LUMINILA_MCP_ACTOR: ' mcp-operator ',
            LUMINILA_MCP_TIMEOUT_MS: ' 120000 ',
        })
    );
    assert.equal(operator.profile, 'operator');
    assert.equal(operator.writesEnabled, true);
    assert.equal(operator.actor, 'mcp-operator');
    assert.equal(operator.timeoutMs, 120000);

    for (const falsy of ['0', 'false', 'FALSE', '', '   ']) {
        const cfg = resolveMcpConfig(baseEnv({ LUMINILA_MCP_ENABLE_WRITES: falsy }));
        assert.equal(cfg.writesEnabled, false);
    }
    const minTimeout = resolveMcpConfig(baseEnv({ LUMINILA_MCP_TIMEOUT_MS: '100' }));
    assert.equal(minTimeout.timeoutMs, 100);

    const actor120 = 'a'.repeat(120);
    assert.equal(resolveMcpConfig(baseEnv({ LUMINILA_MCP_ACTOR: actor120 })).actor, actor120);
});

test('config: fail-closed error codes', () => {
    expectConfigError({}, 'ACCOUNT_EMAIL_REQUIRED');
    expectConfigError({ ACCOUNT_EMAIL: '   ' }, 'ACCOUNT_EMAIL_REQUIRED');
    expectConfigError(
        { ACCOUNT_EMAIL: 'a@swarm.invalid', NEXT_PUBLIC_ACCOUNT_EMAIL: 'b@swarm.invalid' },
        'ACCOUNT_EMAIL_MISMATCH'
    );
    expectConfigError(baseEnv({ LUMINILA_MCP_PROFILE: 'admin' }), 'INVALID_PROFILE');
    for (const bad of ['yes', '2', 'on', 'truthy']) {
        expectConfigError(baseEnv({ LUMINILA_MCP_ENABLE_WRITES: bad }), 'INVALID_WRITES_FLAG');
    }
    expectConfigError(baseEnv({ LUMINILA_MCP_ACTOR: 'x'.repeat(121) }), 'INVALID_ACTOR');
    for (const bad of ['99', '120001', '100.5', 'abc', '-100', '1e3', '100ms']) {
        expectConfigError(baseEnv({ LUMINILA_MCP_TIMEOUT_MS: bad }), 'INVALID_TIMEOUT');
    }
    expectConfigError(baseEnv({ TENANT_MODE: 'multi' }), 'MULTI_ACCOUNT_UNSUPPORTED');
    expectConfigError(baseEnv({ NEXT_PUBLIC_TENANT_MODE: 'MULTI' }), 'MULTI_ACCOUNT_UNSUPPORTED');
    expectConfigError(baseEnv({ TENANT_MODE: 'multitenant' }), 'MULTI_ACCOUNT_UNSUPPORTED');
    expectConfigError(baseEnv({ NEXT_PUBLIC_TENANT_MODE: 'on' }), 'MULTI_ACCOUNT_UNSUPPORTED');
    // Both single (case/trim tolerated) is allowed.
    assert.equal(
        resolveMcpConfig(baseEnv({ TENANT_MODE: ' single ', NEXT_PUBLIC_TENANT_MODE: 'SINGLE' })).profile,
        'analyst'
    );
});

test('config: secret collection masks only matching keys of length >= 4', () => {
    const cfg = resolveMcpConfig(
        baseEnv({
            POCKETBASE_SUPERUSER_PASSWORD: 'super-secret-value',
            PB_ADMIN_PASSWORD: 'abcd',
            SHORT_TOKEN: 'abc',
            OPENAI_COMPAT_API_KEY: 'sk-long-key-value',
            CUSTOMER_SESSION_SECRET: 'session-secret-value',
            LUMINILA_MCP_ACTOR: 'actor-value',
            ACCOUNT_EMAIL_EMPTY_SECRET: '',
        })
    );
    assert.ok(cfg.secretValues.includes('super-secret-value'));
    assert.ok(cfg.secretValues.includes('abcd'));
    assert.ok(cfg.secretValues.includes('sk-long-key-value'));
    assert.ok(cfg.secretValues.includes('session-secret-value'));
    assert.ok(!cfg.secretValues.includes('abc'));
    assert.ok(!cfg.secretValues.includes('actor-value'));
    assert.ok(!cfg.secretValues.includes(''));
    assert.equal(new Set(cfg.secretValues).size, cfg.secretValues.length);
    for (const secret of cfg.secretValues) {
        assert.ok(!String(new McpConfigError('X').message).includes(secret));
    }
});

// ---------------------------------------------------------------------------
// Framing / error table
// ---------------------------------------------------------------------------

test('framing: parse errors, non-object JSON, batches, invalid requests', async () => {
    const { backend } = makeFakeBackend();
    const handler = makeHandler(backend);

    const parse = JSON.parse((await handler.handleLine('{not json')) as string);
    assert.deepEqual(parse, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error.', data: { code: 'PARSE_ERROR' } },
    });

    for (const raw of ['"text"', '123', 'true', 'null']) {
        const response = JSON.parse((await handler.handleLine(raw)) as string);
        assert.deepEqual(response.error, {
            code: -32600,
            message: 'Invalid Request.',
            data: { code: 'INVALID_REQUEST' },
        });
        assert.equal(response.id, null);
    }

    for (const raw of ['[]', '[{}]', '[{"jsonrpc":"2.0","id":1,"method":"ping"}]']) {
        const response = JSON.parse((await handler.handleLine(raw)) as string);
        assert.deepEqual(response, {
            jsonrpc: '2.0',
            id: null,
            error: { code: -32600, message: 'Invalid Request.', data: { code: 'BATCH_NOT_SUPPORTED' } },
        });
    }

    const badJsonrpc = JSON.parse((await handler.handleLine('{"jsonrpc":"1.0","id":7,"method":"ping"}')) as string);
    assert.equal(badJsonrpc.id, 7);
    assert.deepEqual(badJsonrpc.error.data, { code: 'INVALID_REQUEST' });

    for (const badId of ['{"jsonrpc":"2.0","id":null,"method":"ping"}', '{"jsonrpc":"2.0","id":true,"method":"ping"}', '{"jsonrpc":"2.0","id":{},"method":"ping"}']) {
        const response = JSON.parse((await handler.handleLine(badId)) as string);
        assert.equal(response.id, null);
        assert.deepEqual(response.error, {
            code: -32600,
            message: 'Invalid Request.',
            data: { code: 'INVALID_REQUEST' },
        });
    }

    for (const badMethod of [
        '{"jsonrpc":"2.0","id":8}',
        '{"jsonrpc":"2.0","id":8,"method":""}',
        '{"jsonrpc":"2.0","id":8,"method":5}',
    ]) {
        const response = JSON.parse((await handler.handleLine(badMethod)) as string);
        assert.equal(response.id, 8);
        assert.deepEqual(response.error.data, { code: 'INVALID_REQUEST' });
    }
});

test('framing: empty lines, whitespace lines, CRLF and oversize lines', async () => {
    const { backend } = makeFakeBackend();
    const handler = makeHandler(backend);
    assert.equal(await handler.handleLine(''), null);
    assert.equal(await handler.handleLine('   \t  '), null);
    const crlf = JSON.parse((await handler.handleLine('{"jsonrpc":"2.0","id":1,"method":"ping"}\r')) as string);
    assert.deepEqual(crlf.result, {});

    const huge = `{"jsonrpc":"2.0","id":1,"method":"ping","pad":"${'x'.repeat(MAX_LINE_BYTES)}"}`;
    const response = JSON.parse((await handler.handleLine(huge)) as string);
    assert.deepEqual(response, {
        jsonrpc: '2.0',
        id: null,
        error: {
            code: -32600,
            message: 'Message too large.',
            data: { code: 'MESSAGE_TOO_LARGE', maxBytes: 1048576 },
        },
    });
});

test('notifications: silent and never execute side effects; notifications/* with id -> METHOD_NOT_FOUND', async () => {
    const { backend, calls } = makeFakeBackend();
    const handler = makeHandler(backend);

    assert.equal(await handler.handleLine('{"jsonrpc":"2.0","method":"notifications/initialized"}'), null);
    assert.equal(await handler.handleLine('{"jsonrpc":"2.0","method":"notifications/cancelled"}'), null);
    assert.equal(await handler.handleLine('{"jsonrpc":"2.0","method":"notifications/unknown"}'), null);
    assert.equal(await handler.handleLine('{"jsonrpc":"2.0","method":"some/unknown"}'), null);
    assert.equal(await handler.handleLine(JSON.stringify({ jsonrpc: '2.0', method: 'tools/list' })), null);
    assert.equal(
        await handler.handleLine(
            JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'get_store_overview', arguments: {} } })
        ),
        null
    );
    assert.equal(calls.length, 0);
    assert.equal(await handler.handleLine('{"jsonrpc":"2.0","method":"tools/call","params":null}'), null);

    const withId = JSON.parse(
        (await handler.handleLine('{"jsonrpc":"2.0","id":9,"method":"notifications/initialized"}')) as string
    );
    assert.deepEqual(withId, {
        jsonrpc: '2.0',
        id: 9,
        error: { code: -32601, message: 'Method not found.', data: { code: 'METHOD_NOT_FOUND' } },
    });

    const unknown = JSON.parse((await handler.handleLine('{"jsonrpc":"2.0","id":5,"method":"resources/list"}')) as string);
    assert.deepEqual(unknown, {
        jsonrpc: '2.0',
        id: 5,
        error: { code: -32601, message: 'Method not found.', data: { code: 'METHOD_NOT_FOUND' } },
    });
});

// ---------------------------------------------------------------------------
// Versions / discovery / initialize / ping
// ---------------------------------------------------------------------------

test('discover: exact 2026-07-28 payload without handshake or metadata', async () => {
    const { backend } = makeFakeBackend();
    const handler = makeHandler(backend);
    const raw = await handler.handleLine('{"jsonrpc":"2.0","id":1,"method":"server/discover"}');
    assert.equal(
        raw,
        '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2026-07-28","supportedVersions":["2026-07-28","2025-11-25","2025-06-18","2024-11-05"],"capabilities":{"tools":{"listChanged":false}},"serverInfo":{"name":"luminila-mcp","version":"1.0.0"},"resultType":"complete"}}'
    );
    assert.deepEqual([...SUPPORTED_VERSIONS], ['2026-07-28', '2025-11-25', '2025-06-18', '2024-11-05']);
    assert.equal(PRIMARY_VERSION, '2026-07-28');
});

test('initialize: version selection and validation', async () => {
    const { backend } = makeFakeBackend();

    for (const version of ['2025-11-25', '2025-06-18', '2024-11-05']) {
        const handler = makeHandler(backend);
        const response = await rpc(handler, 1, 'initialize', {
            protocolVersion: version,
            capabilities: {},
            clientInfo: { name: 'test', version: '1.0.0' },
        });
        const result = response.result as Record<string, unknown>;
        assert.deepEqual(result, {
            protocolVersion: version,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: 'luminila-mcp', version: '1.0.0' },
        });
        assert.ok(!('resultType' in result));
    }

    const fresh = makeHandler(backend);
    const missing = await rpc(fresh, 1, 'initialize', { capabilities: {} });
    assert.deepEqual(missing.result, {
        protocolVersion: '2026-07-28',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'luminila-mcp', version: '1.0.0' },
        resultType: 'complete',
    });

    const unsupportedString = await rpc(makeHandler(backend), 1, 'initialize', { protocolVersion: '2099-01-01' });
    assert.equal((unsupportedString.result as Record<string, unknown>).protocolVersion, '2026-07-28');
    assert.equal((unsupportedString.result as Record<string, unknown>).resultType, 'complete');

    const noParams = await rpc(makeHandler(backend), 1, 'initialize');
    assert.equal((noParams.result as Record<string, unknown>).protocolVersion, '2026-07-28');

    const nonString = await rpc(makeHandler(backend), 1, 'initialize', { protocolVersion: 123 });
    assert.deepEqual(nonString.error, { code: -32602, message: 'Invalid params.', data: { code: 'INVALID_PARAMS' } });

    for (const badParams of ['x', [], null, 5]) {
        const response = await rpc(makeHandler(backend), 2, 'initialize', badParams);
        assert.deepEqual(response.error, {
            code: -32602,
            message: 'Invalid params.',
            data: { code: 'INVALID_PARAMS' },
        });
    }
});

test('ping: always empty result without version metadata', async () => {
    const { backend } = makeFakeBackend();
    const handler = makeHandler(backend);
    const raw = await handler.handleLine('{"jsonrpc":"2.0","id":2,"method":"ping"}');
    assert.equal(raw, '{"jsonrpc":"2.0","id":2,"result":{}}');
    const withMeta = await rpc(handler, 3, 'ping', { _meta: { 'io.modelcontextprotocol/protocolVersion': '2025-06-18' } });
    assert.deepEqual(withMeta.result, {});
});

// ---------------------------------------------------------------------------
// Metadata, precedence, descriptor/result matrix
// ---------------------------------------------------------------------------

test('version precedence: _meta wins over handshake in both directions', async () => {
    const { backend } = makeFakeBackend();
    const handler = makeHandler(backend);

    await rpc(handler, 1, 'initialize', { protocolVersion: '2025-11-25' });
    const listLegacy = await rpc(handler, 2, 'tools/list', {});
    assert.ok(!('resultType' in (listLegacy.result as Record<string, unknown>)));
    assert.equal((listLegacy.result as { tools: McpToolDescriptor[] }).tools.length, 2);

    const list2026 = await rpc(handler, 3, 'tools/list', META_2026);
    assert.equal((list2026.result as Record<string, unknown>).resultType, 'complete');

    // Handshake state is unchanged by a request-level override.
    const listLegacyAgain = await rpc(handler, 4, 'tools/list', {});
    assert.ok(!('resultType' in (listLegacyAgain.result as Record<string, unknown>)));

    const handler2 = makeHandler(backend);
    await rpc(handler2, 1, 'initialize', { protocolVersion: '2024-11-05' });
    const list2024 = await rpc(handler2, 2, 'tools/list', {});
    const tool2024 = (list2024.result as { tools: Array<Record<string, unknown>> }).tools[0];
    assert.deepEqual(Object.keys(tool2024), ['name', 'description', 'inputSchema']);

    const list2025 = await rpc(handler2, 3, 'tools/list', META_2025_11);
    const tool2025 = (list2025.result as { tools: Array<Record<string, unknown>> }).tools[0];
    assert.deepEqual(Object.keys(tool2025), ['name', 'title', 'description', 'inputSchema', 'annotations']);
});

test('version metadata errors: missing, unsupported, malformed, legacy tolerance', async () => {
    const { backend } = makeFakeBackend();
    const handler = makeHandler(backend);

    const missing = await rpc(handler, 1, 'tools/list', {});
    assert.deepEqual(missing.error, {
        code: -32602,
        message: 'Protocol version metadata is required.',
        data: { code: 'MISSING_PROTOCOL_VERSION', supportedVersions: [...SUPPORTED_VERSIONS] },
    });

    const unsupported = await rpc(handler, 2, 'tools/list', metaFor('2099-01-01'));
    assert.deepEqual(unsupported.error, {
        code: -32602,
        message: 'Unsupported protocol version.',
        data: { code: 'UNSUPPORTED_PROTOCOL_VERSION', supportedVersions: [...SUPPORTED_VERSIONS] },
    });

    for (const badMeta of ['x', [], null, 5]) {
        const response = await rpc(handler, 3, 'tools/list', { _meta: badMeta });
        assert.deepEqual(response.error, {
            code: -32602,
            message: 'Invalid params.',
            data: { code: 'INVALID_PARAMS' },
        });
    }

    // Plain protocolVersion/clientCapabilities tolerated when namespaced is absent.
    const legacyMeta = await rpc(handler, 4, 'tools/list', {
        _meta: { protocolVersion: '2024-11-05', clientCapabilities: {} },
    });
    assert.ok(!('resultType' in (legacyMeta.result as Record<string, unknown>)));
    const legacyTool = (legacyMeta.result as { tools: Array<Record<string, unknown>> }).tools[0];
    assert.ok(!('title' in legacyTool));

    // Namespaced wins over plain when both are present.
    const both = await rpc(handler, 5, 'tools/list', {
        _meta: { 'io.modelcontextprotocol/protocolVersion': '2025-06-18', protocolVersion: '2024-11-05' },
    });
    const bothTool = (both.result as { tools: Array<Record<string, unknown>> }).tools[0];
    assert.ok('title' in bothTool);
    assert.ok('annotations' in bothTool);
});

test('_meta clientCapabilities must be objects for namespaced and legacy keys', async () => {
    const { backend } = makeFakeBackend();
    const handler = makeHandler(backend);
    const malformed = [
        { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': 'not-an-object' } },
        { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': [] } },
        { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': null } },
        { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': 5 } },
        { _meta: { protocolVersion: '2025-11-25', clientCapabilities: [] } },
        { _meta: { protocolVersion: '2025-11-25', clientCapabilities: 'nope' } },
        { _meta: { protocolVersion: '2025-11-25', clientCapabilities: null } },
    ];
    for (const [index, params] of malformed.entries()) {
        const response = await rpc(handler, 70 + index, 'tools/list', params);
        assert.deepEqual(
            response.error,
            { code: -32602, message: 'Invalid params.', data: { code: 'INVALID_PARAMS' } },
            `malformed clientCapabilities case ${index}`
        );
        assert.ok(!('result' in response));
    }
    const callMalformed = await rpc(handler, 80, 'tools/call', {
        name: 'get_store_overview',
        arguments: {},
        _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientCapabilities': 'bad',
        },
    });
    assert.deepEqual(callMalformed.error, {
        code: -32602,
        message: 'Invalid params.',
        data: { code: 'INVALID_PARAMS' },
    });

    const validNamespaced = await rpc(handler, 81, 'tools/list', {
        _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientCapabilities': { roots: {} },
        },
    });
    assert.equal((validNamespaced.result as { resultType?: string }).resultType, 'complete');
    const validLegacy = await rpc(handler, 82, 'tools/list', {
        _meta: { protocolVersion: '2025-11-25', clientCapabilities: {} },
    });
    assert.equal((validLegacy.result as { tools: unknown[] }).tools.length, 2);
    assert.ok(!('resultType' in (validLegacy.result as Record<string, unknown>)));

    // Namespaced key takes precedence: malformed legacy capabilities are
    // ignored when the namespaced capabilities key is a valid object.
    const bothCaps = await rpc(handler, 83, 'tools/list', {
        _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientCapabilities': {},
            clientCapabilities: 'BAD',
        },
    });
    assert.equal((bothCaps.result as { resultType?: string }).resultType, 'complete');
    assert.equal((bothCaps.result as { tools: unknown[] }).tools.length, 2);

    // Namespaced malformed still wins over a valid legacy object.
    const namespacedMalformedLegacyValid = await rpc(handler, 84, 'tools/list', {
        _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientCapabilities': 'BAD',
            clientCapabilities: {},
        },
    });
    assert.deepEqual(namespacedMalformedLegacyValid.error, {
        code: -32602,
        message: 'Invalid params.',
        data: { code: 'INVALID_PARAMS' },
    });
});

test('_meta reserved protocolVersion must be a string for every method', async () => {
    const { backend } = makeFakeBackend();
    const handler = makeHandler(backend);
    const invalidNamespaced = [
        { _meta: { 'io.modelcontextprotocol/protocolVersion': 123 } },
        { _meta: { 'io.modelcontextprotocol/protocolVersion': null } },
        { _meta: { 'io.modelcontextprotocol/protocolVersion': [] } },
        { _meta: { 'io.modelcontextprotocol/protocolVersion': {} } },
        { _meta: { 'io.modelcontextprotocol/protocolVersion': true } },
    ];
    const methods = ['server/discover', 'ping', 'initialize', 'tools/list'];
    for (const [caseIndex, params] of invalidNamespaced.entries()) {
        for (const [methodIndex, method] of methods.entries()) {
            const response = await rpc(handler, 100 + caseIndex * 10 + methodIndex, method, params);
            assert.deepEqual(
                response.error,
                { code: -32602, message: 'Invalid params.', data: { code: 'INVALID_PARAMS' } },
                `namespaced non-string on ${method} case ${caseIndex}`
            );
            assert.ok(!('result' in response));
        }
    }
    const callResponse = await rpc(handler, 199, 'tools/call', {
        name: 'get_store_overview',
        arguments: {},
        _meta: { 'io.modelcontextprotocol/protocolVersion': 123 },
    });
    assert.deepEqual(callResponse.error, {
        code: -32602,
        message: 'Invalid params.',
        data: { code: 'INVALID_PARAMS' },
    });

    // Legacy-only non-string reserved version is rejected too.
    for (const [index, method] of methods.entries()) {
        const response = await rpc(handler, 200 + index, method, { _meta: { protocolVersion: 123 } });
        assert.deepEqual(
            response.error,
            { code: -32602, message: 'Invalid params.', data: { code: 'INVALID_PARAMS' } },
            `legacy non-string on ${method}`
        );
    }

    // Namespaced precedence: valid namespaced string + malformed legacy version accepted.
    const namespacedWins = await rpc(handler, 210, 'tools/list', {
        _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', protocolVersion: 123 },
    });
    assert.equal((namespacedWins.result as { resultType?: string }).resultType, 'complete');
    assert.equal((namespacedWins.result as { tools: unknown[] }).tools.length, 2);

    // Namespaced non-string wins over valid legacy string -> INVALID_PARAMS.
    const namespacedBadWins = await rpc(handler, 211, 'tools/list', {
        _meta: { 'io.modelcontextprotocol/protocolVersion': 123, protocolVersion: '2025-11-25' },
    });
    assert.deepEqual(namespacedBadWins.error, {
        code: -32602,
        message: 'Invalid params.',
        data: { code: 'INVALID_PARAMS' },
    });

    // Valid string versions behave unchanged across methods.
    const discover = await rpc(handler, 220, 'server/discover', {
        _meta: { 'io.modelcontextprotocol/protocolVersion': '2025-11-25' },
    });
    assert.equal((discover.result as { protocolVersion?: string }).protocolVersion, '2026-07-28');
    assert.equal((discover.result as { resultType?: string }).resultType, 'complete');
    const ping = await rpc(handler, 221, 'ping', {
        _meta: { 'io.modelcontextprotocol/protocolVersion': '2025-11-25' },
    });
    assert.deepEqual(ping.result, {});
    const init = await rpc(handler, 222, 'initialize', {
        protocolVersion: '2024-11-05',
        _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' },
    });
    assert.equal((init.result as { protocolVersion?: string }).protocolVersion, '2024-11-05');
    assert.ok(!('resultType' in (init.result as Record<string, unknown>)));
    const listLegacy = await rpc(handler, 223, 'tools/list', {
        _meta: { 'io.modelcontextprotocol/protocolVersion': '2025-11-25' },
    });
    assert.equal((listLegacy.result as { tools: unknown[] }).tools.length, 2);
    assert.ok(!('resultType' in (listLegacy.result as Record<string, unknown>)));
    const listUnsupported = await rpc(handler, 224, 'tools/list', {
        _meta: { 'io.modelcontextprotocol/protocolVersion': '2099-01-01' },
    });
    assert.deepEqual(listUnsupported.error, {
        code: -32602,
        message: 'Unsupported protocol version.',
        data: { code: 'UNSUPPORTED_PROTOCOL_VERSION', supportedVersions: [...SUPPORTED_VERSIONS] },
    });
    const listLegacyPlain = await rpc(handler, 225, 'tools/list', {
        _meta: { protocolVersion: '2024-11-05' },
    });
    assert.ok(!('resultType' in (listLegacyPlain.result as Record<string, unknown>)));
    const tool2024 = (listLegacyPlain.result as { tools: Array<Record<string, unknown>> }).tools[0];
    assert.deepEqual(Object.keys(tool2024), ['name', 'description', 'inputSchema']);
});

test('descriptor projection matrix: 2026/2025-11/2025-06 full; 2024 minimal', async () => {
    const { backend } = makeFakeBackend({ tools: [READ_DESC] });
    for (const version of ['2026-07-28', '2025-11-25', '2025-06-18']) {
        const handler = makeHandler(backend);
        const response = await rpc(handler, 1, 'tools/list', metaFor(version));
        const result = response.result as { tools: Array<Record<string, unknown>>; resultType?: string };
        assert.deepEqual(result.tools, [
            {
                name: 'get_store_overview',
                title: 'Store overview',
                description: 'Fixture read tool.',
                inputSchema: READ_DESC.inputSchema,
                annotations: READ_DESC.annotations,
            },
        ]);
        if (version === '2026-07-28') {
            assert.equal(result.resultType, 'complete');
        } else {
            assert.ok(!('resultType' in result));
        }
    }
    const handler2024 = makeHandler(backend);
    const r2024 = await rpc(handler2024, 1, 'tools/list', metaFor('2024-11-05'));
    const result2024 = r2024.result as { tools: Array<Record<string, unknown>>; resultType?: string };
    assert.deepEqual(result2024.tools, [
        {
            name: 'get_store_overview',
            description: 'Fixture read tool.',
            inputSchema: READ_DESC.inputSchema,
        },
    ]);
    assert.ok(!('resultType' in result2024));
});

test('tools/call result matrix and tool error shape', async () => {
    const { backend, calls } = makeFakeBackend();

    const h2026 = makeHandler(backend);
    const r2026 = await rpc(h2026, 1, 'tools/call', {
        name: 'get_store_overview',
        arguments: { days: 7 },
        ...META_2026,
    });
    assert.deepEqual(r2026.result, {
        content: [{ type: 'text', text: 'ok:get_store_overview' }],
        structuredContent: { summary: 'ok:get_store_overview', data: { name: 'get_store_overview', args: { days: 7 } } },
        isError: false,
        resultType: 'complete',
    });
    assert.deepEqual(calls[0], { name: 'get_store_overview', args: { days: 7 } });

    for (const version of ['2025-11-25', '2025-06-18']) {
        const handler = makeHandler(backend);
        const response = await rpc(handler, 1, 'tools/call', {
            name: 'get_store_overview',
            ...metaFor(version),
        });
        const result = response.result as Record<string, unknown>;
        assert.deepEqual(result.content, [{ type: 'text', text: 'ok:get_store_overview' }]);
        assert.ok('structuredContent' in result);
        assert.equal(result.isError, false);
        assert.ok(!('resultType' in result));
    }
    assert.deepEqual(calls[calls.length - 1].args, {});

    const h2024 = makeHandler(backend);
    const r2024 = await rpc(h2024, 1, 'tools/call', {
        name: 'get_store_overview',
        arguments: {},
        ...metaFor('2024-11-05'),
    });
    assert.deepEqual(r2024.result, {
        content: [{ type: 'text', text: 'ok:get_store_overview' }],
        isError: false,
    });

    const failing = makeFakeBackend({
        callTool: async () => ({
            kind: 'result',
            text: 'Tool execution failed.',
            structured: { summary: 'ignored', data: { leak: true } },
            isError: true,
        }),
    });
    const failHandler = makeHandler(failing.backend);
    const fail2026 = await rpc(failHandler, 1, 'tools/call', {
        name: 'x',
        arguments: {},
        ...META_2026,
    });
    assert.deepEqual(fail2026.result, {
        content: [{ type: 'text', text: 'Tool execution failed.' }],
        isError: true,
        resultType: 'complete',
    });
    const fail2024 = await rpc(failHandler, 2, 'tools/call', {
        name: 'x',
        arguments: {},
        ...metaFor('2024-11-05'),
    });
    assert.deepEqual(fail2024.result, {
        content: [{ type: 'text', text: 'Tool execution failed.' }],
        isError: true,
    });

    const rpcErrorBackend = makeFakeBackend({
        callTool: async () => ({
            kind: 'rpc-error',
            error: { code: -32602, message: 'Tool is not available.', data: { code: 'TOOL_NOT_AVAILABLE' } },
        }),
    });
    const rpcErr = await rpc(makeHandler(rpcErrorBackend.backend), 4, 'tools/call', {
        name: 'create_customer',
        arguments: {},
        ...META_2026,
    });
    assert.deepEqual(rpcErr.error, {
        code: -32602,
        message: 'Tool is not available.',
        data: { code: 'TOOL_NOT_AVAILABLE' },
    });
});

test('tools/call params validation and rpc error table rows', async () => {
    const { backend } = makeFakeBackend();
    const handler = makeHandler(backend);

    for (const bad of ['x', [], null, 7]) {
        const response = await rpc(handler, 1, 'tools/call', bad);
        assert.deepEqual(response.error, {
            code: -32602,
            message: 'Invalid params.',
            data: { code: 'INVALID_PARAMS' },
        });
    }

    const malformedMeta = await rpc(handler, 2, 'tools/call', {
        name: 'x',
        arguments: {},
        _meta: 'nope',
    });
    assert.deepEqual(malformedMeta.error, {
        code: -32602,
        message: 'Invalid params.',
        data: { code: 'INVALID_PARAMS' },
    });

    const errorRows = [
        {
            raw: '{bad',
            expected: { code: -32700, message: 'Parse error.', data: { code: 'PARSE_ERROR' } },
            id: null,
        },
        {
            raw: '[]',
            expected: { code: -32600, message: 'Invalid Request.', data: { code: 'BATCH_NOT_SUPPORTED' } },
            id: null,
        },
        {
            raw: '42',
            expected: { code: -32600, message: 'Invalid Request.', data: { code: 'INVALID_REQUEST' } },
            id: null,
        },
        {
            raw: '{"jsonrpc":"2.0","id":4,"method":"unknown/method"}',
            expected: { code: -32601, message: 'Method not found.', data: { code: 'METHOD_NOT_FOUND' } },
            id: 4,
        },
        {
            raw: '{"jsonrpc":"2.0","id":4,"method":"ping","params":"str"}',
            expected: { code: -32602, message: 'Invalid params.', data: { code: 'INVALID_PARAMS' } },
            id: 4,
        },
        {
            raw: '{"jsonrpc":"2.0","id":4,"method":"tools/list","params":{}}',
            expected: {
                code: -32602,
                message: 'Protocol version metadata is required.',
                data: { code: 'MISSING_PROTOCOL_VERSION', supportedVersions: [...SUPPORTED_VERSIONS] },
            },
            id: 4,
        },
        {
            raw: '{"jsonrpc":"2.0","id":4,"method":"tools/list","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"bad"}}}',
            expected: {
                code: -32602,
                message: 'Unsupported protocol version.',
                data: { code: 'UNSUPPORTED_PROTOCOL_VERSION', supportedVersions: [...SUPPORTED_VERSIONS] },
            },
            id: 4,
        },
    ];
    for (const row of errorRows) {
        const raw = await handler.handleLine(row.raw);
        const response = JSON.parse(raw as string);
        assert.equal(response.jsonrpc, '2.0');
        assert.equal(response.id, row.id);
        assert.deepEqual(response.error, row.expected);
        assert.ok(!('result' in response));
        assert.ok(!(raw as string).includes('"stack"'));
    }
});

test('backend.listTools throw/reject maps to INTERNAL_ERROR and server stays alive', async () => {
    const throwing = makeFakeBackend({
        listTools: () => {
            throw new Error('boom at secret.ts:12');
        },
    });
    const h1 = makeHandler(throwing.backend);
    const r1 = await rpc(h1, 1, 'tools/list', META_2026);
    assert.deepEqual(r1.error, { code: -32603, message: 'Internal error.', data: { code: 'INTERNAL_ERROR' } });
    assert.ok(!JSON.stringify(r1).includes('secret.ts'));
    assert.deepEqual((await rpc(h1, 2, 'ping')).result, {});

    const rejecting = makeFakeBackend({
        listTools: () => Promise.reject(new Error('nope')),
    });
    const h2 = makeHandler(rejecting.backend);
    const r2 = await rpc(h2, 3, 'tools/list', META_2026);
    assert.deepEqual(r2.error, { code: -32603, message: 'Internal error.', data: { code: 'INTERNAL_ERROR' } });
    assert.deepEqual((await rpc(h2, 4, 'ping')).result, {});
});

test('backend.callTool rejection maps to isError Tool execution failed.', async () => {
    const rejecting = makeFakeBackend({
        callTool: async () => {
            throw new Error('backend exploded at C:/secret/path.ts:9');
        },
    });
    const handler = makeHandler(rejecting.backend);
    const response = await rpc(handler, 1, 'tools/call', {
        name: 'get_store_overview',
        arguments: {},
        ...META_2026,
    });
    assert.deepEqual(response.result, {
        content: [{ type: 'text', text: 'Tool execution failed.' }],
        isError: true,
        resultType: 'complete',
    });
    assert.deepEqual((await rpc(handler, 2, 'ping')).result, {});
});

test('timeout: hanging call times out, ping stays responsive, late rejection is swallowed', async () => {
    const { backend } = makeFakeBackend({
        callTool: () => new Promise(() => {}),
    });
    const handler = makeHandler(backend, 60);
    const response = await rpc(handler, 1, 'tools/call', {
        name: 'get_store_overview',
        arguments: {},
        ...META_2026,
    });
    assert.deepEqual(response.result, {
        content: [{ type: 'text', text: 'Tool execution timed out.' }],
        isError: true,
        resultType: 'complete',
    });
    assert.deepEqual((await rpc(handler, 2, 'ping')).result, {});

    const lateReject = makeFakeBackend({
        callTool: () => new Promise((_, reject) => setTimeout(() => reject(new Error('late')), 120)),
    });
    const h2 = makeHandler(lateReject.backend, 40);
    const timedOut = await rpc(h2, 3, 'tools/call', {
        name: 'x',
        arguments: {},
        ...metaFor('2025-11-25'),
    });
    assert.deepEqual(timedOut.result, {
        content: [{ type: 'text', text: 'Tool execution timed out.' }],
        isError: true,
    });
    await new Promise((resolve) => setTimeout(resolve, 180));
    assert.deepEqual((await rpc(h2, 4, 'ping')).result, {});
});

test('interleaved requests may complete out of order', async () => {
    const { backend } = makeFakeBackend({
        callTool: async (name) => {
            const delay = name === 'slow' ? 80 : 1;
            await new Promise((resolve) => setTimeout(resolve, delay));
            return {
                kind: 'result',
                text: `done:${String(name)}`,
                structured: { summary: `done:${String(name)}`, data: { name } },
                isError: false,
            };
        },
    });
    const handler = makeHandler(backend, 2000);
    const first = handler.handleLine(
        requestLine(101, 'tools/call', { name: 'slow', arguments: {}, ...META_2026 })
    );
    const second = handler.handleLine(
        requestLine(102, 'tools/call', { name: 'fast', arguments: {}, ...META_2026 })
    );
    const secondResponse = JSON.parse((await second) as string);
    assert.equal(secondResponse.id, 102);
    assert.equal((secondResponse.result as { content: Array<{ text: string }> }).content[0].text, 'done:fast');
    const firstResponse = JSON.parse((await first) as string);
    assert.equal(firstResponse.id, 101);
    assert.equal((firstResponse.result as { content: Array<{ text: string }> }).content[0].text, 'done:slow');
});

// ---------------------------------------------------------------------------
// Catalog, schemas, validation, read dispatch (A-s2)
// ---------------------------------------------------------------------------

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

type CollectionHandler = (method: string, payload: Record<string, unknown>) => unknown | Promise<unknown>;

function makeFakeTenantClient(
    handlers: Record<string, CollectionHandler> = {},
    isValid = true
): {
    client: {
        authStore: { isValid: boolean };
        collection: (...args: unknown[]) => unknown;
    };
    calls: Array<{ collection: string; method: string; payload: Record<string, unknown> }>;
} {
    const calls: Array<{ collection: string; method: string; payload: Record<string, unknown> }> = [];
    const client = {
        authStore: { isValid },
        collection: (collectionName: string) => ({
            getList: async (page: unknown, limit: unknown, options: Record<string, unknown> = {}) => {
                const payload = { ...options, page, limit };
                calls.push({ collection: collectionName, method: 'getList', payload });
                const handler = handlers[collectionName];
                if (!handler) return { items: [] };
                return handler('getList', payload);
            },
            getFirstListItem: async (filter: string, options: Record<string, unknown> = {}) => {
                const payload = { ...options, filter };
                calls.push({ collection: collectionName, method: 'getFirstListItem', payload });
                const handler = handlers[collectionName];
                if (!handler) {
                    const error = new Error('not found') as Error & { status?: number };
                    error.status = 404;
                    throw error;
                }
                return handler('getFirstListItem', payload);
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
            getOne: async (id: string, options: Record<string, unknown> = {}) => {
                const payload = { ...options, id };
                calls.push({ collection: collectionName, method: 'getOne', payload });
                const handler = handlers[collectionName];
                if (!handler) throw new Error(`no getOne handler for ${collectionName}`);
                return handler('getOne', payload);
            },
        }),
    };
    return { client, calls };
}

function expectToolError(
    result: ReturnType<typeof validateToolCall>,
    code: string,
    message: string,
    extra: Record<string, unknown> = {}
): void {
    assert.equal(result.ok, false, `expected rejection ${code}`);
    if (result.ok) return;
    assert.deepEqual(result.error, { code: -32602, message, data: { code, ...extra } });
}

test('catalog: four visibility states preserve registry order', () => {
    const expectedRead = toolsForProfile(getHarnessProfile('operator'))
        .filter((tool) => tool.kind === 'read')
        .map((tool) => tool.name);
    assert.deepEqual(expectedRead, [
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
    ]);

    for (const [profile, writesEnabled, expectedCount] of [
        ['analyst', false, 10],
        ['analyst', true, 10],
        ['operator', false, 10],
        ['operator', true, 12],
    ] as Array<['analyst' | 'operator', boolean, number]>) {
        const visible = selectVisibleTools(profile, writesEnabled).map((tool) => tool.name);
        const descriptors = listToolDescriptors(profile, writesEnabled).map((tool) => tool.name);
        assert.equal(visible.length, expectedCount);
        assert.deepEqual(descriptors, visible);
        if (expectedCount === 10) {
            assert.deepEqual(visible, expectedRead);
            assert.ok(!visible.includes('create_customer'));
            assert.ok(!visible.includes('add_order_note'));
        } else {
            assert.deepEqual(visible, [...expectedRead, 'create_customer', 'add_order_note']);
        }
    }
});

test('catalog descriptors: JSON Schema 2020-12, confirm injection, annotations, no mutation', () => {
    const createCustomer = findTool('create_customer');
    assert.ok(createCustomer);
    const before = JSON.stringify(z.toJSONSchema(createCustomer!.input));
    const descriptors = listToolDescriptors('operator', true);
    assert.equal(descriptors.length, 12);

    for (const descriptor of descriptors) {
        const tool = findTool(descriptor.name);
        assert.ok(tool, `registry tool ${descriptor.name}`);
        const schema = descriptor.inputSchema as {
            $schema?: string;
            type?: string;
            additionalProperties?: boolean;
            properties?: Record<string, unknown>;
            required?: unknown[];
        };
        assert.equal(schema.$schema, 'https://json-schema.org/draft/2020-12/schema');
        assert.equal(schema.type, 'object');
        assert.equal(schema.additionalProperties, false);
        const schemaText = JSON.stringify(schema);
        assert.ok(schemaText.length < 20000, `${descriptor.name} schema too large`);
        assert.ok(!schemaText.includes('http://'), `${descriptor.name} has http $ref`);
        const base = z.toJSONSchema(tool!.input) as { required?: string[] };
        const required = Array.isArray(schema.required) ? (schema.required as string[]) : [];
        const baseRequired = Array.isArray(base.required) ? base.required : [];
        const confirmProperty = schema.properties?.confirm;
        if (tool!.kind === 'write') {
            assert.deepEqual(confirmProperty, {
                type: 'boolean',
                const: true,
                description: 'Must be true to confirm this write.',
            });
            assert.ok(required.includes('confirm'));
            assert.deepEqual(
                required.filter((key) => key !== 'confirm'),
                baseRequired
            );
        } else {
            assert.equal(confirmProperty, undefined);
            assert.deepEqual(required, baseRequired);
        }
        assert.deepEqual(descriptor.annotations, {
            title: tool!.title,
            readOnlyHint: tool!.kind === 'read',
            destructiveHint: false,
            idempotentHint: tool!.kind === 'read' ? true : tool!.name === 'create_customer',
            openWorldHint: false,
        });
    }

    assert.equal(JSON.stringify(z.toJSONSchema(createCustomer!.input)), before);
    assert.equal(createCustomer!.input.safeParse({ name: 'Ann', phone: '+919999900002' }).success, true);

    const first = listToolDescriptors('operator', true).find((d) => d.name === 'create_customer');
    const second = listToolDescriptors('operator', true).find((d) => d.name === 'create_customer');
    assert.notEqual(first?.inputSchema, second?.inputSchema);
    (first!.inputSchema.properties as Record<string, unknown>).confirm = 'mutated';
    const third = listToolDescriptors('operator', true).find((d) => d.name === 'create_customer');
    assert.deepEqual((third!.inputSchema.properties as Record<string, unknown>).confirm, {
        type: 'boolean',
        const: true,
        description: 'Must be true to confirm this write.',
    });
});

test('catalog projection through handler: 2026 full + resultType, 2024 minimal', async () => {
    const descriptors = listToolDescriptors('operator', true);
    const backend: McpBackend = {
        listTools: () => descriptors,
        callTool: async () => ({ kind: 'result', text: 'ok', isError: false }),
    };
    const h2024 = makeHandler(backend);
    const r2024 = await rpc(h2024, 1, 'tools/list', metaFor('2024-11-05'));
    const result2024 = r2024.result as { tools: Array<Record<string, unknown>>; resultType?: string };
    assert.equal(result2024.tools.length, 12);
    for (const tool of result2024.tools) {
        assert.deepEqual(Object.keys(tool), ['name', 'description', 'inputSchema']);
    }
    assert.ok(!('resultType' in result2024));

    const h2026 = makeHandler(backend);
    const r2026 = await rpc(h2026, 2, 'tools/list', META_2026);
    const result2026 = r2026.result as { tools: Array<Record<string, unknown>>; resultType?: string };
    assert.equal(result2026.resultType, 'complete');
    for (const tool of result2026.tools) {
        assert.deepEqual(Object.keys(tool), ['name', 'title', 'description', 'inputSchema', 'annotations']);
    }
    const createCustomer = result2026.tools.find((tool) => tool.name === 'create_customer');
    assert.ok(createCustomer);
    const schema = createCustomer!.inputSchema as { required?: string[] };
    assert.ok((schema.required ?? []).includes('confirm'));
});

test('validateToolCall: name, visibility, args object and unknown fields', () => {
    const analyst = makeConfig();
    const analystWrites = makeConfig({ profile: 'analyst', writesEnabled: true });
    const operatorWritesOff = makeConfig({ profile: 'operator', writesEnabled: false });
    const operatorWritesOn = makeConfig({ profile: 'operator', writesEnabled: true });

    for (const badName of [undefined, null, '', 123, {}, []]) {
        expectToolError(validateToolCall(badName, {}, analyst), 'INVALID_TOOL_NAME', 'Invalid params.');
    }
    expectToolError(validateToolCall('not_a_tool', {}, analyst), 'TOOL_NOT_AVAILABLE', 'Tool is not available.');
    for (const config of [analystWrites, operatorWritesOff]) {
        expectToolError(
            validateToolCall('create_customer', { name: 'Ann', phone: '+919999900002', confirm: true }, config),
            'TOOL_NOT_AVAILABLE',
            'Tool is not available.'
        );
    }
    for (const badArgs of [null, [], 'x', 5, true]) {
        expectToolError(validateToolCall('get_store_overview', badArgs, analyst), 'INVALID_PARAMS', 'Invalid params.');
    }
    expectToolError(
        validateToolCall('get_store_overview', { days: 7, foo: 1 }, analyst),
        'UNKNOWN_ARGUMENT',
        'Invalid arguments.',
        { field: 'foo' }
    );
    expectToolError(
        validateToolCall('get_store_overview', { days: 7, confirm: true }, analyst),
        'UNKNOWN_ARGUMENT',
        'Invalid arguments.',
        { field: 'confirm' }
    );
    expectToolError(
        validateToolCall(
            'create_customer',
            { name: 'Ann', phone: '+919999900002', extra: 1, confirm: true },
            operatorWritesOn
        ),
        'UNKNOWN_ARGUMENT',
        'Invalid arguments.',
        { field: 'extra' }
    );

    const defaultArgs = validateToolCall('get_store_overview', undefined, analyst);
    assert.equal(defaultArgs.ok, true);
    if (defaultArgs.ok) assert.deepEqual(defaultArgs.cleanArgs, {});
    const readOk = validateToolCall('get_store_overview', { days: 7 }, analyst);
    assert.equal(readOk.ok, true);
    if (readOk.ok) {
        assert.equal(readOk.toolName, 'get_store_overview');
        assert.deepEqual(readOk.cleanArgs, { days: 7 });
    }
});

test('validateToolCall: write confirm gate, stripping, size cap and zod issues', () => {
    const analyst = makeConfig();
    const operatorWritesOn = makeConfig({ profile: 'operator', writesEnabled: true });
    const baseWrite = { name: 'Ann', phone: '+919999900002' };

    // Unknown field is reported before the confirm gate.
    expectToolError(
        validateToolCall('create_customer', { ...baseWrite, extra: 1 }, operatorWritesOn),
        'UNKNOWN_ARGUMENT',
        'Invalid arguments.',
        { field: 'extra' }
    );
    // Missing/false/non-boolean-true confirm -> CONFIRM_REQUIRED.
    for (const [label, args] of [
        ['missing', baseWrite],
        ['false', { ...baseWrite, confirm: false }],
        ['string', { ...baseWrite, confirm: 'true' }],
        ['number', { ...baseWrite, confirm: 1 }],
        ['null', { ...baseWrite, confirm: null }],
    ] as Array<[string, Record<string, unknown>]>) {
        void label;
        expectToolError(
            validateToolCall('create_customer', args, operatorWritesOn),
            'CONFIRM_REQUIRED',
            'Write tools require confirm: true.'
        );
    }
    const valid = validateToolCall('create_customer', { ...baseWrite, confirm: true }, operatorWritesOn);
    assert.equal(valid.ok, true);
    if (valid.ok) {
        assert.equal(valid.toolName, 'create_customer');
        assert.deepEqual(valid.cleanArgs, baseWrite);
        assert.ok(!('confirm' in valid.cleanArgs));
    }
    const noteValid = validateToolCall(
        'add_order_note',
        { orderNumber: 'SO-1', note: 'note', confirm: true },
        operatorWritesOn
    );
    assert.equal(noteValid.ok, true);
    if (noteValid.ok) assert.deepEqual(noteValid.cleanArgs, { orderNumber: 'SO-1', note: 'note' });

    // Size cap applies to cleaned args (confirm stripped first).
    const oversized = validateToolCall('search_products', { query: 'x'.repeat(20050) }, analyst);
    expectToolError(oversized, 'ARGUMENTS_TOO_LARGE', 'Tool arguments are too large.', { maxChars: 20000 });

    const skeletonLength = JSON.stringify({ name: '', phone: '+919999900002' }).length;
    const pad = 19990 - skeletonLength;
    const longName = 'a'.repeat(pad);
    const cleanLength = JSON.stringify({ name: longName, phone: '+919999900002' }).length;
    const withConfirmLength = JSON.stringify({ name: longName, phone: '+919999900002', confirm: true }).length;
    assert.ok(cleanLength <= 20000);
    assert.ok(withConfirmLength > 20000);
    const confirmStripped = validateToolCall(
        'create_customer',
        { name: longName, phone: '+919999900002', confirm: true },
        operatorWritesOn
    );
    assert.equal(confirmStripped.ok, false);
    if (!confirmStripped.ok) assert.equal(confirmStripped.error.data.code, 'INVALID_ARGUMENTS');

    // Zod validation failure: <= 5 issues, path + message, no raw values.
    const invalid = validateToolCall('search_products', { query: { secret: 'CANARY-raw-value' } }, analyst);
    assert.equal(invalid.ok, false);
    if (!invalid.ok) {
        assert.equal(invalid.error.code, -32602);
        assert.equal(invalid.error.message, 'Invalid arguments.');
        assert.equal(invalid.error.data.code, 'INVALID_ARGUMENTS');
        const issues = invalid.error.data.issues as Array<{ path: string; message: string }>;
        assert.ok(Array.isArray(issues));
        assert.equal(issues.length, 1);
        assert.equal(issues[0].path, 'query');
        assert.ok(typeof issues[0].message === 'string' && issues[0].message.length > 0);
        assert.ok(!JSON.stringify(invalid.error).includes('CANARY-raw-value'));
    }
    const manyInvalid = validateToolCall(
        'create_customer',
        { name: 1, phone: 2, email: 3, city: 4, customerType: 'bad', confirm: true },
        operatorWritesOn
    );
    assert.equal(manyInvalid.ok, false);
    if (!manyInvalid.ok) {
        assert.equal(manyInvalid.error.code, -32602);
        assert.equal(manyInvalid.error.message, 'Invalid arguments.');
        assert.equal(manyInvalid.error.data.code, 'INVALID_ARGUMENTS');
        const issues = manyInvalid.error.data.issues as Array<{ path: string; message: string }>;
        assert.ok(issues.length >= 1 && issues.length <= 5);
        for (const issue of issues) {
            assert.equal(typeof issue.path, 'string');
            assert.equal(typeof issue.message, 'string');
        }
    }
});

test('validate rejection matrix never reaches client or tool executor', async () => {
    const { client, calls } = makeFakeTenantClient({});
    let createCalls = 0;
    const deps = {
        createClient: async () => {
            createCalls += 1;
            return client;
        },
        env: {},
    };
    const analystWrites = createLuminilaBackend(makeConfig({ profile: 'analyst', writesEnabled: true }), deps);
    const operatorWritesOff = createLuminilaBackend(makeConfig({ profile: 'operator', writesEnabled: false }), deps);
    const operatorWritesOn = createLuminilaBackend(makeConfig({ profile: 'operator', writesEnabled: true }), deps);

    const cases: Array<[McpBackend, unknown, unknown, string]> = [
        [analystWrites, 'create_customer', { name: 'Ann', phone: '+919999900002', confirm: true }, 'TOOL_NOT_AVAILABLE'],
        [operatorWritesOff, 'create_customer', { name: 'Ann', phone: '+919999900002', confirm: true }, 'TOOL_NOT_AVAILABLE'],
        [operatorWritesOn, 'create_customer', { name: 'Ann', phone: '+919999900002' }, 'CONFIRM_REQUIRED'],
        [operatorWritesOn, 'create_customer', { name: 'Ann', phone: '+919999900002', confirm: false }, 'CONFIRM_REQUIRED'],
        [operatorWritesOn, 'create_customer', { name: 'Ann', phone: '+919999900002', confirm: 'true' }, 'CONFIRM_REQUIRED'],
        [operatorWritesOn, 'create_customer', { name: 'Ann', phone: '+919999900002', confirm: 1 }, 'CONFIRM_REQUIRED'],
        [operatorWritesOn, 'create_customer', { name: 'Ann', phone: '+919999900002', confirm: true, extra: 1 }, 'UNKNOWN_ARGUMENT'],
        [operatorWritesOn, 'get_store_overview', { days: 7, confirm: true }, 'UNKNOWN_ARGUMENT'],
        [operatorWritesOn, 'search_products', { query: 'x'.repeat(20050) }, 'ARGUMENTS_TOO_LARGE'],
        [operatorWritesOn, 'search_products', { query: 42 }, 'INVALID_ARGUMENTS'],
        [operatorWritesOn, 'missing_tool', {}, 'TOOL_NOT_AVAILABLE'],
        [operatorWritesOn, undefined, {}, 'INVALID_TOOL_NAME'],
    ];

    for (const [backend, name, args, code] of cases) {
        const outcome = await backend.callTool(name, args);
        assert.equal(outcome.kind, 'rpc-error', `expected rpc-error ${code}`);
        if (outcome.kind === 'rpc-error') assert.equal(outcome.error.data.code, code);
    }
    assert.equal(createCalls, 0);
    assert.equal(calls.length, 0);
});

test('backend read dispatch: get_store_overview through createToolRuntime with tenant filters', async () => {
    const now = new Date();
    const stamp = now.toISOString();
    const { client, calls } = makeFakeTenantClient({
        sales: () => ({
            items: [{ id: 'sale1', total: 1000, channel: 'pos', created: stamp, status: 'completed' }],
        }),
        sales_orders: (_method, payload) => {
            const filter = String(payload.filter ?? '');
            if (filter.includes('capture_source')) return { items: [] };
            return { items: [{ id: 'order1', status: 'draft', total: 300 }] };
        },
        product_variants: () => ({ items: [{ id: 'v1', stock_level: 1, low_stock_threshold: 5 }] }),
        invoices: () => ({ items: [{ id: 'i1', grand_total: 200, paid_amount: 50, status: 'pending' }] }),
    });
    const createClientCalls: string[] = [];
    const backend = createLuminilaBackend(makeConfig(), {
        createClient: async (accountEmail) => {
            createClientCalls.push(accountEmail);
            return client;
        },
        env: {},
    });

    // listTools is pure and does not connect.
    assert.equal(backend.listTools().length, 10);
    assert.equal(createClientCalls.length, 0);

    const outcome = await backend.callTool('get_store_overview', { days: 7 });
    assert.equal(outcome.kind, 'result');
    if (outcome.kind !== 'result') return;
    assert.equal(outcome.isError, false);
    assert.deepEqual(outcome.structured?.data, {
        windowDays: 7,
        revenue: 1000,
        revenueToday: 1000,
        salesCount: 1,
        averageOrderValue: 1000,
        pendingSalesOrders: 1,
        lowStockVariantCount: 1,
        unpaidInvoiceCount: 1,
        outstandingReceivable: 150,
    });
    assert.ok(outcome.text.includes('revenue 1000'));
    assert.deepEqual(createClientCalls, ['fixture-admin@swarm.invalid']);
    assert.ok(calls.length >= 5);
    for (const call of calls) {
        const filter = String(call.payload.filter ?? '');
        assert.ok(
            filter.includes('account_email="fixture-admin@swarm.invalid"'),
            `${call.collection} filter missing tenant: ${filter}`
        );
    }

    // Fresh client per tools/call.
    await backend.callTool('get_store_overview', { days: 7 });
    assert.equal(createClientCalls.length, 2);
});

test('backend read dispatch: search_products returns product/variant stock data', async () => {
    const { client, calls } = makeFakeTenantClient({
        products: () => ({
            items: [
                { id: 'p1', name: 'Gold Ring', sku: 'SKU-1', category: 'rings', base_price: 100, is_active: true },
            ],
        }),
        product_variants: () => ({
            items: [
                {
                    id: 'v1',
                    product: 'p1',
                    variant_name: 'Size 6',
                    size: '6',
                    color: 'gold',
                    stock_level: 2,
                    price_adjustment: 0,
                },
            ],
        }),
    });
    const backend = createLuminilaBackend(makeConfig(), {
        createClient: async () => client,
        env: {},
    });
    const outcome = await backend.callTool('search_products', { query: 'Gold', limit: 5 });
    assert.equal(outcome.kind, 'result');
    if (outcome.kind !== 'result') return;
    assert.equal(outcome.isError, false);
    const data = outcome.structured?.data as {
        count: number;
        products: Array<{ id: string; sku: string; totalStock: number; variants: Array<{ name: string }> }>;
    };
    assert.equal(data.count, 1);
    assert.equal(data.products[0].id, 'p1');
    assert.equal(data.products[0].sku, 'SKU-1');
    assert.equal(data.products[0].totalStock, 2);
    assert.equal(data.products[0].variants[0].name, 'Size 6');
    assert.ok(calls[0].collection === 'products');
    assert.ok(String(calls[0].payload.filter).includes('account_email="fixture-admin@swarm.invalid"'));
    assert.ok(String(calls[0].payload.filter).includes('is_active = true'));
    assert.ok(calls.some((call) => call.collection === 'product_variants'));
});

test('backend: invalid authStore and client creation failure map to BACKEND_UNAVAILABLE', async () => {
    const invalidClient = {
        authStore: { isValid: false },
        collection: () => {
            throw new Error('must not query');
        },
    };
    const invalidBackend = createLuminilaBackend(makeConfig(), {
        createClient: async () => invalidClient,
        env: {},
    });
    const outcome = await invalidBackend.callTool('get_store_overview', { days: 7 });
    assert.deepEqual(outcome, { kind: 'result', text: BACKEND_UNAVAILABLE_TEXT, isError: true });
    assert.equal(
        BACKEND_UNAVAILABLE_TEXT,
        'The data store is unavailable. Check the MCP server configuration and try again.'
    );

    const throwingBackend = createLuminilaBackend(makeConfig(), {
        createClient: async () => {
            throw new Error('connection refused to secret-host');
        },
        env: {},
    });
    const outcome2 = await throwingBackend.callTool('get_store_overview', { days: 7 });
    assert.deepEqual(outcome2, { kind: 'result', text: BACKEND_UNAVAILABLE_TEXT, isError: true });
    assert.ok(!JSON.stringify(outcome2).includes('secret-host'));
});

// ---------------------------------------------------------------------------
// Write gate, context binding, sanitization, redaction (A-s3)
// ---------------------------------------------------------------------------

function makeWriteHandlers(auditFails = false) {
    const customers: Array<Record<string, unknown>> = [];
    const orders: Array<{ id: string; order_number: string; internal_notes: string }> = [
        { id: 'order1', order_number: 'SO-240001', internal_notes: '' },
    ];
    const logs: Array<Record<string, unknown>> = [];
    const handlers: Record<string, CollectionHandler> = {
        customers: (method, payload) => {
            if (method === 'getList') return { items: customers.map((row) => ({ ...row })) };
            if (method === 'create') {
                const body = payload.body as Record<string, unknown>;
                const record = { id: `cust${customers.length + 1}`, ...body };
                customers.push(record);
                return record;
            }
            throw new Error(`unexpected customers method ${method}`);
        },
        activity_logs: (method, payload) => {
            if (method === 'create') {
                if (auditFails) throw new Error('audit write failed CANARY-audit-secret');
                logs.push(payload.body as Record<string, unknown>);
                return { id: `log${logs.length + 1}` };
            }
            throw new Error(`unexpected activity_logs method ${method}`);
        },
        sales_orders: (method, payload) => {
            if (method === 'getFirstListItem') {
                const filter = String(payload.filter ?? '');
                const match = orders.find((order) => filter.includes(order.order_number));
                if (!match) {
                    const error = new Error('not found') as Error & { status?: number };
                    error.status = 404;
                    throw error;
                }
                return { ...match };
            }
            if (method === 'update') {
                const id = String(payload.id);
                const target = orders.find((order) => order.id === id);
                if (!target) throw new Error('missing order');
                Object.assign(target, payload.body as Record<string, unknown>);
                return { ...target };
            }
            if (method === 'getOne') {
                const target = orders.find((order) => order.id === String(payload.id));
                if (!target) throw new Error('missing order');
                return { ...target };
            }
            throw new Error(`unexpected sales_orders method ${method}`);
        },
    };
    return { handlers, customers, orders, logs };
}

test('write execution: create_customer runs once with bound context, dedupe and audit actor', async () => {
    const { handlers, customers, logs } = makeWriteHandlers();
    const { client, calls } = makeFakeTenantClient(handlers);
    const backend = createLuminilaBackend(
        makeConfig({ profile: 'operator', writesEnabled: true, actor: 'mcp-verifier', secretValues: ['CANARY-secret'] }),
        { createClient: async () => client, env: {} }
    );

    const outcome = await backend.callTool('create_customer', {
        name: 'SWARM-MCP-Write',
        phone: '+919999900002',
        confirm: true,
    });
    assert.equal(outcome.kind, 'result');
    if (outcome.kind !== 'result') return;
    assert.equal(outcome.isError, false);
    const data = outcome.structured?.data as Record<string, unknown>;
    assert.equal(data.created, true);
    assert.equal(data.auditLogged, true);
    assert.ok(!('auditError' in data));
    assert.equal(customers.length, 1);
    assert.equal(customers[0].name, 'SWARM-MCP-Write');
    assert.equal(customers[0].phone, '+919999900002');
    assert.equal(customers[0].account_email, 'fixture-admin@swarm.invalid');
    assert.equal(customers[0].source, 'ai_assistant');
    assert.equal(logs.length, 1);
    assert.equal(logs[0].action, 'create');
    assert.equal(logs[0].entity_type, 'customer');
    assert.equal(logs[0].account_email, 'fixture-admin@swarm.invalid');
    assert.equal(logs[0].user_name, 'mcp-verifier');
    assert.equal(logs[0].user_id, '');
    assert.ok(String(logs[0].description).includes('SWARM-MCP-Write'));
    assert.ok((logs[0].metadata as Record<string, unknown>).new_values);
    const customerLookups = calls.filter((call) => call.collection === 'customers' && call.method === 'getList');
    assert.ok(customerLookups.length >= 2);
    for (const call of customerLookups) {
        assert.ok(String(call.payload.filter).includes('account_email="fixture-admin@swarm.invalid"'));
    }

    // Repeat same phone: dedupe returns existing row without a second write.
    const second = await backend.callTool('create_customer', {
        name: 'SWARM-MCP-Write',
        phone: '+919999900002',
        confirm: true,
    });
    assert.equal(second.kind, 'result');
    if (second.kind === 'result') {
        const dedupe = second.structured?.data as Record<string, unknown>;
        assert.equal(dedupe.created, false);
        assert.equal(customers.length, 1);
    }
    assert.equal(logs.length, 1);
});

test('write execution: add_order_note stamps sessionEmail actor and userId empty; no-confirm is rejected', async () => {
    const { handlers, orders, logs } = makeWriteHandlers();
    const { client } = makeFakeTenantClient(handlers);
    const backend = createLuminilaBackend(
        makeConfig({ profile: 'operator', writesEnabled: true, actor: 'mcp-verifier' }),
        { createClient: async () => client, env: {} }
    );

    const rejected = await backend.callTool('add_order_note', { orderNumber: 'SO-240001', note: 'blocked' });
    assert.equal(rejected.kind, 'rpc-error');
    if (rejected.kind === 'rpc-error') assert.equal(rejected.error.data.code, 'CONFIRM_REQUIRED');
    assert.equal(orders[0].internal_notes, '');
    assert.equal(logs.length, 0);

    const outcome = await backend.callTool('add_order_note', {
        orderNumber: 'SO-240001',
        note: 'SWARM-MCP note',
        confirm: true,
    });
    assert.equal(outcome.kind, 'result');
    if (outcome.kind !== 'result') return;
    assert.equal(outcome.isError, false);
    const data = outcome.structured?.data as Record<string, unknown>;
    assert.equal(data.updated, true);
    assert.equal(data.orderId, 'order1');
    assert.ok(orders[0].internal_notes.includes('mcp-verifier via AI assistant'));
    assert.ok(orders[0].internal_notes.includes('SWARM-MCP note'));
    assert.equal(logs.length, 1);
    assert.equal(logs[0].action, 'update');
    assert.equal(logs[0].entity_type, 'order');
    assert.equal(logs[0].user_id, '');
    assert.equal(logs[0].user_name, 'mcp-verifier');
    assert.equal(logs[0].account_email, 'fixture-admin@swarm.invalid');
    assert.ok(String(logs[0].description).includes('SO-240001'));
});

test('audit failure: auditError is dropped, auditLogged false kept, secret canary redacted', async () => {
    const { handlers, customers } = makeWriteHandlers(true);
    const { client } = makeFakeTenantClient(handlers);
    const backend = createLuminilaBackend(
        makeConfig({
            profile: 'operator',
            writesEnabled: true,
            actor: 'mcp-verifier',
            secretValues: ['CANARY-audit-secret'],
        }),
        { createClient: async () => client, env: {} }
    );
    const originalWarn = console.warn;
    console.warn = () => {};
    let outcome: ToolCallOutcome;
    try {
        outcome = await backend.callTool('create_customer', {
            name: 'SWARM-MCP-Audit',
            phone: '+919999900003',
            confirm: true,
        });
    } finally {
        console.warn = originalWarn;
    }
    assert.equal(outcome.kind, 'result');
    if (outcome.kind !== 'result') return;
    assert.equal(outcome.isError, false);
    const data = outcome.structured?.data as Record<string, unknown>;
    assert.equal(data.created, true);
    assert.equal(data.auditLogged, false);
    assert.ok(!('auditError' in data));
    assert.ok(customers.length === 1);
    assert.ok(outcome.text.includes('WARNING'));
    const serialized = JSON.stringify(outcome);
    assert.ok(!serialized.includes('CANARY-audit-secret'));
    assert.ok(!serialized.includes('auditError'));
});

test('sanitizeExecutionResult: redaction, auditError drop, non-finite/undefined/BigInt handling', () => {
    const result = sanitizeExecutionResult(
        {
            summary: 'hello CANARY-secret',
            data: {
                auditLogged: false,
                auditError: 'boom CANARY-secret',
                nested: { token: 'CANARY-secret', list: ['ok CANARY-secret', 42] },
                inf: Infinity,
                nan: NaN,
                negInf: -Infinity,
                missing: undefined,
                big: 10n,
                fn: () => {},
                sym: Symbol('x'),
                arr: [Infinity, undefined, 5n, 'CANARY-secret'],
            },
        },
        ['CANARY-secret']
    );
    assert.equal(result.isError, false);
    assert.equal(result.text, 'hello [redacted]');
    assert.equal(result.structured?.summary, 'hello [redacted]');
    assert.deepEqual(result.structured?.data, {
        auditLogged: false,
        nested: { token: '[redacted]', list: ['ok [redacted]', 42] },
        inf: null,
        nan: null,
        negInf: null,
        arr: [null, null, null, '[redacted]'],
    });
    assert.ok(!JSON.stringify(result).includes('CANARY-secret'));
    assert.ok(!JSON.stringify(result).includes('auditError'));

    const noData = sanitizeExecutionResult({ summary: 'only summary' }, []);
    assert.deepEqual(noData, { text: 'only summary', isError: false });
    assert.ok(!('structured' in noData));
});

test('sanitizeExecutionResult: summary cap, 60k structured cap, circular failure', () => {
    const longSummary = sanitizeExecutionResult({ summary: 's'.repeat(13000), data: { ok: true } }, []);
    assert.ok(longSummary.text.length <= 12000);
    assert.ok((longSummary.structured?.summary ?? '').length <= 12000);
    assert.equal(longSummary.isError, false);

    const under = sanitizeExecutionResult({ summary: 'fits', data: { blob: 'x'.repeat(50000) } }, []);
    assert.ok(under.structured);
    assert.equal(under.isError, false);
    assert.ok(JSON.stringify(under.structured).length <= MAX_STRUCTURED_CONTENT_CHARS);

    const over = sanitizeExecutionResult({ summary: 'huge', data: { blob: 'x'.repeat(70000) } }, []);
    assert.equal(over.isError, false);
    assert.equal(over.structured, undefined);
    assert.equal(over.text, 'huge [structured data omitted: too large]');
    assert.ok(over.text.length <= 12000);

    const circular: Record<string, unknown> = { a: 1 };
    circular.self = circular;
    const failed = sanitizeExecutionResult({ summary: 'circular', data: circular }, []);
    assert.deepEqual(failed, { text: TOOL_FAILED_TEXT, isError: true });
    assert.equal(TOOL_FAILED_TEXT, 'Tool execution failed.');
});

test('backend handler failure maps to Tool execution failed and server stays alive', async () => {
    const { client } = makeFakeTenantClient({
        sales: () => {
            throw new Error('db down at secret-host account_email="x"');
        },
    });
    const backend = createLuminilaBackend(makeConfig({ secretValues: ['CANARY-secret'] }), {
        createClient: async () => client,
        env: {},
    });
    const outcome = await backend.callTool('get_store_overview', { days: 7 });
    assert.deepEqual(outcome, { kind: 'result', text: TOOL_FAILED_TEXT, isError: true });

    const handler = makeHandler(backend);
    const rpcOutcome = await rpc(handler, 1, 'tools/call', {
        name: 'get_store_overview',
        arguments: { days: 7 },
        ...META_2026,
    });
    assert.deepEqual(rpcOutcome.result, {
        content: [{ type: 'text', text: 'Tool execution failed.' }],
        isError: true,
        resultType: 'complete',
    });
    assert.ok(!JSON.stringify(rpcOutcome).includes('secret-host'));
    assert.deepEqual((await rpc(handler, 2, 'ping')).result, {});
});

test('write execution through handler projects 2026 result shape with confirm', async () => {
    const { handlers } = makeWriteHandlers();
    const { client } = makeFakeTenantClient(handlers);
    const backend = createLuminilaBackend(
        makeConfig({ profile: 'operator', writesEnabled: true, actor: 'mcp-verifier' }),
        { createClient: async () => client, env: {} }
    );
    const handler = makeHandler(backend);
    const response = await rpc(handler, 7, 'tools/call', {
        name: 'create_customer',
        arguments: { name: 'SWARM-MCP-Handler', phone: '+919999900004', confirm: true },
        ...META_2026,
    });
    const result = response.result as Record<string, unknown>;
    assert.equal(result.isError, false);
    assert.equal(result.resultType, 'complete');
    assert.equal((result.structuredContent as { data: Record<string, unknown> }).data.created, true);
    const missingConfirm = await rpc(handler, 8, 'tools/call', {
        name: 'create_customer',
        arguments: { name: 'SWARM-MCP-Handler', phone: '+919999900005' },
        ...META_2026,
    });
    assert.deepEqual(missingConfirm.error, {
        code: -32602,
        message: 'Write tools require confirm: true.',
        data: { code: 'CONFIRM_REQUIRED' },
    });
});

// ---------------------------------------------------------------------------
// Env template (A-s4)
// ---------------------------------------------------------------------------

test('env.example.txt: MCP section has 11 commented keys, placeholders only, base content unchanged', () => {
    const raw = readFileSync(path.join(REPO_ROOT, 'env.example.txt'), 'utf8');
    const text = raw.replace(/\r\n/g, '\n');
    const marker = '# ===========================================\n# MCP SERVER (Optional - Gemini CLI / Antigravity / Task-mode bridge)';
    const index = text.indexOf(marker);
    assert.ok(index > 0, 'MCP section marker present');
    const prefix = text.slice(0, index).replace(/\n+$/, '\n');
    const prefixHash = createHash('sha256').update(prefix).digest('hex');
    assert.equal(prefixHash, '8b39a992ab22c77788943d2c3763dd15045b0424ca6857c3b6ce8c088a6115f3');

    const section = text.slice(index);
    const keys = [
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
    for (const key of keys) {
        assert.ok(new RegExp(`^# ${key}=`, 'm').test(section), `missing commented ${key}`);
        assert.ok(!new RegExp(`^${key}=`, 'm').test(section), `${key} must remain commented`);
    }
    assert.ok(!/^POCKETBASE_SUPERUSER_PASSWORD=/m.test(section));
    assert.ok(!/^PB_ADMIN_PASSWORD=/m.test(section));
    assert.ok(!/shpat_|sk-[A-Za-z0-9]{20,}|-----BEGIN/.test(section), 'secret-looking value in MCP section');
});

test('server console scrub: stderr prefix, 500-char cap, secret redaction and audit special line', async () => {
    const { setupConsoleScrub } = await import('../../mcp/server');
    const secret = 'CANARY-scrub-secret-value';
    const config = makeConfig({ secretValues: [secret] });
    const originalConsole = {
        log: console.log,
        info: console.info,
        warn: console.warn,
        error: console.error,
        debug: console.debug,
    };
    const originalStderrWrite = process.stderr.write;
    let captured = '';
    (process.stderr as unknown as { write: (chunk: unknown) => boolean }).write = (chunk: unknown) => {
        captured += typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString('utf8');
        return true;
    };
    try {
        setupConsoleScrub(config);
        console.log('log message', secret);
        console.info('info message', secret);
        console.warn(`warn message ${secret} ${'y'.repeat(700)}`);
        console.error('error message', secret);
        console.debug('debug message', secret);
        console.warn('AI activity log could not be written:', new Error(`boom ${secret}`));
    } finally {
        Object.assign(console, originalConsole);
        (process.stderr as unknown as { write: typeof originalStderrWrite }).write = originalStderrWrite;
    }
    assert.ok(!captured.includes(secret), 'raw secret leaked to stderr');
    assert.ok(!captured.includes('Error:'), 'audit special case leaked error detail');
    const entries = captured.split(/(?=\[luminila-mcp\] )/).filter((entry) => entry.length > 0);
    assert.equal(entries.length, 6, `entries=${JSON.stringify(entries)}`);
    assert.equal(entries[0], '[luminila-mcp] log: log message [redacted]\n');
    assert.equal(entries[1], '[luminila-mcp] info: info message [redacted]\n');
    assert.ok(entries[2].startsWith('[luminila-mcp] warn: '));
    const warnEntry = entries[2].slice(0, -1);
    const warnBody = warnEntry.slice('[luminila-mcp] warn: '.length);
    assert.ok(warnBody.length <= 500, `warn body length ${warnBody.length}`);
    assert.ok(warnBody.includes('[redacted]'));
    assert.ok(warnBody.includes('[truncated]'));
    assert.equal(entries[3], '[luminila-mcp] error: error message [redacted]\n');
    assert.equal(entries[4], '[luminila-mcp] debug: debug message [redacted]\n');
    assert.equal(entries[5], '[luminila-mcp] warning: audit write failed\n');
});

// ---------------------------------------------------------------------------
// Launcher and stdio loop
// ---------------------------------------------------------------------------

test('launcher: config errors exit 2 with MCP_CONFIG_ERROR and empty stdout', async () => {
    const cases: Array<{ env: NodeJS.ProcessEnv; code: string }> = [
        { env: cleanMinimalEnv({ LUMINILA_MCP_PROFILE: 'admin' }), code: 'INVALID_PROFILE' },
        { env: cleanMinimalEnv({ LUMINILA_MCP_ENABLE_WRITES: 'maybe' }), code: 'INVALID_WRITES_FLAG' },
        { env: cleanMinimalEnv({ LUMINILA_MCP_TIMEOUT_MS: '50', POCKETBASE_SUPERUSER_PASSWORD: 'CANARY-config-secret' }), code: 'INVALID_TIMEOUT' },
        { env: cleanMinimalEnv({ TENANT_MODE: 'multi' }), code: 'MULTI_ACCOUNT_UNSUPPORTED' },
    ];
    const missingAccount = cleanMinimalEnv();
    delete missingAccount.ACCOUNT_EMAIL;
    cases.push({ env: missingAccount, code: 'ACCOUNT_EMAIL_REQUIRED' });
    cases.push({
        env: cleanMinimalEnv({ NEXT_PUBLIC_ACCOUNT_EMAIL: 'other@swarm.invalid' }),
        code: 'ACCOUNT_EMAIL_MISMATCH',
    });

    for (const entry of cases) {
        const result = await runProcess(process.execPath, [LAUNCHER], {
            cwd: os.tmpdir(),
            env: entry.env,
            input: '',
            timeoutMs: 90000,
        });
        assert.equal(result.code, 2, `expected exit 2 for ${entry.code}, stderr=${result.stderr}`);
        assert.equal(result.stdout, '');
        assert.ok(
            result.stderr.includes(`MCP_CONFIG_ERROR: ${entry.code}`),
            `stderr did not contain MCP_CONFIG_ERROR: ${entry.code}: ${result.stderr}`
        );
        assert.ok(!result.stderr.includes('CANARY-config-secret'));
    }
});

test('launcher: works from any cwd with minimal PB-env-free MCP env', async () => {
    const result = await runProcess(process.execPath, [LAUNCHER], {
        cwd: os.tmpdir(),
        env: cleanMinimalEnv(),
        input: `${requestLine(1, 'server/discover')}\n${requestLine(2, 'ping')}\n`,
        timeoutMs: 90000,
    });
    assert.equal(result.code, 0, `stderr=${result.stderr}`);
    const lines = result.stdout.split(/\r?\n/).filter((line) => line.length > 0);
    assert.equal(lines.length, 2, `stdout=${result.stdout}`);
    const responses = lines.map((line) => JSON.parse(line));
    for (const response of responses) {
        assert.equal(response.jsonrpc, '2.0');
    }
    assert.equal(responses[0].id, 1);
    assert.equal((responses[0].result as Record<string, unknown>).protocolVersion, '2026-07-28');
    assert.equal((responses[0].result as Record<string, unknown>).resultType, 'complete');
    assert.equal(responses[1].id, 2);
    assert.deepEqual(responses[1].result, {});
});

test('launcher: temp-directory copy without node_modules fails cleanly on stderr', async () => {
    const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'luminila-mcp-launcher-'));
    const sub = path.join(tempRoot, 'sub');
    mkdirSync(sub, { recursive: true });
    const copy = path.join(sub, 'launcher.mjs');
    copyFileSync(LAUNCHER, copy);
    try {
        const result = await runProcess(process.execPath, [copy], {
            cwd: sub,
            env: cleanMinimalEnv(),
            input: '',
            timeoutMs: 90000,
        });
        assert.equal(result.stdout, '');
        assert.notEqual(result.code, 0);
        assert.ok(result.stderr.trim().length > 0);
    } finally {
        rmSync(tempRoot, { recursive: true, force: true });
    }
});

test('stdio loop: oversize line emits one MESSAGE_TOO_LARGE, resyncs, and EOF processes pending buffer', async () => {
    const big = 'x'.repeat(MAX_LINE_BYTES + 32);
    const input = `${big}\n${requestLine(2, 'ping')}\r\n${requestLine(3, 'ping')}`;
    const result = await runProcess(process.execPath, [LAUNCHER], {
        cwd: REPO_ROOT,
        env: cleanMinimalEnv(),
        input,
        timeoutMs: 90000,
    });
    assert.equal(result.code, 0, `stderr=${result.stderr}`);
    const lines = result.stdout.split(/\r?\n/).filter((line) => line.length > 0);
    assert.equal(lines.length, 3, `got ${lines.length} lines: ${lines.map((l) => l.slice(0, 80)).join(' | ')}`);
    const tooLarge = JSON.parse(lines[0]);
    assert.deepEqual(tooLarge, {
        jsonrpc: '2.0',
        id: null,
        error: {
            code: -32600,
            message: 'Message too large.',
            data: { code: 'MESSAGE_TOO_LARGE', maxBytes: 1048576 },
        },
    });
    const ids = lines.slice(1).map((line) => JSON.parse(line).id).sort();
    assert.deepEqual(ids, [2, 3]);
});

test('stdio loop: CRLF at exact MAX_LINE_BYTES accepted; +1 byte rejected', async () => {
    const skeleton = requestLine(11, 'ping', { pad: '' });
    const padLen = MAX_LINE_BYTES - Buffer.byteLength(skeleton, 'utf8');
    assert.ok(padLen > 0);
    const exactLine = requestLine(11, 'ping', { pad: 'x'.repeat(padLen) });
    assert.equal(Buffer.byteLength(exactLine, 'utf8'), MAX_LINE_BYTES);
    const overLine = requestLine(12, 'ping', { pad: 'x'.repeat(padLen + 1) });
    assert.equal(Buffer.byteLength(overLine, 'utf8'), MAX_LINE_BYTES + 1);
    const result = await runProcess(process.execPath, [LAUNCHER], {
        cwd: REPO_ROOT,
        env: cleanMinimalEnv(),
        input: `${exactLine}\r\n${overLine}\r\n`,
        timeoutMs: 90000,
    });
    assert.equal(result.code, 0, `stderr=${result.stderr}`);
    const lines = result.stdout
        .split(/\r?\n/)
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line));
    assert.equal(lines.length, 2);
    assert.equal(lines[0].id, 11);
    assert.deepEqual(lines[0].result, {});
    assert.equal(lines[1].id, null);
    assert.deepEqual(lines[1].error, {
        code: -32600,
        message: 'Message too large.',
        data: { code: 'MESSAGE_TOO_LARGE', maxBytes: 1048576 },
    });
});

test('stdio loop: exact MAX_LINE_BYTES CRLF accepted when CR/LF split across stdin chunks', async () => {
    const skeleton = requestLine(21, 'ping', { pad: '' });
    const padLen = MAX_LINE_BYTES - Buffer.byteLength(skeleton, 'utf8');
    assert.ok(padLen > 0);
    const exactLine = requestLine(21, 'ping', { pad: 'x'.repeat(padLen) });
    assert.equal(Buffer.byteLength(exactLine, 'utf8'), MAX_LINE_BYTES);
    const overLine = requestLine(22, 'ping', { pad: 'x'.repeat(padLen + 1) });

    const child = spawn(process.execPath, [LAUNCHER], {
        cwd: REPO_ROOT,
        env: cleanMinimalEnv(),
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
        // Wait for the server to be live before sending the split chunks.
        child.stdin.write(`${requestLine(20, 'ping')}\n`);
        await waitUntil(() => stdout.includes('"id":20'), 30000);
        // Chunk 1 ends with CR; no LF yet. The line is exactly MAX_LINE_BYTES.
        child.stdin.write(`${exactLine}\r`);
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 600));
        // Chunk 2 is the LF only.
        child.stdin.write('\n');
        await waitUntil(() => stdout.includes('"id":21'), 30000);
        // Same split at MAX_LINE_BYTES + 1 must still be rejected.
        child.stdin.write(`${overLine}\r`);
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 600));
        child.stdin.write('\n');
        await waitUntil(() => stdout.includes('MESSAGE_TOO_LARGE'), 30000);
        child.stdin.write(`${requestLine(23, 'ping')}\n`);
        await waitUntil(() => stdout.includes('"id":23'), 30000);
        child.stdin.end();
        let closeTimer: ReturnType<typeof setTimeout> | undefined;
        const result = await Promise.race([
            closed,
            new Promise<never>((_, reject) => {
                closeTimer = setTimeout(() => reject(new Error('close timeout')), 90000);
            }),
        ]).finally(() => {
            if (closeTimer !== undefined) clearTimeout(closeTimer);
        });
        assert.equal(result.code, 0, `stderr=${stderr}`);
        const lines = stdout
            .split(/\r?\n/)
            .filter((line) => line.length > 0)
            .map((line) => JSON.parse(line));
        assert.equal(lines.length, 4, `stdout=${stdout}`);
        assert.equal(lines[0].id, 20);
        assert.equal(lines[1].id, 21);
        assert.deepEqual(lines[1].result, {});
        assert.equal(lines[2].id, null);
        assert.deepEqual(lines[2].error, {
            code: -32600,
            message: 'Message too large.',
            data: { code: 'MESSAGE_TOO_LARGE', maxBytes: 1048576 },
        });
        assert.equal(lines[3].id, 23);
        assert.deepEqual(lines[3].result, {});
    } finally {
        if (child.exitCode === null) child.kill();
    }
});

test('two sequential launcher processes do not share handshake state', async () => {
    const first = await runProcess(process.execPath, [LAUNCHER], {
        cwd: os.tmpdir(),
        env: cleanMinimalEnv(),
        input: `${requestLine(1, 'initialize', { protocolVersion: '2025-11-25' })}\n${requestLine(2, 'tools/list', {})}\n`,
        timeoutMs: 90000,
    });
    assert.equal(first.code, 0, `stderr=${first.stderr}`);
    const firstLines = first.stdout
        .split(/\r?\n/)
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line));
    assert.equal(firstLines.length, 2);
    assert.equal(firstLines[0].result.protocolVersion, '2025-11-25');
    assert.ok(!('resultType' in firstLines[0].result));
    assert.equal(firstLines[1].result.tools.length, 10);
    assert.ok(!('resultType' in firstLines[1].result));

    const second = await runProcess(process.execPath, [LAUNCHER], {
        cwd: os.tmpdir(),
        env: cleanMinimalEnv(),
        input: `${requestLine(2, 'tools/list', {})}\n`,
        timeoutMs: 90000,
    });
    assert.equal(second.code, 0, `stderr=${second.stderr}`);
    const secondLines = second.stdout
        .split(/\r?\n/)
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line));
    assert.equal(secondLines.length, 1);
    assert.deepEqual(secondLines[0].error, {
        code: -32602,
        message: 'Protocol version metadata is required.',
        data: { code: 'MISSING_PROTOCOL_VERSION', supportedVersions: [...SUPPORTED_VERSIONS] },
    });
});

test('EOF awaits an in-flight tools/call before exiting 0', async () => {
    const authServer = http.createServer((req, res) => {
        req.resume();
        setTimeout(() => {
            res.statusCode = 400;
            res.setHeader('content-type', 'application/json');
            res.end(JSON.stringify({ code: 400, message: 'invalid credentials', data: {} }));
        }, 120);
    });
    await new Promise<void>((resolve) => authServer.listen(0, '127.0.0.1', () => resolve()));
    const address = authServer.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    try {
        const callLine = requestLine(1, 'tools/call', {
            name: 'get_store_overview',
            arguments: { days: 7 },
            _meta: {
                'io.modelcontextprotocol/protocolVersion': '2026-07-28',
                'io.modelcontextprotocol/clientCapabilities': {},
            },
        });
        const result = await runProcess(process.execPath, [LAUNCHER], {
            cwd: REPO_ROOT,
            env: cleanMinimalEnv({
                PB_URL: `http://127.0.0.1:${port}`,
                POCKETBASE_SUPERUSER_EMAIL: 'fixture-superuser@swarm.invalid',
                POCKETBASE_SUPERUSER_PASSWORD: 'throwaway-password-123',
            }),
            input: `${callLine}\n`,
            timeoutMs: 90000,
        });
        assert.equal(result.code, 0, `stderr=${result.stderr}`);
        const lines = result.stdout
            .split(/\r?\n/)
            .filter((line) => line.length > 0)
            .map((line) => JSON.parse(line));
        assert.equal(lines.length, 1, `stdout=${result.stdout}`);
        assert.equal(lines[0].id, 1);
        assert.equal(lines[0].result.isError, true);
        assert.equal(lines[0].result.content[0].text, BACKEND_UNAVAILABLE_TEXT);
        assert.equal(lines[0].result.resultType, 'complete');
    } finally {
        await new Promise<void>((resolve) => authServer.close(() => resolve()));
    }
});

test('older-peer SDK client lists 10 tools through launcher', async () => {
    let sdkClient: any;
    let sdkStdio: any;
    try {
        sdkClient = await import('@modelcontextprotocol/sdk/client/index.js');
        sdkStdio = await import('@modelcontextprotocol/sdk/client/stdio.js');
    } catch {
        console.log('SKIP older-peer');
        return;
    }
    const transport = new sdkStdio.StdioClientTransport({
        command: process.execPath,
        args: [LAUNCHER],
        cwd: REPO_ROOT,
        env: cleanMinimalEnv() as Record<string, string>,
        stderr: 'pipe',
    });
    const client = new sdkClient.Client({ name: 'luminila-mcp-test', version: '1.0.0' });
    try {
        await client.connect(transport);
        const listed = await client.listTools();
        assert.equal(listed.tools.length, 10);
        assert.deepEqual(
            listed.tools.map((tool: { name: string }) => tool.name),
            [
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
            ]
        );
    } finally {
        await client.close().catch(() => {});
    }
});

// Keep the imported config type referenced for future slices.
export type _TeamATestConfig = McpConfig;
