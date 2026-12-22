/**
 * Shared library for the Luminila MCP CLI bridge.
 *
 * Pure helpers (argument parsing, request schedules, config output, argument
 * parsing) and the stdio JSON-RPC client used by `mcp/bridge.ts`. Node
 * builtins plus the frozen `redactSecrets` helper only; no Team A modules are
 * imported so the bridge works before the server core is merged.
 */

import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import path from 'node:path';

import { redactSecrets } from '../src/lib/ai/guardrails';

export type BridgeProtocol = 'legacy' | '2026-07-28';

export const PROTOCOL_2026: BridgeProtocol = '2026-07-28';
export const LEGACY_PROTOCOL_VERSION = '2025-11-25';
export const DEFAULT_TIMEOUT_MS = 30_000;
export const MIN_TIMEOUT_MS = 1_000;
export const MAX_TIMEOUT_MS = 120_000;
export const MAX_RESPONSE_LINE_BYTES = 4 * 1024 * 1024;
export const CLIENT_INFO = { name: 'luminila-mcp-bridge', version: '1.0.0' } as const;

export const TIMEOUT_MESSAGE = 'Timed out waiting for the MCP server.';
export const SERVER_EXIT_MESSAGE = 'The MCP server exited before responding.';

export const FROZEN_MCP_ENV_KEYS = [
    'PB_URL',
    'ACCOUNT_EMAIL',
    'POCKETBASE_SUPERUSER_EMAIL',
    'POCKETBASE_SUPERUSER_PASSWORD',
    'LUMINILA_MCP_PROFILE',
    'LUMINILA_MCP_ENABLE_WRITES',
    'LUMINILA_MCP_ACTOR',
] as const;

export const DEFAULT_PB_URL = 'http://127.0.0.1:8090';
export const PLACEHOLDER_ACCOUNT_EMAIL = '<set-your-account-email>';
export const PLACEHOLDER_SUPERUSER_EMAIL = '<set-superuser-email>';
export const PLACEHOLDER_SUPERUSER_PASSWORD = '<set-superuser-password>';

export interface BridgeOptions {
    subcommand: 'tools' | 'call' | 'config';
    serverEntry: string;
    protocol: BridgeProtocol;
    timeoutMs: number;
    json: boolean;
    toolName?: string;
    argsSource?: 'inline' | 'stdin';
    inlineArgs?: string;
}

export type ParsedBridgeArgs =
    | { ok: true; options: BridgeOptions }
    | { ok: false; code: 'BRIDGE_USAGE'; message: string };

function usageError(message: string): ParsedBridgeArgs {
    return { ok: false, code: 'BRIDGE_USAGE', message };
}

/** Relative `--server` entries resolve against the repository root. */
export function resolveServerEntry(repoRoot: string, raw?: string): string {
    if (!raw) return path.join(repoRoot, 'mcp', 'launcher.mjs');
    return path.isAbsolute(raw) ? raw : path.resolve(repoRoot, raw);
}

/** Parse bridge argv: options before subcommand, then subcommand arguments. */
export function parseBridgeArgs(argv: string[], repoRoot: string): ParsedBridgeArgs {
    let serverRaw: string | undefined;
    let protocol: BridgeProtocol = 'legacy';
    let timeoutMs = DEFAULT_TIMEOUT_MS;
    let index = 0;

    while (index < argv.length) {
        const token = argv[index];
        if (token === '--server') {
            if (index + 1 >= argv.length) return usageError('Missing value for --server.');
            serverRaw = argv[index + 1];
            index += 2;
        } else if (token === '--protocol') {
            const value = argv[index + 1];
            if (value === undefined) return usageError('Missing value for --protocol.');
            if (value !== 'legacy' && value !== '2026-07-28') {
                return usageError('Invalid value for --protocol; expected legacy or 2026-07-28.');
            }
            protocol = value;
            index += 2;
        } else if (token === '--timeout-ms') {
            const value = argv[index + 1];
            if (value === undefined) return usageError('Missing value for --timeout-ms.');
            if (!/^\d+$/.test(value)) {
                return usageError('Invalid value for --timeout-ms; expected an integer between 1000 and 120000.');
            }
            const parsed = Number(value);
            if (!Number.isInteger(parsed) || parsed < MIN_TIMEOUT_MS || parsed > MAX_TIMEOUT_MS) {
                return usageError('Invalid value for --timeout-ms; expected an integer between 1000 and 120000.');
            }
            timeoutMs = parsed;
            index += 2;
        } else if (token.startsWith('--')) {
            return usageError(`Unknown option: ${token}`);
        } else {
            break;
        }
    }

    const subcommand = argv[index];
    if (subcommand === undefined) {
        return usageError('Missing subcommand; expected tools, call or config.');
    }
    index += 1;
    const rest = argv.slice(index);
    const serverEntry = resolveServerEntry(repoRoot, serverRaw);

    if (subcommand === 'tools' || subcommand === 'config') {
        for (const token of rest) {
            if (token !== '--json') {
                return usageError(`Invalid argument for ${subcommand}: ${token}`);
            }
        }
        return {
            ok: true,
            options: {
                subcommand,
                serverEntry,
                protocol,
                timeoutMs,
                json: rest.includes('--json'),
            },
        };
    }

    if (subcommand === 'call') {
        const name = rest[0];
        if (name === undefined || name === '' || name.startsWith('--')) {
            return usageError('call requires a tool name.');
        }
        let json = false;
        const positional: string[] = [];
        for (const token of rest.slice(1)) {
            if (token === '--json') {
                json = true;
            } else if (token.startsWith('--')) {
                return usageError(`Unknown option for call: ${token}`);
            } else {
                positional.push(token);
            }
        }
        if (positional.length > 1) {
            return usageError('call accepts at most one JSON arguments argument.');
        }
        const argToken = positional[0];
        const argsSource: 'inline' | 'stdin' = argToken === undefined || argToken === '-' ? 'stdin' : 'inline';
        return {
            ok: true,
            options: {
                subcommand: 'call',
                serverEntry,
                protocol,
                timeoutMs,
                json,
                toolName: name,
                argsSource,
                inlineArgs: argsSource === 'inline' ? argToken : undefined,
            },
        };
    }

    return usageError(`Unknown subcommand: ${subcommand}`);
}

/** Parse `call` arguments text into a JSON object. */
export function parseCallArguments(
    raw: string,
    allowEmpty: boolean
): { ok: true; args: Record<string, unknown> } | { ok: false; message: string } {
    const text = raw.trim();
    if (text === '') {
        if (allowEmpty) return { ok: true, args: {} };
        return { ok: false, message: 'Tool arguments must be a JSON object.' };
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch {
        return { ok: false, message: 'Tool arguments were not valid JSON.' };
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        return { ok: false, message: 'Tool arguments must be a JSON object.' };
    }
    return { ok: true, args: parsed as Record<string, unknown> };
}

/** Secret env values to redact from forwarded server stderr (contract §6.4). */
export function collectSecretValues(env: NodeJS.ProcessEnv): string[] {
    const secretKey = /(PASSWORD|SECRET|TOKEN|KEY)$/i;
    const values: string[] = [];
    for (const [key, value] of Object.entries(env)) {
        if (!secretKey.test(key)) continue;
        if (typeof value !== 'string' || value.length < 4) continue;
        values.push(value);
    }
    return values;
}

export function redactForwardedStderr(line: string, secretValues: string[]): string {
    return `[server] ${redactSecrets(line, secretValues)}`;
}

export interface ScheduledRequest {
    id?: number;
    expectResponse: boolean;
    payload: Record<string, unknown>;
}

function meta2026(): Record<string, unknown> {
    return {
        'io.modelcontextprotocol/protocolVersion': PROTOCOL_2026,
        'io.modelcontextprotocol/clientCapabilities': {},
    };
}

export function buildInitializeRequest(id = 1): ScheduledRequest {
    return {
        id,
        expectResponse: true,
        payload: {
            jsonrpc: '2.0',
            id,
            method: 'initialize',
            params: {
                protocolVersion: LEGACY_PROTOCOL_VERSION,
                capabilities: {},
                clientInfo: { ...CLIENT_INFO },
            },
        },
    };
}

export function buildInitializedNotification(): ScheduledRequest {
    return {
        expectResponse: false,
        payload: { jsonrpc: '2.0', method: 'notifications/initialized' },
    };
}

export function buildToolsListRequest(id: number, protocol: BridgeProtocol): ScheduledRequest {
    const params = protocol === '2026-07-28' ? { _meta: meta2026() } : {};
    return {
        id,
        expectResponse: true,
        payload: { jsonrpc: '2.0', id, method: 'tools/list', params },
    };
}

/** Frozen request ID schedule for `tools` (contract §9.2). */
export function buildToolsRequests(protocol: BridgeProtocol): ScheduledRequest[] {
    if (protocol === '2026-07-28') {
        return [
            {
                id: 1,
                expectResponse: true,
                payload: { jsonrpc: '2.0', id: 1, method: 'server/discover' },
            },
            buildToolsListRequest(2, protocol),
        ];
    }
    return [buildInitializeRequest(1), buildInitializedNotification(), buildToolsListRequest(2, protocol)];
}

/** Frozen request ID schedule for `call` (contract §9.2). */
export function buildCallRequests(
    protocol: BridgeProtocol,
    toolName: string,
    args: Record<string, unknown>
): ScheduledRequest[] {
    if (protocol === '2026-07-28') {
        return [
            {
                id: 1,
                expectResponse: true,
                payload: {
                    jsonrpc: '2.0',
                    id: 1,
                    method: 'tools/call',
                    params: { name: toolName, arguments: args, _meta: meta2026() },
                },
            },
        ];
    }
    return [
        buildInitializeRequest(1),
        buildInitializedNotification(),
        {
            id: 2,
            expectResponse: true,
            payload: {
                jsonrpc: '2.0',
                id: 2,
                method: 'tools/call',
                params: { name: toolName, arguments: args },
            },
        },
    ];
}

function pickEnv(env: NodeJS.ProcessEnv, key: string): string {
    const value = env[key];
    return typeof value === 'string' ? value.trim() : '';
}

/** Build the paste-ready `mcpServers` config without copying secret values. */
export function buildConfigOutput(repoRoot: string, env: NodeJS.ProcessEnv): {
    mcpServers: {
        luminila: {
            command: string;
            args: string[];
            env: Record<string, string>;
        };
    };
} {
    const pbUrl =
        pickEnv(env, 'PB_URL') ||
        pickEnv(env, 'NEXT_PUBLIC_POCKETBASE_URL') ||
        DEFAULT_PB_URL;
    const accountEmail =
        pickEnv(env, 'ACCOUNT_EMAIL') ||
        pickEnv(env, 'NEXT_PUBLIC_ACCOUNT_EMAIL') ||
        PLACEHOLDER_ACCOUNT_EMAIL;
    return {
        mcpServers: {
            luminila: {
                command: 'node',
                args: [path.join(repoRoot, 'mcp', 'launcher.mjs')],
                env: {
                    PB_URL: pbUrl,
                    ACCOUNT_EMAIL: accountEmail,
                    POCKETBASE_SUPERUSER_EMAIL: PLACEHOLDER_SUPERUSER_EMAIL,
                    POCKETBASE_SUPERUSER_PASSWORD: PLACEHOLDER_SUPERUSER_PASSWORD,
                    LUMINILA_MCP_PROFILE: 'analyst',
                    LUMINILA_MCP_ENABLE_WRITES: '0',
                    LUMINILA_MCP_ACTOR: 'mcp-client',
                },
            },
        },
    };
}

export interface JsonRpcErrorInfo {
    code: number;
    message: string;
    data?: unknown;
}

export interface JsonRpcResponseMessage {
    jsonrpc?: string;
    id?: unknown;
    result?: unknown;
    error?: JsonRpcErrorInfo;
}

export type BridgeFailureCode = 'BRIDGE_SPAWN_ERROR' | 'BRIDGE_TIMEOUT' | 'BRIDGE_SERVER_EXIT';

/** Internal bridge failure mapped to an exit-2 error envelope. */
export class BridgeFailure extends Error {
    readonly code: BridgeFailureCode;

    constructor(code: BridgeFailureCode, message: string) {
        super(message);
        this.name = 'BridgeFailure';
        this.code = code;
    }
}

export interface ExchangeOptions {
    serverEntry: string;
    repoRoot: string;
    timeoutMs: number;
    requests: ScheduledRequest[];
    env: NodeJS.ProcessEnv;
    onServerStderr?: (line: string) => void;
}

export interface ExchangeOutcome {
    responses: Map<number, JsonRpcResponseMessage>;
    ordered: Array<{ id: number; response: JsonRpcResponseMessage }>;
}

function killProcessTree(child: ChildProcess): void {
    const pid = child.pid;
    if (pid !== undefined) {
        if (process.platform === 'win32') {
            try {
                spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], {
                    stdio: 'ignore',
                    windowsHide: true,
                });
            } catch {
                // Fall through to the direct kill attempt below.
            }
        } else {
            try {
                process.kill(-pid, 'SIGKILL');
            } catch {
                // Fall through to the direct kill attempt below.
            }
        }
    }
    try {
        child.kill('SIGKILL');
    } catch {
        // Already gone.
    }
}

/**
 * Spawn the MCP server and run the scheduled requests sequentially. A single
 * timeout covers spawn through final response. Server stderr is forwarded line
 * by line to `onServerStderr`; stdout must contain newline-delimited JSON only.
 */
export function runExchange(options: ExchangeOptions): Promise<ExchangeOutcome> {
    return new Promise((resolve, reject) => {
        const { serverEntry, repoRoot, timeoutMs, requests, env, onServerStderr } = options;
        let settled = false;
        let completed = false;
        let currentIndex = -1;
        let currentExpectedId: number | null = null;
        const responses = new Map<number, JsonRpcResponseMessage>();
        const ordered: Array<{ id: number; response: JsonRpcResponseMessage }> = [];
        const stdoutChunks: Buffer[] = [];
        let stdoutPendingBytes = 0;
        let stderrRemainder = '';
        const timers: Array<ReturnType<typeof setTimeout>> = [];

        let child: ChildProcess;
        try {
            child = spawn(process.execPath, [serverEntry], {
                cwd: repoRoot,
                env,
                stdio: ['pipe', 'pipe', 'pipe'],
                shell: false,
                windowsHide: true,
                detached: process.platform !== 'win32',
            });
        } catch (error) {
            reject(
                new BridgeFailure(
                    'BRIDGE_SPAWN_ERROR',
                    error instanceof Error ? error.message : 'Failed to spawn the MCP server.'
                )
            );
            return;
        }

        const cleanupChild = () => {
            try {
                child.stdin?.destroy();
            } catch {
                // ignore
            }
            try {
                child.stdout?.destroy();
            } catch {
                // ignore
            }
            try {
                child.stderr?.destroy();
            } catch {
                // ignore
            }
        };

        const clearTimers = () => {
            while (timers.length > 0) {
                const timer = timers.pop();
                if (timer !== undefined) clearTimeout(timer);
            }
        };

        const fail = (failure: BridgeFailure) => {
            if (settled) return;
            settled = true;
            clearTimers();
            killProcessTree(child);
            cleanupChild();
            reject(failure);
        };

        const succeed = () => {
            if (settled) return;
            settled = true;
            clearTimers();
            resolve({ responses, ordered });
        };

        const finishGracefully = () => {
            if (completed) return;
            completed = true;
            clearTimers();
            try {
                child.stdin?.end();
            } catch {
                // ignore
            }
            if (child.exitCode !== null || child.signalCode !== null) {
                cleanupChild();
                succeed();
                return;
            }
            const grace = setTimeout(() => {
                if (settled) return;
                killProcessTree(child);
                cleanupChild();
                succeed();
            }, 1500);
            grace.unref();
            timers.push(grace);
        };

        const writeScheduled = (index: number) => {
            const item = requests[index];
            if (!item) return;
            currentIndex = index;
            currentExpectedId = item.expectResponse && typeof item.id === 'number' ? item.id : null;
            try {
                child.stdin?.write(`${JSON.stringify(item.payload)}\n`);
            } catch {
                fail(new BridgeFailure('BRIDGE_SERVER_EXIT', SERVER_EXIT_MESSAGE));
            }
        };

        const handleResponse = (response: JsonRpcResponseMessage) => {
            if (completed) return;
            if (currentExpectedId === null) return;
            if (response.id !== currentExpectedId) return;
            const id = currentExpectedId;
            responses.set(id, response);
            ordered.push({ id, response });
            if (response.error !== undefined) {
                finishGracefully();
                return;
            }
            let next = currentIndex + 1;
            while (next < requests.length && !requests[next].expectResponse) {
                try {
                    child.stdin?.write(`${JSON.stringify(requests[next].payload)}\n`);
                } catch {
                    // A closed stdin is surfaced through the child exit handler.
                }
                next += 1;
            }
            if (next >= requests.length) {
                finishGracefully();
                return;
            }
            writeScheduled(next);
        };

        const handleStdoutLine = (rawLine: string) => {
            const line = rawLine.replace(/\r$/, '');
            if (line.trim() === '') return;
            let parsed: unknown;
            try {
                parsed = JSON.parse(line);
            } catch {
                fail(new BridgeFailure('BRIDGE_SERVER_EXIT', SERVER_EXIT_MESSAGE));
                return;
            }
            if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
                fail(new BridgeFailure('BRIDGE_SERVER_EXIT', SERVER_EXIT_MESSAGE));
                return;
            }
            handleResponse(parsed as JsonRpcResponseMessage);
        };

        // A single trailing CR right before the LF is a CRLF terminator, not
        // line content; exclude it from the 4 MiB content cap in both the
        // completed-line and pending-chunk checks. A pending chunk ending in
        // CR is held until the next byte arrives: LF completes the CRLF line,
        // any other byte makes the CR (and the over-cap total) content.
        const lineContentLength = (buffer: Buffer): number =>
            buffer.length > 0 && buffer[buffer.length - 1] === 0x0d
                ? buffer.length - 1
                : buffer.length;

        const onStdoutData = (chunk: Buffer) => {
            if (settled) return;
            let start = 0;
            for (let i = 0; i < chunk.length; i += 1) {
                if (chunk[i] !== 0x0a) continue;
                const piece = chunk.subarray(start, i);
                let lineBuffer: Buffer;
                if (stdoutChunks.length > 0) {
                    stdoutChunks.push(piece);
                    lineBuffer = Buffer.concat(stdoutChunks);
                    stdoutChunks.length = 0;
                    stdoutPendingBytes = 0;
                } else {
                    lineBuffer = piece;
                }
                if (lineContentLength(lineBuffer) > MAX_RESPONSE_LINE_BYTES) {
                    fail(new BridgeFailure('BRIDGE_SERVER_EXIT', SERVER_EXIT_MESSAGE));
                    return;
                }
                handleStdoutLine(lineBuffer.toString('utf8'));
                start = i + 1;
                if (settled) return;
            }
            if (start < chunk.length) {
                const rest = chunk.subarray(start);
                stdoutChunks.push(rest);
                stdoutPendingBytes += rest.length;
                const effectivePending = stdoutPendingBytes - rest.length + lineContentLength(rest);
                if (effectivePending > MAX_RESPONSE_LINE_BYTES) {
                    fail(new BridgeFailure('BRIDGE_SERVER_EXIT', SERVER_EXIT_MESSAGE));
                }
            }
        };

        const emitStderrLine = (line: string) => {
            if (line === '') return;
            if (onServerStderr) onServerStderr(line);
        };

        const onStderrData = (chunk: Buffer) => {
            stderrRemainder += chunk.toString('utf8');
            let newline = stderrRemainder.indexOf('\n');
            while (newline !== -1) {
                const line = stderrRemainder.slice(0, newline).replace(/\r$/, '');
                stderrRemainder = stderrRemainder.slice(newline + 1);
                emitStderrLine(line);
                newline = stderrRemainder.indexOf('\n');
            }
        };

        const flushStderr = () => {
            const rest = stderrRemainder.replace(/\r$/, '');
            stderrRemainder = '';
            emitStderrLine(rest);
        };

        const deadline = setTimeout(() => {
            fail(new BridgeFailure('BRIDGE_TIMEOUT', TIMEOUT_MESSAGE));
        }, timeoutMs);
        deadline.unref();
        timers.push(deadline);

        child.on('error', (error: NodeJS.ErrnoException) => {
            fail(
                new BridgeFailure(
                    'BRIDGE_SPAWN_ERROR',
                    error?.message || 'Failed to spawn the MCP server.'
                )
            );
        });
        child.stdout?.on('data', onStdoutData);
        child.stderr?.on('data', onStderrData);
        child.stdin?.on('error', () => {
            // EPIPE is expected when the server exits early; the close handler reports it.
        });
        child.on('close', () => {
            flushStderr();
            if (settled) return;
            if (completed) {
                succeed();
                return;
            }
            fail(new BridgeFailure('BRIDGE_SERVER_EXIT', SERVER_EXIT_MESSAGE));
        });

        if (requests.length === 0) {
            finishGracefully();
            return;
        }
        writeScheduled(0);
    });
}
