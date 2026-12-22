/**
 * Team B tests for the Luminila MCP CLI bridge, fake fixture, config example,
 * README and package scripts.
 *
 * Run: node --import tsx src/scripts/test-mcp-bridge.ts
 *
 * Runs entirely in Team B's worktree against `mcp/fixtures/fake-mcp-server.mjs`;
 * no Team A server files and no live PocketBase are required.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
    FROZEN_MCP_ENV_KEYS,
    MAX_RESPONSE_LINE_BYTES,
    buildCallRequests,
    buildConfigOutput,
    buildToolsRequests,
    collectSecretValues,
    parseBridgeArgs,
    parseCallArguments,
    resolveServerEntry,
} from '../../mcp/bridge-lib';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BRIDGE_MJS = path.join(REPO_ROOT, 'mcp', 'bridge.mjs');
const FIXTURE_REL = 'mcp/fixtures/fake-mcp-server.mjs';
const FIXTURE_ABS = path.join(REPO_ROOT, 'mcp', 'fixtures', 'fake-mcp-server.mjs');
const GEMINI_CONFIG_EXAMPLE = path.join(REPO_ROOT, 'mcp', 'gemini-config.example.json');
const README_PATH = path.join(REPO_ROOT, 'mcp', 'README.md');
const PACKAGE_JSON_PATH = path.join(REPO_ROOT, 'package.json');

// ---------------------------------------------------------------------------
// Golden response bodies (contract §10; ids are illustrative, responses echo
// the received request id).
// ---------------------------------------------------------------------------

const SERVER_INFO = { name: 'luminila-mcp', version: '1.0.0' };
const CAPABILITIES = { tools: { listChanged: false } };
const SUPPORTED_VERSIONS = ['2026-07-28', '2025-11-25', '2025-06-18', '2024-11-05'];

const READ_TOOL_DESC = {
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

const DISCOVER_RESULT = {
    protocolVersion: '2026-07-28',
    supportedVersions: SUPPORTED_VERSIONS,
    capabilities: CAPABILITIES,
    serverInfo: SERVER_INFO,
    resultType: 'complete',
};

const INITIALIZE_RESULT = {
    protocolVersion: '2025-11-25',
    capabilities: CAPABILITIES,
    serverInfo: SERVER_INFO,
};

const OVERVIEW_2026_RESULT = {
    content: [{ type: 'text', text: 'Fixture overview.' }],
    structuredContent: {
        summary: 'Fixture overview.',
        data: { windowDays: 7, revenue: 1500 },
    },
    isError: false,
    resultType: 'complete',
};

const OVERVIEW_LEGACY_RESULT = {
    content: [{ type: 'text', text: 'Fixture overview.' }],
    structuredContent: {
        summary: 'Fixture overview.',
        data: { windowDays: 7, revenue: 1500 },
    },
    isError: false,
};

const TOOL_ERROR_2026_RESULT = {
    content: [{ type: 'text', text: 'Tool execution failed.' }],
    isError: true,
    resultType: 'complete',
};

const TOOL_NOT_AVAILABLE_ERROR = {
    code: -32602,
    message: 'Tool is not available.',
    data: { code: 'TOOL_NOT_AVAILABLE' },
};

const CONFIRM_REQUIRED_ERROR = {
    code: -32602,
    message: 'Write tools require confirm: true.',
    data: { code: 'CONFIRM_REQUIRED' },
};

const METHOD_NOT_FOUND_ERROR = {
    code: -32601,
    message: 'Method not found.',
    data: { code: 'METHOD_NOT_FOUND' },
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface BridgeRunResult {
    code: number | null;
    stdout: string;
    stderr: string;
}

interface BridgeRunOptions {
    env?: Record<string, string | undefined>;
    stdin?: string;
    cwd?: string;
}

const ENV_KEYS_TO_SCRUB = [
    'FAKE_MCP_MODE',
    'FAKE_MCP_LOG',
    'FAKE_MCP_STDERR',
    'LUMINILA_MCP_PROFILE',
    'LUMINILA_MCP_ENABLE_WRITES',
    'LUMINILA_MCP_ACTOR',
    'LUMINILA_MCP_TIMEOUT_MS',
    'LUMINILA_MCP_REQUIRE_LIVE',
    'NEXT_PUBLIC_ACCOUNT_EMAIL',
    'ACCOUNT_EMAIL',
    'PB_URL',
    'POCKETBASE_SUPERUSER_EMAIL',
    'POCKETBASE_SUPERUSER_PASSWORD',
    'PB_SUPERUSER_EMAIL',
    'PB_SUPERUSER_PASSWORD',
    'PB_ADMIN_EMAIL',
    'PB_ADMIN_PASSWORD',
];

function buildEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const key of ENV_KEYS_TO_SCRUB) delete env[key];
    for (const [key, value] of Object.entries(overrides)) {
        if (value === undefined) delete env[key];
        else env[key] = value;
    }
    return env;
}

function runBridge(args: string[], options: BridgeRunOptions = {}): Promise<BridgeRunResult> {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [BRIDGE_MJS, ...args], {
            cwd: options.cwd ?? REPO_ROOT,
            env: buildEnv(options.env),
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk: Buffer) => {
            stdout += chunk.toString('utf8');
        });
        child.stderr.on('data', (chunk: Buffer) => {
            stderr += chunk.toString('utf8');
        });
        child.on('error', reject);
        child.on('close', (code) => resolve({ code, stdout, stderr }));
        if (options.stdin !== undefined) child.stdin.write(options.stdin);
        child.stdin.end();
    });
}

function makeTempDir(): string {
    return mkdtempSync(path.join(os.tmpdir(), 'luminila-mcp-bridge-'));
}

function parseJsonStdout(stdout: string): Record<string, unknown> {
    const lines = stdout.split(/\r?\n/).filter((line) => line.trim() !== '');
    assert.equal(lines.length, 1, `expected exactly one stdout line, got: ${JSON.stringify(stdout)}`);
    const parsed: unknown = JSON.parse(lines[0]);
    assert.equal(typeof parsed, 'object');
    assert.notEqual(parsed, null);
    return parsed as Record<string, unknown>;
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

function meta2026(): Record<string, unknown> {
    return {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientCapabilities': {},
    };
}

function expectedInitializeRequest(id: number): Record<string, unknown> {
    return {
        jsonrpc: '2.0',
        id,
        method: 'initialize',
        params: {
            protocolVersion: '2025-11-25',
            capabilities: {},
            clientInfo: { name: 'luminila-mcp-bridge', version: '1.0.0' },
        },
    };
}

function expectedInitializedNotification(): Record<string, unknown> {
    return { jsonrpc: '2.0', method: 'notifications/initialized' };
}

function expectedToolsListLegacy(id: number): Record<string, unknown> {
    return { jsonrpc: '2.0', id, method: 'tools/list', params: {} };
}

function expectedToolsList2026(id: number): Record<string, unknown> {
    return { jsonrpc: '2.0', id, method: 'tools/list', params: { _meta: meta2026() } };
}

function expectedDiscover(id: number): Record<string, unknown> {
    return { jsonrpc: '2.0', id, method: 'server/discover' };
}

function expectedCallLegacy(
    id: number,
    name: string,
    args: Record<string, unknown>
): Record<string, unknown> {
    return { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } };
}

function expectedCall2026(
    id: number,
    name: string,
    args: Record<string, unknown>
): Record<string, unknown> {
    return {
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name, arguments: args, _meta: meta2026() },
    };
}

// ---------------------------------------------------------------------------
// Pure helper unit tests
// ---------------------------------------------------------------------------

test('parseBridgeArgs defaults: legacy, 30000 ms, repoRoot launcher path', () => {
    const parsed = parseBridgeArgs(['tools'], REPO_ROOT);
    assert.equal(parsed.ok, true);
    if (!parsed.ok) return;
    assert.equal(parsed.options.subcommand, 'tools');
    assert.equal(parsed.options.protocol, 'legacy');
    assert.equal(parsed.options.timeoutMs, 30000);
    assert.equal(parsed.options.json, false);
    assert.equal(parsed.options.serverEntry, path.join(REPO_ROOT, 'mcp', 'launcher.mjs'));
});

test('parseBridgeArgs options: relative server resolves against repoRoot; protocol/timeout parsed', () => {
    const dir = makeTempDir();
    try {
        const parsed = parseBridgeArgs(
            ['--server', 'mcp/fixtures/fake-mcp-server.mjs', '--protocol', '2026-07-28', '--timeout-ms', '1500', 'call', 'get_store_overview', '{"days":7}', '--json'],
            REPO_ROOT
        );
        assert.equal(parsed.ok, true);
        if (!parsed.ok) return;
        assert.equal(parsed.options.serverEntry, FIXTURE_ABS);
        assert.equal(parsed.options.protocol, '2026-07-28');
        assert.equal(parsed.options.timeoutMs, 1500);
        assert.equal(parsed.options.subcommand, 'call');
        assert.equal(parsed.options.toolName, 'get_store_overview');
        assert.equal(parsed.options.argsSource, 'inline');
        assert.equal(parsed.options.inlineArgs, '{"days":7}');
        assert.equal(parsed.options.json, true);

        // Relative path resolves against the given repoRoot; absolute paths are preserved.
        assert.equal(resolveServerEntry(REPO_ROOT, 'mcp/fixtures/fake-mcp-server.mjs'), FIXTURE_ABS);
        assert.equal(resolveServerEntry(REPO_ROOT, FIXTURE_ABS), FIXTURE_ABS);

        const stdinDash = parseBridgeArgs(['call', 'get_store_overview', '-'], REPO_ROOT);
        assert.equal(stdinDash.ok, true);
        if (stdinDash.ok) {
            assert.equal(stdinDash.options.argsSource, 'stdin');
            assert.equal(stdinDash.options.inlineArgs, undefined);
        }
        const stdinOmitted = parseBridgeArgs(['--protocol', '2026-07-28', 'call', 'get_store_overview'], REPO_ROOT);
        assert.equal(stdinOmitted.ok, true);
        if (stdinOmitted.ok) assert.equal(stdinOmitted.options.argsSource, 'stdin');
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('parseBridgeArgs rejects invalid usage with BRIDGE_USAGE', () => {
    const badCases: string[][] = [
        [],
        ['frobnicate'],
        ['--protocol', 'bogus', 'tools'],
        ['--protocol'],
        ['--timeout-ms', '999', 'tools'],
        ['--timeout-ms', '120001', 'tools'],
        ['--timeout-ms', 'abc', 'tools'],
        ['--timeout-ms', '1500.5', 'tools'],
        ['--server'],
        ['--bogus', 'tools'],
        ['tools', '--bogus'],
        ['tools', 'extra'],
        ['config', 'extra'],
        ['call'],
        ['call', 'get_store_overview', '{}', '{}'],
        ['call', 'get_store_overview', '--wat'],
    ];
    for (const argv of badCases) {
        const parsed = parseBridgeArgs(argv, REPO_ROOT);
        assert.equal(parsed.ok, false, `expected failure for ${JSON.stringify(argv)}`);
        if (!parsed.ok) assert.equal(parsed.code, 'BRIDGE_USAGE');
    }
});

test('request schedule builders match contract §9.2', () => {
    assert.deepEqual(buildToolsRequests('legacy'), [
        { id: 1, expectResponse: true, payload: expectedInitializeRequest(1) },
        { expectResponse: false, payload: expectedInitializedNotification() },
        { id: 2, expectResponse: true, payload: expectedToolsListLegacy(2) },
    ]);
    assert.deepEqual(buildToolsRequests('2026-07-28'), [
        { id: 1, expectResponse: true, payload: expectedDiscover(1) },
        { id: 2, expectResponse: true, payload: expectedToolsList2026(2) },
    ]);
    assert.deepEqual(buildCallRequests('legacy', 'get_store_overview', { days: 7 }), [
        { id: 1, expectResponse: true, payload: expectedInitializeRequest(1) },
        { expectResponse: false, payload: expectedInitializedNotification() },
        { id: 2, expectResponse: true, payload: expectedCallLegacy(2, 'get_store_overview', { days: 7 }) },
    ]);
    assert.deepEqual(buildCallRequests('2026-07-28', 'get_store_overview', { days: 7 }), [
        { id: 1, expectResponse: true, payload: expectedCall2026(1, 'get_store_overview', { days: 7 }) },
    ]);
});

test('parseCallArguments: object, empty stdin, invalid/non-object', () => {
    assert.deepEqual(parseCallArguments('{"days":7}', false), { ok: true, args: { days: 7 } });
    assert.deepEqual(parseCallArguments('', true), { ok: true, args: {} });
    assert.deepEqual(parseCallArguments('   \r\n', true), { ok: true, args: {} });
    const emptyInline = parseCallArguments('', false);
    assert.equal(emptyInline.ok, false);
    const badJson = parseCallArguments('{nope', true);
    assert.equal(badJson.ok, false);
    const arrayArgs = parseCallArguments('[1,2]', true);
    assert.equal(arrayArgs.ok, false);
    const nullArgs = parseCallArguments('null', true);
    assert.equal(nullArgs.ok, false);
    const scalarArgs = parseCallArguments('"x"', true);
    assert.equal(scalarArgs.ok, false);
});

test('buildConfigOutput: 7 frozen env keys, placeholders, never copies secrets', () => {
    const secrets = [
        'CANARY-SUPERUSER-PASSWORD-9f2a7c',
        'CANARY-ADMIN-PASSWORD-7c1b',
    ];
    const env: NodeJS.ProcessEnv = {
        PB_URL: 'http://127.0.0.1:8095',
        ACCOUNT_EMAIL: 'owner@example.test',
        NEXT_PUBLIC_ACCOUNT_EMAIL: 'other@example.test',
        POCKETBASE_SUPERUSER_EMAIL: 'secret-user@example.test',
        POCKETBASE_SUPERUSER_PASSWORD: secrets[0],
        PB_ADMIN_PASSWORD: secrets[1],
        LUMINILA_MCP_PROFILE: 'operator',
        LUMINILA_MCP_ENABLE_WRITES: '1',
        LUMINILA_MCP_ACTOR: 'somebody',
    };
    const output = buildConfigOutput(REPO_ROOT, env);
    const serialized = JSON.stringify(output);
    for (const secret of secrets) assert.equal(serialized.includes(secret), false);
    assert.equal(serialized.includes('secret-user@example.test'), false);
    assert.equal(serialized.includes('other@example.test'), false);
    assert.equal(serialized.includes('somebody'), false);

    const luminila = output.mcpServers.luminila;
    assert.equal(luminila.command, 'node');
    assert.deepEqual(luminila.args, [path.join(REPO_ROOT, 'mcp', 'launcher.mjs')]);
    assert.deepEqual(Object.keys(luminila.env), [...FROZEN_MCP_ENV_KEYS]);
    assert.deepEqual(luminila.env, {
        PB_URL: 'http://127.0.0.1:8095',
        ACCOUNT_EMAIL: 'owner@example.test',
        POCKETBASE_SUPERUSER_EMAIL: '<set-superuser-email>',
        POCKETBASE_SUPERUSER_PASSWORD: '<set-superuser-password>',
        LUMINILA_MCP_PROFILE: 'analyst',
        LUMINILA_MCP_ENABLE_WRITES: '0',
        LUMINILA_MCP_ACTOR: 'mcp-client',
    });

    const defaults = buildConfigOutput(REPO_ROOT, { NEXT_PUBLIC_ACCOUNT_EMAIL: 'public@example.test' });
    assert.equal(defaults.mcpServers.luminila.env.PB_URL, 'http://127.0.0.1:8090');
    assert.equal(defaults.mcpServers.luminila.env.ACCOUNT_EMAIL, 'public@example.test');
    const bare = buildConfigOutput(REPO_ROOT, {});
    assert.equal(bare.mcpServers.luminila.env.ACCOUNT_EMAIL, '<set-your-account-email>');
});

test('collectSecretValues picks PASSWORD/SECRET/TOKEN/KEY env values >= 4 chars', () => {
    const values = collectSecretValues({
        POCKETBASE_SUPERUSER_PASSWORD: 'CANARY-1234',
        PB_ADMIN_PASSWORD: 'abc',
        JWT_SECRET: 'SECRET-9999',
        API_TOKEN: 'TOKEN-7777',
        SOME_KEY: 'KEY-5555',
        ACCOUNT_EMAIL: 'not-a-secret@example.test',
    });
    assert.deepEqual(values.slice().sort(), ['CANARY-1234', 'KEY-5555', 'SECRET-9999', 'TOKEN-7777']);
});

// ---------------------------------------------------------------------------
// Bridge smoke tests against the fake fixture
// ---------------------------------------------------------------------------

test('tools (legacy): frozen schedule, golden echo bodies, human output', async () => {
    const dir = makeTempDir();
    try {
        const logFile = path.join(dir, 'log.jsonl');
        const result = await runBridge(['--server', FIXTURE_REL, 'tools'], {
            env: { FAKE_MCP_MODE: 'normal', FAKE_MCP_LOG: logFile },
        });
        assert.equal(result.code, 0, result.stderr);
        assert.equal(result.stdout, 'get_store_overview\tStore overview\n');
        const log = readLog(logFile);
        assert.equal(log.length, 3);
        assert.deepEqual(log[0].request, expectedInitializeRequest(1));
        assert.deepEqual(log[0].response, { jsonrpc: '2.0', id: 1, result: INITIALIZE_RESULT });
        assert.deepEqual(log[1].request, expectedInitializedNotification());
        assert.equal(log[1].response, null);
        assert.deepEqual(log[2].request, expectedToolsListLegacy(2));
        assert.deepEqual(log[2].response, {
            jsonrpc: '2.0',
            id: 2,
            result: { tools: [READ_TOOL_DESC] },
        });
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('tools --json (legacy): one-line envelope with negotiated version', async () => {
    const dir = makeTempDir();
    try {
        const logFile = path.join(dir, 'log.jsonl');
        const result = await runBridge(['--server', FIXTURE_REL, 'tools', '--json'], {
            env: { FAKE_MCP_MODE: 'normal', FAKE_MCP_LOG: logFile },
        });
        assert.equal(result.code, 0, result.stderr);
        const envelope = parseJsonStdout(result.stdout);
        assert.deepEqual(envelope, {
            ok: true,
            protocolVersion: '2025-11-25',
            tools: [READ_TOOL_DESC],
        });
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('tools --json (2026-07-28): discover + stateless tools/list golden bodies', async () => {
    const dir = makeTempDir();
    try {
        const logFile = path.join(dir, 'log.jsonl');
        const result = await runBridge(['--server', FIXTURE_REL, '--protocol', '2026-07-28', 'tools', '--json'], {
            env: { FAKE_MCP_MODE: 'normal', FAKE_MCP_LOG: logFile },
        });
        assert.equal(result.code, 0, result.stderr);
        const log = readLog(logFile);
        assert.equal(log.length, 2);
        assert.deepEqual(log[0].request, expectedDiscover(1));
        assert.deepEqual(log[0].response, { jsonrpc: '2.0', id: 1, result: DISCOVER_RESULT });
        assert.deepEqual(log[1].request, expectedToolsList2026(2));
        assert.deepEqual(log[1].response, {
            jsonrpc: '2.0',
            id: 2,
            result: { tools: [READ_TOOL_DESC], resultType: 'complete' },
        });
        const envelope = parseJsonStdout(result.stdout);
        assert.deepEqual(envelope, {
            ok: true,
            protocolVersion: '2026-07-28',
            tools: [READ_TOOL_DESC],
        });
        assert.equal(log.length, 2, '2026 tools flow must not send initialize');
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('tools --json with operator + writes flag exposes create_customer with confirm schema', async () => {
    const result = await runBridge(['--server', FIXTURE_REL, '--protocol', '2026-07-28', 'tools', '--json'], {
        env: {
            FAKE_MCP_MODE: 'normal',
            LUMINILA_MCP_PROFILE: 'operator',
            LUMINILA_MCP_ENABLE_WRITES: '1',
        },
    });
    assert.equal(result.code, 0, result.stderr);
    const envelope = parseJsonStdout(result.stdout);
    const tools = envelope.tools as Array<Record<string, unknown>>;
    assert.equal(tools.length, 2);
    assert.deepEqual(tools[0], READ_TOOL_DESC);
    const writeTool = tools[1];
    assert.equal(writeTool.name, 'create_customer');
    assert.equal(writeTool.title, 'Create customer');
    const schema = writeTool.inputSchema as Record<string, unknown>;
    const properties = schema.properties as Record<string, unknown>;
    assert.deepEqual(properties.confirm, {
        type: 'boolean',
        const: true,
        description: 'Must be true to confirm this write.',
    });
    assert.equal((schema.required as string[]).includes('confirm'), true);
    assert.deepEqual(writeTool.annotations, {
        title: 'Create customer',
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
    });
});

test('call (2026-07-28): golden success, request schedule, stdout envelope', async () => {
    const dir = makeTempDir();
    try {
        const logFile = path.join(dir, 'log.jsonl');
        const result = await runBridge(
            ['--server', FIXTURE_REL, '--protocol', '2026-07-28', 'call', 'get_store_overview', '{"days":7}'],
            { env: { FAKE_MCP_MODE: 'normal', FAKE_MCP_LOG: logFile } }
        );
        assert.equal(result.code, 0, result.stderr);
        const log = readLog(logFile);
        assert.equal(log.length, 1);
        assert.deepEqual(log[0].request, expectedCall2026(1, 'get_store_overview', { days: 7 }));
        assert.deepEqual(log[0].response, {
            jsonrpc: '2.0',
            id: 1,
            result: OVERVIEW_2026_RESULT,
        });
        const envelope = parseJsonStdout(result.stdout);
        assert.deepEqual(envelope, {
            ok: true,
            tool: 'get_store_overview',
            protocolVersion: '2026-07-28',
            content: [{ type: 'text', text: 'Fixture overview.' }],
            structuredContent: { summary: 'Fixture overview.', data: { windowDays: 7, revenue: 1500 } },
        });
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('call (legacy): initialize + initialized + tools/call schedule, 2025-11-25 shape', async () => {
    const dir = makeTempDir();
    try {
        const logFile = path.join(dir, 'log.jsonl');
        const result = await runBridge(
            ['--server', FIXTURE_REL, 'call', 'get_store_overview', '{"days":7}'],
            { env: { FAKE_MCP_MODE: 'normal', FAKE_MCP_LOG: logFile } }
        );
        assert.equal(result.code, 0, result.stderr);
        const log = readLog(logFile);
        assert.equal(log.length, 3);
        assert.deepEqual(log[0].request, expectedInitializeRequest(1));
        assert.deepEqual(log[0].response, { jsonrpc: '2.0', id: 1, result: INITIALIZE_RESULT });
        assert.deepEqual(log[1].request, expectedInitializedNotification());
        assert.equal(log[1].response, null);
        assert.deepEqual(log[2].request, expectedCallLegacy(2, 'get_store_overview', { days: 7 }));
        assert.deepEqual(log[2].response, {
            jsonrpc: '2.0',
            id: 2,
            result: OVERVIEW_LEGACY_RESULT,
        });
        const envelope = parseJsonStdout(result.stdout);
        assert.deepEqual(envelope, {
            ok: true,
            tool: 'get_store_overview',
            protocolVersion: '2025-11-25',
            content: [{ type: 'text', text: 'Fixture overview.' }],
            structuredContent: { summary: 'Fixture overview.', data: { windowDays: 7, revenue: 1500 } },
        });
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('call reads arguments from stdin when omitted, with "-", and empty stdin -> {}', async () => {
    const dir = makeTempDir();
    try {
        const cases: Array<{ label: string; argv: string[]; stdin: string; expectedArgs: Record<string, unknown> }> = [
            {
                label: 'omitted',
                argv: ['--server', FIXTURE_REL, '--protocol', '2026-07-28', 'call', 'get_store_overview'],
                stdin: '{"days":7}',
                expectedArgs: { days: 7 },
            },
            {
                label: 'dash',
                argv: ['--server', FIXTURE_REL, '--protocol', '2026-07-28', 'call', 'get_store_overview', '-'],
                stdin: '{"days":7}',
                expectedArgs: { days: 7 },
            },
            {
                label: 'empty',
                argv: ['--server', FIXTURE_REL, '--protocol', '2026-07-28', 'call', 'get_store_overview'],
                stdin: '',
                expectedArgs: {},
            },
        ];
        for (const item of cases) {
            const logFile = path.join(dir, `log-${item.label}.jsonl`);
            const result = await runBridge([...item.argv], {
                env: { FAKE_MCP_MODE: 'normal', FAKE_MCP_LOG: logFile },
                stdin: item.stdin,
            });
            assert.equal(result.code, 0, `${item.label}: ${result.stderr}`);
            const log = readLog(logFile);
            assert.equal(log.length, 1, item.label);
            assert.deepEqual(
                log[0].request,
                expectedCall2026(1, 'get_store_overview', item.expectedArgs),
                item.label
            );
            parseJsonStdout(result.stdout);
        }
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('call with malformed arguments exits 2 BRIDGE_BAD_ARGS without spawning the server', async () => {
    const dir = makeTempDir();
    try {
        const logFile = path.join(dir, 'log.jsonl');
        const rawInline = await runBridge(
            ['--server', FIXTURE_REL, 'call', 'get_store_overview', '{not json'],
            { env: { FAKE_MCP_MODE: 'normal', FAKE_MCP_LOG: logFile } }
        );
        assert.equal(rawInline.code, 2);
        const envelope = parseJsonStdout(rawInline.stdout);
        assert.equal(envelope.ok, false);
        assert.equal(envelope.tool, 'get_store_overview');
        assert.equal((envelope.error as Record<string, unknown>).code, 'BRIDGE_BAD_ARGS');
        assert.equal(existsSync(logFile), false, 'no server spawn expected');

        const arrayInline = await runBridge(
            ['--server', FIXTURE_REL, 'call', 'get_store_overview', '[1,2]'],
            { env: { FAKE_MCP_MODE: 'normal', FAKE_MCP_LOG: logFile } }
        );
        assert.equal(arrayInline.code, 2);
        assert.equal(
            ((parseJsonStdout(arrayInline.stdout).error as Record<string, unknown>) ?? {}).code,
            'BRIDGE_BAD_ARGS'
        );
        assert.equal(existsSync(logFile), false);

        const badStdin = await runBridge(
            ['--server', FIXTURE_REL, 'call', 'get_store_overview'],
            { env: { FAKE_MCP_MODE: 'normal', FAKE_MCP_LOG: logFile }, stdin: 'not json' }
        );
        assert.equal(badStdin.code, 2);
        assert.equal(
            ((parseJsonStdout(badStdin.stdout).error as Record<string, unknown>) ?? {}).code,
            'BRIDGE_BAD_ARGS'
        );
        assert.equal(existsSync(logFile), false);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('call accepts --json as a no-op after arguments', async () => {
    const result = await runBridge([
        '--server',
        FIXTURE_REL,
        '--protocol',
        '2026-07-28',
        'call',
        'get_store_overview',
        '{"days":7}',
        '--json',
    ]);
    assert.equal(result.code, 0, result.stderr);
    const envelope = parseJsonStdout(result.stdout);
    assert.equal(envelope.ok, true);
    assert.equal(envelope.structuredContent !== undefined, true);
});

test('call tool-error mode: golden isError body -> exit 1 TOOL_ERROR envelope', async () => {
    const dir = makeTempDir();
    try {
        const logFile = path.join(dir, 'log.jsonl');
        const result = await runBridge(
            ['--server', FIXTURE_REL, '--protocol', '2026-07-28', 'call', 'get_store_overview', '{"days":7}'],
            { env: { FAKE_MCP_MODE: 'tool-error', FAKE_MCP_LOG: logFile } }
        );
        assert.equal(result.code, 1);
        const log = readLog(logFile);
        assert.equal(log.length, 1);
        assert.deepEqual(log[0].response, {
            jsonrpc: '2.0',
            id: 1,
            result: TOOL_ERROR_2026_RESULT,
        });
        const envelope = parseJsonStdout(result.stdout);
        assert.deepEqual(envelope, {
            ok: false,
            tool: 'get_store_overview',
            protocolVersion: '2026-07-28',
            isError: true,
            content: [{ type: 'text', text: 'Tool execution failed.' }],
            error: { code: 'TOOL_ERROR', message: 'Tool execution failed.' },
        });
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('call rpc-error mode: golden -32602 body -> exit 1 JSON_RPC_ERROR envelope', async () => {
    const dir = makeTempDir();
    try {
        const logFile = path.join(dir, 'log.jsonl');
        const result = await runBridge(
            ['--server', FIXTURE_REL, '--protocol', '2026-07-28', 'call', 'get_store_overview', '{"days":7}'],
            { env: { FAKE_MCP_MODE: 'rpc-error', FAKE_MCP_LOG: logFile } }
        );
        assert.equal(result.code, 1);
        const log = readLog(logFile);
        assert.deepEqual(log[0].response, {
            jsonrpc: '2.0',
            id: 1,
            error: TOOL_NOT_AVAILABLE_ERROR,
        });
        const envelope = parseJsonStdout(result.stdout);
        assert.deepEqual(envelope, {
            ok: false,
            tool: 'get_store_overview',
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

test('call legacy rpc-error after initialize: initialize error stops before tools/call', async () => {
    const dir = makeTempDir();
    try {
        const logFile = path.join(dir, 'log.jsonl');
        const result = await runBridge(['--server', FIXTURE_REL, 'call', 'get_store_overview', '{"days":7}'], {
            env: { FAKE_MCP_MODE: 'rpc-error', FAKE_MCP_LOG: logFile },
        });
        assert.equal(result.code, 1);
        const log = readLog(logFile);
        assert.equal(log.length, 1, 'must stop after the initialize JSON-RPC error');
        assert.deepEqual(log[0].request, expectedInitializeRequest(1));
        const envelope = parseJsonStdout(result.stdout);
        assert.equal((envelope.error as Record<string, unknown>).code, 'JSON_RPC_ERROR');
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('call hang mode: exit 2 BRIDGE_TIMEOUT within --timeout-ms', async () => {
    const started = Date.now();
    const result = await runBridge(
        ['--server', FIXTURE_REL, '--protocol', '2026-07-28', '--timeout-ms', '1500', 'call', 'get_store_overview', '{"days":7}'],
        { env: { FAKE_MCP_MODE: 'hang' } }
    );
    const elapsed = Date.now() - started;
    assert.equal(result.code, 2);
    const envelope = parseJsonStdout(result.stdout);
    assert.deepEqual(envelope, {
        ok: false,
        tool: 'get_store_overview',
        error: { code: 'BRIDGE_TIMEOUT', message: 'Timed out waiting for the MCP server.' },
    });
    assert.ok(elapsed >= 1200, `expected timeout after ~1.5s, elapsed ${elapsed}ms`);
    assert.ok(elapsed < 15000, `timeout took too long: ${elapsed}ms`);
});

test('bridge rejects a server response line over the 4 MiB cap including the completed line', async () => {
    const dir = makeTempDir();
    try {
        const serverFile = path.join(dir, 'huge-line-server.mjs');
        writeFileSync(
            serverFile,
            [
                "process.stdin.setEncoding('utf8');",
                "process.stdin.once('data', () => {",
                "  const prefix = '{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"pad\":\"';",
                `  const pad = 'A'.repeat(${MAX_RESPONSE_LINE_BYTES} - prefix.length);`,
                '  process.stdout.write(prefix + pad);',
                "  setTimeout(() => process.stdout.write('\"}}\\n'), 50);",
                '});',
            ].join('\n')
        );
        const result = await runBridge(
            ['--server', serverFile, '--protocol', '2026-07-28', 'call', 'get_store_overview', '{}'],
            { env: { FAKE_MCP_MODE: 'normal' } }
        );
        assert.equal(result.code, 2);
        const envelope = parseJsonStdout(result.stdout);
        const error = envelope.error as Record<string, unknown>;
        assert.equal(error.code, 'BRIDGE_SERVER_EXIT');
        assert.equal(error.message, 'The MCP server exited before responding.');
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

// ---------------------------------------------------------------------------
// Current stdin line framing: exact 4 MiB content cap with LF / CRLF terminators.
// A single trailing CR before LF is a terminator, not line content (contract
// §9.2 "max 4 MiB line"); the bridge must accept exactly 4 MiB content bytes
// with either terminator and reject 4 MiB + 1 content bytes.
// ---------------------------------------------------------------------------

type ResponseLineTerminator = 'lf' | 'crlf' | 'split-crlf';

function writeExactResponseServer(
    dir: string,
    fileName: string,
    contentBytes: number,
    terminator: ResponseLineTerminator
): string {
    const prefix = '{"jsonrpc":"2.0","id":1,"result":{"pad":"';
    const suffix = '"}}';
    const padLen = contentBytes - prefix.length - suffix.length;
    assert.ok(padLen >= 0, `contentBytes ${contentBytes} too small for the response envelope`);
    const file = path.join(dir, fileName);
    const script = [
        "process.stdin.setEncoding('utf8');",
        "process.stdin.once('data', () => {",
        `  const body = ${JSON.stringify(prefix)} + 'A'.repeat(${padLen}) + ${JSON.stringify(suffix)};`,
        `  const terminator = ${JSON.stringify(terminator)};`,
        "  if (terminator === 'lf') {",
        "    process.stdout.write(body + '\\n');",
        "  } else if (terminator === 'crlf') {",
        "    process.stdout.write(body + '\\r\\n');",
        "  } else {",
        // Split the CRLF terminator so the CR ends one stdout chunk and the LF starts the next.
        "    process.stdout.write(body + '\\r');",
        "    setTimeout(() => process.stdout.write('\\n'), 150);",
        "  }",
        '});',
    ].join('\n');
    writeFileSync(file, script);
    return file;
}

function runExactResponseCall(serverFile: string): Promise<BridgeRunResult> {
    return runBridge(
        ['--server', serverFile, '--protocol', '2026-07-28', 'call', 'get_store_overview', '{}'],
        { env: { FAKE_MCP_MODE: 'normal' } }
    );
}

function assertExactResponseAccepted(result: BridgeRunResult): void {
    assert.equal(result.code, 0, result.stderr);
    const envelope = parseJsonStdout(result.stdout);
    assert.equal(envelope.ok, true);
    assert.equal(envelope.tool, 'get_store_overview');
    assert.equal(envelope.protocolVersion, '2026-07-28');
    assert.deepEqual(envelope.content, []);
}

function assertExactResponseRejected(result: BridgeRunResult): void {
    assert.equal(result.code, 2);
    const envelope = parseJsonStdout(result.stdout);
    const error = envelope.error as Record<string, unknown>;
    assert.equal(error.code, 'BRIDGE_SERVER_EXIT');
    assert.equal(error.message, 'The MCP server exited before responding.');
}

test('bridge accepts a response line of exactly 4 MiB content bytes terminated by LF', async () => {
    const dir = makeTempDir();
    try {
        const serverFile = writeExactResponseServer(dir, 'exact-lf.mjs', MAX_RESPONSE_LINE_BYTES, 'lf');
        assertExactResponseAccepted(await runExactResponseCall(serverFile));
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('bridge accepts a response line of exactly 4 MiB content bytes terminated by CRLF', async () => {
    const dir = makeTempDir();
    try {
        const serverFile = writeExactResponseServer(dir, 'exact-crlf.mjs', MAX_RESPONSE_LINE_BYTES, 'crlf');
        assertExactResponseAccepted(await runExactResponseCall(serverFile));
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('bridge accepts a response line of 4 MiB - 1 content bytes terminated by CRLF', async () => {
    const dir = makeTempDir();
    try {
        const serverFile = writeExactResponseServer(
            dir,
            'under-crlf.mjs',
            MAX_RESPONSE_LINE_BYTES - 1,
            'crlf'
        );
        assertExactResponseAccepted(await runExactResponseCall(serverFile));
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('bridge accepts an exact 4 MiB CRLF response line split across chunks between CR and LF', async () => {
    const dir = makeTempDir();
    try {
        const serverFile = writeExactResponseServer(
            dir,
            'split-crlf.mjs',
            MAX_RESPONSE_LINE_BYTES,
            'split-crlf'
        );
        assertExactResponseAccepted(await runExactResponseCall(serverFile));
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('bridge rejects a response line of 4 MiB + 1 content bytes terminated by LF', async () => {
    const dir = makeTempDir();
    try {
        const serverFile = writeExactResponseServer(dir, 'over-lf.mjs', MAX_RESPONSE_LINE_BYTES + 1, 'lf');
        assertExactResponseRejected(await runExactResponseCall(serverFile));
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('bridge rejects a response line of 4 MiB + 1 content bytes terminated by CRLF', async () => {
    const dir = makeTempDir();
    try {
        const serverFile = writeExactResponseServer(
            dir,
            'over-crlf.mjs',
            MAX_RESPONSE_LINE_BYTES + 1,
            'crlf'
        );
        assertExactResponseRejected(await runExactResponseCall(serverFile));
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('bridge rejects a 4 MiB + 1 CRLF response line split across chunks between CR and LF', async () => {
    const dir = makeTempDir();
    try {
        const serverFile = writeExactResponseServer(
            dir,
            'over-split-crlf.mjs',
            MAX_RESPONSE_LINE_BYTES + 1,
            'split-crlf'
        );
        assertExactResponseRejected(await runExactResponseCall(serverFile));
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('call bad-json mode: exit 2 BRIDGE_SERVER_EXIT', async () => {
    const result = await runBridge(
        ['--server', FIXTURE_REL, '--protocol', '2026-07-28', 'call', 'get_store_overview', '{"days":7}'],
        { env: { FAKE_MCP_MODE: 'bad-json' } }
    );
    assert.equal(result.code, 2);
    const envelope = parseJsonStdout(result.stdout);
    const error = envelope.error as Record<string, unknown>;
    assert.equal(error.code, 'BRIDGE_SERVER_EXIT');
    assert.equal(error.message, 'The MCP server exited before responding.');
});

test('call exit-immediately mode: exit 2 BRIDGE_SERVER_EXIT', async () => {
    const result = await runBridge(
        ['--server', FIXTURE_REL, '--protocol', '2026-07-28', 'call', 'get_store_overview', '{"days":7}'],
        { env: { FAKE_MCP_MODE: 'exit-immediately' } }
    );
    assert.equal(result.code, 2);
    const envelope = parseJsonStdout(result.stdout);
    const error = envelope.error as Record<string, unknown>;
    assert.equal(error.code, 'BRIDGE_SERVER_EXIT');
});

test('call with missing server file: exit 2 BRIDGE_SERVER_EXIT/BRIDGE_SPAWN_ERROR', async () => {
    const dir = makeTempDir();
    try {
        const missing = path.join(dir, 'no-such-server.mjs');
        const result = await runBridge(
            ['--server', missing, '--protocol', '2026-07-28', 'call', 'get_store_overview', '{"days":7}'],
            { env: { FAKE_MCP_MODE: 'normal' } }
        );
        assert.equal(result.code, 2);
        const envelope = parseJsonStdout(result.stdout);
        const code = (envelope.error as Record<string, unknown>).code;
        assert.ok(code === 'BRIDGE_SERVER_EXIT' || code === 'BRIDGE_SPAWN_ERROR', `unexpected code ${String(code)}`);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('bridge resolves relative --server against repoRoot when launched from a foreign cwd', async () => {
    const dir = makeTempDir();
    try {
        const result = await runBridge(
            ['--server', FIXTURE_REL, '--protocol', '2026-07-28', 'call', 'get_store_overview', '{"days":7}'],
            { env: { FAKE_MCP_MODE: 'normal' }, cwd: dir }
        );
        assert.equal(result.code, 0, result.stderr);
        const envelope = parseJsonStdout(result.stdout);
        assert.equal(envelope.ok, true);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('bridge forwards server stderr prefixed [server] with secrets redacted', async () => {
    const canary = 'CANARY-STDERR-PASSWORD-4f8a2d1c';
    const result = await runBridge(['--server', FIXTURE_REL, '--protocol', '2026-07-28', 'tools', '--json'], {
        env: {
            FAKE_MCP_MODE: 'normal',
            FAKE_MCP_STDERR: `startup diagnostic PASSWORD=${canary} done`,
            POCKETBASE_SUPERUSER_PASSWORD: canary,
        },
    });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stderr.includes(canary), false, 'bridge stderr must not contain the secret');
    assert.equal(result.stdout.includes(canary), false, 'bridge stdout must not contain the secret');
    assert.equal(
        result.stderr.includes('[server] startup diagnostic PASSWORD=[redacted] done'),
        true,
        `expected prefixed/redacted stderr, got: ${JSON.stringify(result.stderr)}`
    );
});

test('bridge usage errors exit 2 with BRIDGE_USAGE and never spawn the server', async () => {
    const dir = makeTempDir();
    try {
        const logFile = path.join(dir, 'log.jsonl');
        const env = { FAKE_MCP_MODE: 'normal', FAKE_MCP_LOG: logFile };
        const cases: string[][] = [
            ['--protocol', 'bogus', 'tools'],
            ['--timeout-ms', '999', 'tools'],
            ['--timeout-ms', 'abc', 'tools'],
            ['--wat', 'tools'],
            [],
            ['frobnicate'],
            ['--server', FIXTURE_REL, 'call'],
            ['--server', FIXTURE_REL, 'call', 'get_store_overview', '{}', '{}'],
        ];
        for (const argv of cases) {
            const result = await runBridge(argv, { env });
            assert.equal(result.code, 2, JSON.stringify(argv));
            const envelope = parseJsonStdout(result.stdout);
            assert.equal(envelope.ok, false);
            assert.equal((envelope.error as Record<string, unknown>).code, 'BRIDGE_USAGE');
        }
        assert.equal(existsSync(logFile), false, 'usage errors must not spawn a server');
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('config and config --json print the frozen mcpServers JSON without spawning', async () => {
    const dir = makeTempDir();
    try {
        const logFile = path.join(dir, 'log.jsonl');
        const env = { FAKE_MCP_MODE: 'normal', FAKE_MCP_LOG: logFile };
        for (const argv of [
            ['--server', FIXTURE_REL, 'config'],
            ['--server', FIXTURE_REL, 'config', '--json'],
            ['--server', path.join(dir, 'missing-launcher.mjs'), 'config', '--json'],
        ]) {
            const result = await runBridge(argv, { env });
            assert.equal(result.code, 0, result.stderr);
            const output = parseJsonStdout(result.stdout);
            assert.deepEqual(output, buildConfigOutput(REPO_ROOT, buildEnv()));
            const luminila = (output.mcpServers as Record<string, Record<string, unknown>>).luminila;
            assert.equal(luminila.command, 'node');
            assert.deepEqual(luminila.args, [path.join(REPO_ROOT, 'mcp', 'launcher.mjs')]);
            assert.deepEqual(Object.keys(luminila.env as Record<string, unknown>), [...FROZEN_MCP_ENV_KEYS]);
        }
        assert.equal(existsSync(logFile), false, 'config must not spawn a server');
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('config uses PB_URL/ACCOUNT_EMAIL env and never copies secret values', async () => {
    const canary = 'CANARY-SUPERUSER-PASSWORD-b3d91f0e';
    const result = await runBridge(['config', '--json'], {
        env: {
            PB_URL: 'http://127.0.0.1:8095',
            ACCOUNT_EMAIL: 'fixture-admin@swarm.invalid',
            NEXT_PUBLIC_ACCOUNT_EMAIL: 'ignored@example.test',
            POCKETBASE_SUPERUSER_EMAIL: 'real-superuser@example.test',
            POCKETBASE_SUPERUSER_PASSWORD: canary,
            PB_ADMIN_PASSWORD: 'CANARY-ADMIN-PASSWORD-0001',
            LUMINILA_MCP_PROFILE: 'operator',
            LUMINILA_MCP_ENABLE_WRITES: '1',
            LUMINILA_MCP_ACTOR: 'custom-actor',
        },
    });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout.includes(canary), false);
    assert.equal(result.stdout.includes('CANARY-ADMIN-PASSWORD-0001'), false);
    assert.equal(result.stdout.includes('real-superuser@example.test'), false);
    assert.equal(result.stdout.includes('custom-actor'), false);
    const output = parseJsonStdout(result.stdout);
    const luminila = (output.mcpServers as Record<string, Record<string, unknown>>).luminila;
    assert.deepEqual(luminila.env, {
        PB_URL: 'http://127.0.0.1:8095',
        ACCOUNT_EMAIL: 'fixture-admin@swarm.invalid',
        POCKETBASE_SUPERUSER_EMAIL: '<set-superuser-email>',
        POCKETBASE_SUPERUSER_PASSWORD: '<set-superuser-password>',
        LUMINILA_MCP_PROFILE: 'analyst',
        LUMINILA_MCP_ENABLE_WRITES: '0',
        LUMINILA_MCP_ACTOR: 'mcp-client',
    });
});

// ---------------------------------------------------------------------------
// B-s2: config example, README, secret-shape scan
// ---------------------------------------------------------------------------

const B_OWNED_FILES = [
    'mcp/bridge.mjs',
    'mcp/bridge.ts',
    'mcp/bridge-lib.ts',
    'mcp/gemini-config.example.json',
    'mcp/README.md',
    'mcp/fixtures/fake-mcp-server.mjs',
    'package.json',
];

const SECRET_SHAPE_PATTERNS: Array<{ name: string; pattern: RegExp }> = [
    { name: 'CANARY sentinel', pattern: /CANARY/ },
    { name: 'shpat_ token', pattern: /shpat_/ },
    { name: 'sk- token', pattern: /sk-[A-Za-z0-9_-]{20,}/ },
    { name: 'PEM private key', pattern: /-----BEGIN/ },
];

test('gemini-config.example.json matches the frozen example shape and 7 env keys', () => {
    const raw = readFileSync(GEMINI_CONFIG_EXAMPLE, 'utf8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const expected = {
        mcpServers: {
            luminila: {
                command: 'node',
                args: ['<ABS_REPO_PATH>/mcp/launcher.mjs'],
                env: {
                    PB_URL: 'http://127.0.0.1:8090',
                    ACCOUNT_EMAIL: '<set-your-account-email>',
                    POCKETBASE_SUPERUSER_EMAIL: '<set-superuser-email>',
                    POCKETBASE_SUPERUSER_PASSWORD: '<set-superuser-password>',
                    LUMINILA_MCP_PROFILE: 'analyst',
                    LUMINILA_MCP_ENABLE_WRITES: '0',
                    LUMINILA_MCP_ACTOR: 'mcp-client',
                },
            },
        },
    };
    assert.deepEqual(parsed, expected);
    const luminila = (parsed.mcpServers as Record<string, Record<string, unknown>>).luminila;
    assert.deepEqual(Object.keys(luminila.env as Record<string, unknown>), [...FROZEN_MCP_ENV_KEYS]);
    assert.deepEqual(
        Object.keys(luminila.env as Record<string, unknown>),
        Object.keys(buildConfigOutput(REPO_ROOT, {}).mcpServers.luminila.env)
    );
    const rawEnvValues = JSON.stringify(luminila.env);
    for (const { name, pattern } of SECRET_SHAPE_PATTERNS) {
        assert.equal(pattern.test(rawEnvValues), false, `example env matches forbidden pattern: ${name}`);
    }
});

test('README covers required sections, environment table, write safety and manual disclaimer', () => {
    const readme = readFileSync(README_PATH, 'utf8');
    assert.ok(readme.length > 1000, 'README looks too short');
    const requiredHeadings = [
        'Gemini Desktop v1.28.1 limitation',
        'Quick start for Gemini CLI and Antigravity',
        'Task mode and the CLI bridge',
        'Environment variables',
        'Tools and write safety',
        'Troubleshooting',
        'Manual Gemini Desktop Task-mode check',
    ];
    for (const heading of requiredHeadings) {
        assert.equal(readme.includes(`## ${heading}`), true, `missing heading: ${heading}`);
    }
    const requiredKeywords = [
        'no MCP client',
        'Gemini CLI',
        'Antigravity',
        'mcpServers',
        '<ABS_REPO_PATH>',
        'mcp/launcher.mjs',
        'absolute path',
        'Task mode',
        'node mcp/bridge.mjs tools',
        'node mcp/bridge.mjs call',
        'node mcp/bridge.mjs config',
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
        'operator',
        '"confirm": true',
        'audit',
        'cwd',
        'tsx',
        'credentials',
        'DEP0205',
        '--require-live',
        'user-performed',
        'not verified by shell probes',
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
        'create_customer',
        'add_order_note',
    ];
    for (const keyword of requiredKeywords) {
        assert.equal(readme.includes(keyword), true, `missing README keyword: ${keyword}`);
    }
    for (const { name, pattern } of SECRET_SHAPE_PATTERNS) {
        assert.equal(pattern.test(readme), false, `README matches forbidden pattern: ${name}`);
    }
});

test('B-owned files contain no sentinel values, secret shapes or real password values', () => {
    for (const relativePath of B_OWNED_FILES) {
        const filePath = path.join(REPO_ROOT, relativePath);
        const text = readFileSync(filePath, 'utf8');
        for (const { name, pattern } of SECRET_SHAPE_PATTERNS) {
            assert.equal(pattern.test(text), false, `${relativePath} matches forbidden pattern: ${name}`);
        }
        const passwordAssignment = /POCKETBASE_SUPERUSER_PASSWORD["']?\s*[:=]\s*["']?([^"'\s,}]+)/g;
        let match: RegExpExecArray | null;
        while ((match = passwordAssignment.exec(text)) !== null) {
            const value = match[1];
            assert.ok(
                value === '<set-superuser-password>' || value === 'PLACEHOLDER_SUPERUSER_PASSWORD',
                `${relativePath} assigns POCKETBASE_SUPERUSER_PASSWORD a non-placeholder value`
            );
        }
    }
});

// ---------------------------------------------------------------------------
// B-s3: live verifier gating (the live body runs only at integration)
// ---------------------------------------------------------------------------

test('verify-mcp-live gating: SKIP exit 0 by default, LIVE_CHECK_BLOCKED exit 3 with --require-live', async () => {
    const runVerify = (
        args: string[],
        env: Record<string, string | undefined>
    ): Promise<{ code: number | null; stdout: string; stderr: string }> =>
        new Promise((resolve, reject) => {
            const child = spawn(
                process.execPath,
                [
                    '--import',
                    'tsx',
                    path.join(REPO_ROOT, 'src', 'scripts', 'verify-mcp-live.ts'),
                    ...args,
                ],
                {
                    cwd: REPO_ROOT,
                    env: buildEnv(env),
                    stdio: ['ignore', 'pipe', 'pipe'],
                    windowsHide: true,
                }
            );
            let stdout = '';
            let stderr = '';
            child.stdout.on('data', (chunk: Buffer) => {
                stdout += chunk.toString('utf8');
            });
            child.stderr.on('data', (chunk: Buffer) => {
                stderr += chunk.toString('utf8');
            });
            child.on('error', reject);
            child.on('close', (code) => resolve({ code, stdout, stderr }));
        });

    const skip = await runVerify([], {});
    assert.equal(skip.code, 0, skip.stderr);
    assert.ok(skip.stdout.includes('SKIP verify-mcp-live:'), skip.stdout);

    const blocked = await runVerify(['--require-live'], {});
    assert.equal(blocked.code, 3, blocked.stderr);
    assert.ok(blocked.stdout.includes('LIVE_CHECK_BLOCKED:'), blocked.stdout);

    const unreachableEnv = {
        PB_SUPERUSER_EMAIL: 'dummy',
        PB_SUPERUSER_PASSWORD: 'dummy',
        ACCOUNT_EMAIL: 'fixture-admin@swarm.invalid',
        PB_URL: 'http://127.0.0.1:1',
    };
    const unreachableSkip = await runVerify([], unreachableEnv);
    assert.equal(unreachableSkip.code, 0, unreachableSkip.stderr);
    assert.ok(unreachableSkip.stdout.includes('SKIP verify-mcp-live:'), unreachableSkip.stdout);

    const unreachableBlocked = await runVerify(['--require-live'], unreachableEnv);
    assert.equal(unreachableBlocked.code, 3, unreachableBlocked.stderr);
    assert.ok(unreachableBlocked.stdout.includes('LIVE_CHECK_BLOCKED:'), unreachableBlocked.stdout);

    const envFlagBlocked = await runVerify([], { ...unreachableEnv, LUMINILA_MCP_REQUIRE_LIVE: '1' });
    assert.equal(envFlagBlocked.code, 3, envFlagBlocked.stderr);
    assert.ok(envFlagBlocked.stdout.includes('LIVE_CHECK_BLOCKED:'), envFlagBlocked.stdout);
});

// ---------------------------------------------------------------------------
// B-s4: package.json scripts
// ---------------------------------------------------------------------------

test('package.json has exact test:mcp, verify:mcp and appended test suffix', () => {
    const pkg = JSON.parse(readFileSync(PACKAGE_JSON_PATH, 'utf8')) as {
        scripts?: Record<string, string>;
    };
    const scripts = pkg.scripts ?? {};
    assert.equal(
        scripts['test:mcp'],
        'tsx src/scripts/test-mcp-server.ts && tsx src/scripts/test-mcp-bridge.ts'
    );
    assert.equal(scripts['verify:mcp'], 'tsx src/scripts/verify-mcp-live.ts');
    assert.equal(
        scripts.test?.endsWith(
            ' && tsx src/scripts/test-mcp-server.ts && tsx src/scripts/test-mcp-bridge.ts'
        ),
        true
    );
    assert.equal(
        scripts.test?.includes(
            'tsx src/scripts/test-cross-feature-integrity.ts && tsx src/scripts/test-swarm-a-mcp-flow.ts && tsx src/scripts/test-swarm-b-mcp-edges.ts && tsx src/scripts/test-mcp-server.ts && tsx src/scripts/test-mcp-bridge.ts'
        ),
        true
    );
    // Existing scripts and dependency blocks remain intact.
    assert.equal(typeof scripts.dev, 'string');
    assert.equal(typeof scripts.typecheck, 'string');
    assert.equal(typeof scripts.lint, 'string');
});

// ---------------------------------------------------------------------------
// B-s3 review follow-up (Important 1, Minor 1-2) static guards
// ---------------------------------------------------------------------------

test('verify-mcp-live review fixes: raw stderr assertions, audit uniqueness, pbBound + B2B overview mirror', () => {
    const source = readFileSync(
        path.join(REPO_ROOT, 'src', 'scripts', 'verify-mcp-live.ts'),
        'utf8'
    );
    // Important 1: assertions run on raw stderr BEFORE masking; the masked copy
    // is evidence only, so a raw canary leak can fail the checks.
    assert.equal(source.includes('const rawStderr = session.stderrText;'), true);
    assert.equal(source.includes('!rawStderr.includes(canary)'), true);
    assert.equal(source.includes("!rawStderr.includes(' at ')"), true);
    assert.equal(source.includes("!rawStderr.includes('account_email=')"), true);
    assert.equal(source.includes('!maskedStderr.includes('), false);
    assert.equal(source.includes('redactSecrets(rawStderr, secrets)'), true);
    assert.equal(source.includes("path.join(EVIDENCE_DIR, 'mcp-error.stderr.txt')"), true);

    // Minor 1: exactly one create audit row and one update audit row.
    assert.equal(
        source.includes(
            "checkEqual('write on: exactly one create audit row', createAuditRows.length, 1)"
        ),
        true
    );
    assert.equal(
        source.includes(
            "checkEqual('write on: exactly one update audit row', updateAuditRows.length, 1)"
        ),
        true
    );

    // Minor 2: pbBound T->space window bound and B2B sales_orders mirror.
    assert.equal(source.includes("import { pbBound } from '../lib/analytics-v2/range';"), true);
    assert.equal(source.includes('const windowFromIso = pbBound('), true);
    assert.equal(
        source.includes('(order_date >= "${bound}" || created >= "${bound}")'),
        true
    );
    assert.equal(
        source.includes(
            '(status = "confirmed" || status = "shipped" || status = "delivered" || status = "invoiced")'
        ),
        true
    );
    assert.equal(
        source.includes(
            '(capture_source = "" || (capture_source != "storefront" && capture_source != "whatsapp"))'
        ),
        true
    );
    assert.equal(source.includes('activeSales.length + b2bOrders.length'), true);
    assert.equal(source.includes('salesRevenue + b2bRevenue'), true);
});
