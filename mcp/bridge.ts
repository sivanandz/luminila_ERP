/**
 * CLI bridge for the Luminila MCP server.
 *
 * Subcommands: `tools [--json]`, `call <name> [jsonArgs|-] [--json]` and
 * `config [--json]`. Runs under `node --import tsx` (normally via
 * `mcp/bridge.mjs`). Stdout carries only the final JSON/table output; server
 * stderr is forwarded to bridge stderr prefixed `[server] ` with secrets
 * redacted (contract §9.2).
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
    BridgeFailure,
    SERVER_EXIT_MESSAGE,
    TIMEOUT_MESSAGE,
    buildCallRequests,
    buildConfigOutput,
    buildToolsRequests,
    collectSecretValues,
    parseBridgeArgs,
    parseCallArguments,
    redactForwardedStderr,
    runExchange,
} from './bridge-lib';
import type {
    BridgeOptions,
    ExchangeOutcome,
    JsonRpcErrorInfo,
    JsonRpcResponseMessage,
    ScheduledRequest,
} from './bridge-lib';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SECRET_VALUES = collectSecretValues(process.env);

function writeJsonLine(value: unknown): void {
    process.stdout.write(`${JSON.stringify(value)}\n`);
}

function forwardServerStderr(line: string): void {
    process.stderr.write(`${redactForwardedStderr(line, SECRET_VALUES)}\n`);
}

function errorEnvelope(
    toolName: string | undefined,
    code: string,
    message: string
): Record<string, unknown> {
    const envelope: Record<string, unknown> = { ok: false };
    if (toolName !== undefined) envelope.tool = toolName;
    envelope.error = { code, message };
    return envelope;
}

function jsonRpcErrorObject(error: JsonRpcErrorInfo): Record<string, unknown> {
    const output: Record<string, unknown> = {
        code: 'JSON_RPC_ERROR',
        rpcCode: error.code,
        message: error.message,
    };
    if (error.data !== undefined) output.data = error.data;
    return output;
}

function findRpcError(
    requests: ScheduledRequest[],
    outcome: ExchangeOutcome
): JsonRpcErrorInfo | undefined {
    for (const request of requests) {
        if (!request.expectResponse || typeof request.id !== 'number') continue;
        const response = outcome.responses.get(request.id);
        if (response && response.error !== undefined) return response.error;
    }
    return undefined;
}

function resolveProtocolVersion(options: BridgeOptions, outcome: ExchangeOutcome): string {
    const handshake = outcome.responses.get(1);
    const result =
        handshake && typeof handshake.result === 'object' && handshake.result !== null
            ? (handshake.result as Record<string, unknown>)
            : undefined;
    if (result && typeof result.protocolVersion === 'string') return result.protocolVersion;
    return options.protocol === '2026-07-28' ? '2026-07-28' : '2025-11-25';
}

function firstTextContent(content: unknown[]): string {
    for (const item of content) {
        if (typeof item !== 'object' || item === null) continue;
        const record = item as Record<string, unknown>;
        if (record.type === 'text' && typeof record.text === 'string') return record.text;
    }
    return '';
}

function handleExchangeFailure(error: unknown, toolName: string | undefined): number {
    if (error instanceof BridgeFailure) {
        const message =
            error.code === 'BRIDGE_TIMEOUT'
                ? TIMEOUT_MESSAGE
                : error.code === 'BRIDGE_SERVER_EXIT'
                  ? SERVER_EXIT_MESSAGE
                  : error.message;
        writeJsonLine(errorEnvelope(toolName, error.code, message));
        return 2;
    }
    writeJsonLine(errorEnvelope(toolName, 'BRIDGE_SERVER_EXIT', SERVER_EXIT_MESSAGE));
    return 2;
}

function runConfig(_options: BridgeOptions): number {
    writeJsonLine(buildConfigOutput(REPO_ROOT, process.env));
    return 0;
}

async function runTools(options: BridgeOptions): Promise<number> {
    const requests = buildToolsRequests(options.protocol);
    let outcome: ExchangeOutcome;
    try {
        outcome = await runExchange({
            serverEntry: options.serverEntry,
            repoRoot: REPO_ROOT,
            timeoutMs: options.timeoutMs,
            requests,
            env: process.env,
            onServerStderr: forwardServerStderr,
        });
    } catch (error) {
        return handleExchangeFailure(error, undefined);
    }

    const rpcError = findRpcError(requests, outcome);
    if (rpcError) {
        writeJsonLine({ ok: false, error: jsonRpcErrorObject(rpcError) });
        return 1;
    }

    const protocolVersion = resolveProtocolVersion(options, outcome);
    const lastRequest = requests[requests.length - 1];
    const listResponse = outcome.responses.get(lastRequest.id as number);
    const result = listResponse?.result;
    const resultRecord =
        typeof result === 'object' && result !== null && !Array.isArray(result)
            ? (result as Record<string, unknown>)
            : undefined;
    const tools = resultRecord && Array.isArray(resultRecord.tools) ? (resultRecord.tools as unknown[]) : undefined;
    if (!tools) {
        writeJsonLine(
            errorEnvelope(undefined, 'BRIDGE_SERVER_EXIT', 'The MCP server returned an unexpected response.')
        );
        return 2;
    }

    if (options.json) {
        writeJsonLine({ ok: true, protocolVersion, tools });
        return 0;
    }

    for (const tool of tools) {
        const record =
            typeof tool === 'object' && tool !== null ? (tool as Record<string, unknown>) : {};
        const name = typeof record.name === 'string' ? record.name : '';
        const title = typeof record.title === 'string' ? record.title : name;
        process.stdout.write(`${name}\t${title}\n`);
    }
    return 0;
}

function readAllStdin(): Promise<string> {
    return new Promise((resolve, reject) => {
        let text = '';
        process.stdin.setEncoding('utf8');
        process.stdin.on('data', (chunk: string) => {
            text += chunk;
        });
        process.stdin.on('end', () => resolve(text));
        process.stdin.on('error', (error) => reject(error));
    });
}

async function resolveCallArguments(
    options: BridgeOptions,
    toolName: string
): Promise<{ ok: true; args: Record<string, unknown> } | { ok: false; exitCode: number }> {
    if (options.argsSource === 'inline') {
        const parsed = parseCallArguments(options.inlineArgs ?? '', false);
        if (!parsed.ok) {
            writeJsonLine(errorEnvelope(toolName, 'BRIDGE_BAD_ARGS', parsed.message));
            return { ok: false, exitCode: 2 };
        }
        return { ok: true, args: parsed.args };
    }
    let raw: string;
    try {
        raw = await readAllStdin();
    } catch {
        writeJsonLine(
            errorEnvelope(toolName, 'BRIDGE_BAD_ARGS', 'Could not read tool arguments from standard input.')
        );
        return { ok: false, exitCode: 2 };
    }
    const parsed = parseCallArguments(raw, true);
    if (!parsed.ok) {
        writeJsonLine(errorEnvelope(toolName, 'BRIDGE_BAD_ARGS', parsed.message));
        return { ok: false, exitCode: 2 };
    }
    return { ok: true, args: parsed.args };
}

async function runCall(options: BridgeOptions): Promise<number> {
    const toolName = options.toolName;
    if (!toolName) {
        writeJsonLine(errorEnvelope(undefined, 'BRIDGE_USAGE', 'call requires a tool name.'));
        return 2;
    }
    const parsedArgs = await resolveCallArguments(options, toolName);
    if (!parsedArgs.ok) return parsedArgs.exitCode;

    const requests = buildCallRequests(options.protocol, toolName, parsedArgs.args);
    let outcome: ExchangeOutcome;
    try {
        outcome = await runExchange({
            serverEntry: options.serverEntry,
            repoRoot: REPO_ROOT,
            timeoutMs: options.timeoutMs,
            requests,
            env: process.env,
            onServerStderr: forwardServerStderr,
        });
    } catch (error) {
        return handleExchangeFailure(error, toolName);
    }

    const rpcError = findRpcError(requests, outcome);
    if (rpcError) {
        writeJsonLine({ ok: false, tool: toolName, error: jsonRpcErrorObject(rpcError) });
        return 1;
    }

    const protocolVersion = resolveProtocolVersion(options, outcome);
    const lastRequest = requests[requests.length - 1];
    const finalResponse: JsonRpcResponseMessage | undefined = outcome.responses.get(lastRequest.id as number);
    const result = finalResponse?.result;
    if (typeof result !== 'object' || result === null || Array.isArray(result)) {
        writeJsonLine(
            errorEnvelope(toolName, 'BRIDGE_SERVER_EXIT', 'The MCP server returned an unexpected response.')
        );
        return 2;
    }
    const resultRecord = result as Record<string, unknown>;
    const content = Array.isArray(resultRecord.content) ? (resultRecord.content as unknown[]) : [];

    if (resultRecord.isError === true) {
        writeJsonLine({
            ok: false,
            tool: toolName,
            protocolVersion,
            isError: true,
            content,
            error: { code: 'TOOL_ERROR', message: firstTextContent(content) },
        });
        return 1;
    }

    const success: Record<string, unknown> = {
        ok: true,
        tool: toolName,
        protocolVersion,
        content,
    };
    if (
        Object.prototype.hasOwnProperty.call(resultRecord, 'structuredContent') &&
        resultRecord.structuredContent !== undefined
    ) {
        success.structuredContent = resultRecord.structuredContent;
    }
    writeJsonLine(success);
    return 0;
}

async function main(): Promise<number> {
    const parsed = parseBridgeArgs(process.argv.slice(2), REPO_ROOT);
    if (!parsed.ok) {
        writeJsonLine({
            ok: false,
            error: { code: parsed.code, message: parsed.message },
            usage:
                'node mcp/bridge.mjs [--server <entry>] [--protocol legacy|2026-07-28] [--timeout-ms <n>] <tools|call|config> [args]',
        });
        return 2;
    }
    const options = parsed.options;
    if (options.subcommand === 'config') return runConfig(options);
    if (options.subcommand === 'tools') return runTools(options);
    return runCall(options);
}

main()
    .then((code) => {
        process.exitCode = code;
        const failsafe = setTimeout(() => process.exit(code), 1500);
        failsafe.unref();
    })
    .catch(() => {
        try {
            writeJsonLine(
                errorEnvelope(undefined, 'BRIDGE_SERVER_EXIT', 'The MCP bridge failed unexpectedly.')
            );
        } catch {
            // stdout already closed
        }
        process.exitCode = 2;
        const failsafe = setTimeout(() => process.exit(2), 1500);
        failsafe.unref();
    });
