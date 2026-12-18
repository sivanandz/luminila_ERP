/**
 * Luminila MCP server entrypoint (stdio transport).
 *
 * stdout carries protocol lines only; stderr carries diagnostics. Startup
 * resolves and validates configuration, scrubs console logging to stderr, and
 * performs no PocketBase I/O.
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { format } from 'node:util';
import { capText, redactSecrets } from '../src/lib/ai/guardrails';
import { McpConfigError, resolveMcpConfig, type McpConfig } from './config';
import { createMcpHandler, MAX_LINE_BYTES } from './protocol';

const SERVER_INFO = { name: 'luminila-mcp', version: '1.0.0' };

const MESSAGE_TOO_LARGE_LINE =
    '{"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":"Message too large.","data":{"code":"MESSAGE_TOO_LARGE","maxBytes":1048576}}}';

const INTERNAL_ERROR_LINE =
    '{"jsonrpc":"2.0","id":null,"error":{"code":-32603,"message":"Internal error.","data":{"code":"INTERNAL_ERROR"}}}';

export function setupConsoleScrub(config: McpConfig): void {
    const write = (level: string, args: unknown[]): void => {
        const formatted = format(...(args as [unknown, ...unknown[]]));
        if (formatted.startsWith('AI activity log could not be written:')) {
            process.stderr.write('[luminila-mcp] warning: audit write failed\n');
            return;
        }
        const safe = redactSecrets(capText(formatted, 500), config.secretValues);
        process.stderr.write(`[luminila-mcp] ${level}: ${safe}\n`);
    };
    console.log = (...args: unknown[]) => write('log', args);
    console.info = (...args: unknown[]) => write('info', args);
    console.warn = (...args: unknown[]) => write('warn', args);
    console.error = (...args: unknown[]) => write('error', args);
    // console.debug writes to stdout in Node; keep stdout protocol-only.
    console.debug = (...args: unknown[]) => write('debug', args);
}

type Handler = ReturnType<typeof createMcpHandler>;

function runStdioLoop(handler: Handler): Promise<number> {
    return new Promise<number>((resolve) => {
        let buffer: Buffer = Buffer.alloc(0);
        let discarding = false;
        let ended = false;
        const inflight = new Set<Promise<void>>();

        const writeLine = (line: string): void => {
            process.stdout.write(`${line}\n`);
        };

        const processLine = (lineBytes: Buffer): void => {
            let text = lineBytes.toString('utf8');
            if (text.endsWith('\r')) text = text.slice(0, -1);
            if (text.trim().length === 0) return;
            const pending: Promise<void> = Promise.resolve(handler.handleLine(text))
                .then((response) => {
                    if (typeof response === 'string') writeLine(response);
                })
                .catch(() => {
                    writeLine(INTERNAL_ERROR_LINE);
                })
                .finally(() => {
                    inflight.delete(pending);
                });
            inflight.add(pending);
        };

        const emitTooLarge = (): void => {
            writeLine(MESSAGE_TOO_LARGE_LINE);
        };

        const onData = (chunk: Buffer | string): void => {
            let data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            while (data.length > 0) {
                if (discarding) {
                    const nl = data.indexOf(0x0a);
                    if (nl === -1) {
                        data = data.subarray(data.length);
                        break;
                    }
                    data = data.subarray(nl + 1);
                    discarding = false;
                    continue;
                }
                const nl = data.indexOf(0x0a);
                if (nl !== -1) {
                    const linePart = data.subarray(0, nl);
                    data = data.subarray(nl + 1);
                    const combinedLen = buffer.length + linePart.length;
                    const lastByte =
                        linePart.length > 0
                            ? linePart[linePart.length - 1]
                            : buffer.length > 0
                              ? buffer[buffer.length - 1]
                              : -1;
                    const effectiveLen = combinedLen - (lastByte === 0x0d ? 1 : 0);
                    if (effectiveLen > MAX_LINE_BYTES) {
                        emitTooLarge();
                        buffer = Buffer.alloc(0);
                        continue;
                    }
                    const full = buffer.length > 0 ? Buffer.concat([buffer, linePart]) : linePart;
                    buffer = Buffer.alloc(0);
                    processLine(full);
                    continue;
                }
                // A trailing CR may be the first half of a CRLF split across
                // chunks; it is excluded from the cap and trimmed once LF or
                // EOF arrives (matching the complete-line and EOF paths).
                const combinedLen = buffer.length + data.length;
                const endsWithCr = data[data.length - 1] === 0x0d;
                const effectiveLen = combinedLen - (endsWithCr ? 1 : 0);
                if (effectiveLen > MAX_LINE_BYTES) {
                    emitTooLarge();
                    buffer = Buffer.alloc(0);
                    discarding = true;
                    data = data.subarray(data.length);
                    break;
                }
                buffer = buffer.length > 0 ? Buffer.concat([buffer, data]) : Buffer.from(data);
                data = data.subarray(data.length);
                break;
            }
        };

        const finish = (): void => {
            if (ended) return;
            ended = true;
            process.stdin.off('data', onData);
            if (!discarding && buffer.length > 0) {
                const remaining = buffer;
                buffer = Buffer.alloc(0);
                const effectiveLen = remaining.length - (remaining[remaining.length - 1] === 0x0d ? 1 : 0);
                if (effectiveLen > MAX_LINE_BYTES) {
                    emitTooLarge();
                } else {
                    processLine(remaining);
                }
            }
            void (async () => {
                while (inflight.size > 0) {
                    await Promise.allSettled([...inflight]);
                }
                await new Promise<void>((resolveFlush) => {
                    process.stdout.write('', () => resolveFlush());
                });
                resolve(0);
            })();
        };

        process.stdin.on('data', onData);
        process.stdin.on('end', finish);
        process.stdin.on('error', finish);
        process.stdin.resume();
    });
}

async function main(): Promise<void> {
    let config: McpConfig;
    try {
        config = resolveMcpConfig(process.env);
    } catch (error) {
        const code = error instanceof McpConfigError ? error.code : 'INVALID_CONFIG';
        process.stderr.write(`MCP_CONFIG_ERROR: ${code}\n`);
        process.exit(2);
    }

    setupConsoleScrub(config);

    process.on('SIGINT', () => process.exit(0));
    process.on('SIGTERM', () => process.exit(0));

    const { createLuminilaBackend } = await import('./runtime');
    const backend = createLuminilaBackend(config);
    const handler = createMcpHandler({
        backend,
        serverInfo: SERVER_INFO,
        timeoutMs: config.timeoutMs,
    });

    const code = await runStdioLoop(handler);
    // Prefer a clean natural exit (Node 26 can abort when process.exit races a
    // closing fetch/libuv handle on Windows); force only if lingering handles
    // keep the event loop alive.
    process.exitCode = code;
    const forceExit = setTimeout(() => process.exit(code), 250);
    forceExit.unref();
}

function isEntrypoint(): boolean {
    const entry = process.argv[1];
    if (!entry) return false;
    const selfPath = path.resolve(fileURLToPath(import.meta.url));
    const entryPath = path.resolve(entry);
    return process.platform === 'win32'
        ? selfPath.toLowerCase() === entryPath.toLowerCase()
        : selfPath === entryPath;
}

if (isEntrypoint()) {
    main().catch(() => {
        process.stderr.write('[luminila-mcp] error: fatal startup failure\n');
        process.exit(1);
    });
}