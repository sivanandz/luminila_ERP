/**
 * Runtime helpers for the Luminila MCP server.
 *
 * Catalog/descriptor construction, tool-call validation and the backend
 * adapter that lazily connects to PocketBase per `tools/call`. No PocketBase
 * I/O happens at import time or at server startup. All per-version protocol
 * projection stays in `mcp/protocol.ts`; descriptors here are always full.
 */

import { z } from 'zod';
import { getHarnessProfile } from '../src/lib/ai/harness';
import { MAX_TOOL_ARGUMENT_CHARS, MAX_TOOL_RESULT_CHARS, capText, redactSecrets } from '../src/lib/ai/guardrails';
import { createToolRuntime, toolsForProfile } from '../src/lib/ai/tools/registry';
import type { AiTool, AiToolContext } from '../src/lib/ai/tools/registry';
import type { AiToolExecution } from '../src/lib/ai/types';
import type PocketBase from 'pocketbase';
import type { McpConfig } from './config';
import type { McpBackend, McpToolDescriptor, RpcErrorObject, ToolCallOutcome } from './protocol';

export const MAX_STRUCTURED_CONTENT_CHARS = 60_000;
export const BACKEND_UNAVAILABLE_TEXT =
    'The data store is unavailable. Check the MCP server configuration and try again.';
export const TOOL_FAILED_TEXT = 'Tool execution failed.';

interface TenantClientLike {
    authStore: { isValid: boolean };
    collection: (...args: unknown[]) => unknown;
}

interface BackendDeps {
    createClient?: (accountEmail: string, env: NodeJS.ProcessEnv) => Promise<TenantClientLike>;
    env?: NodeJS.ProcessEnv;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

export function selectVisibleTools(profileId: 'analyst' | 'operator', writesEnabled: boolean): AiTool[] {
    const profile = getHarnessProfile(profileId);
    const allowWrites = profile.allowWrites === true && writesEnabled === true;
    return toolsForProfile(profile).filter((tool) => tool.kind === 'read' || allowWrites);
}

function baseSchemaFor(tool: AiTool): Record<string, unknown> {
    return z.toJSONSchema(tool.input) as Record<string, unknown>;
}

function buildInputSchema(tool: AiTool): Record<string, unknown> {
    const base = baseSchemaFor(tool);
    if (tool.kind !== 'write') return base;
    const properties = {
        ...((base.properties as Record<string, unknown> | undefined) ?? {}),
        confirm: {
            type: 'boolean',
            const: true,
            description: 'Must be true to confirm this write.',
        },
    };
    const required = Array.isArray(base.required) ? [...(base.required as unknown[])] : [];
    if (!required.includes('confirm')) required.push('confirm');
    return { ...base, properties, required };
}

function buildAnnotations(tool: AiTool): McpToolDescriptor['annotations'] {
    if (tool.kind === 'read') {
        return {
            title: tool.title,
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false,
        };
    }
    if (tool.name === 'add_order_note') {
        return {
            title: tool.title,
            readOnlyHint: false,
            destructiveHint: false,
            idempotentHint: false,
            openWorldHint: false,
        };
    }
    return {
        title: tool.title,
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
    };
}

export function listToolDescriptors(profileId: 'analyst' | 'operator', writesEnabled: boolean): McpToolDescriptor[] {
    return selectVisibleTools(profileId, writesEnabled).map((tool) => ({
        name: tool.name,
        title: tool.title,
        description: tool.description,
        inputSchema: buildInputSchema(tool),
        annotations: buildAnnotations(tool),
    }));
}

function rpcError(code: number, message: string, data: Record<string, unknown>): RpcErrorObject {
    return { code, message, data };
}

export type ValidateToolCallResult =
    | { ok: true; toolName: string; cleanArgs: Record<string, unknown> }
    | { ok: false; error: RpcErrorObject };

/**
 * Validate one `tools/call` argument object in the frozen order (contract
 * §5.5): name -> visibility -> args object -> allowed keys -> confirm gate ->
 * strip confirm -> size cap -> zod schema. Rejected calls never execute.
 */
export function validateToolCall(name: unknown, args: unknown, config: McpConfig): ValidateToolCallResult {
    if (typeof name !== 'string' || name.length === 0) {
        return { ok: false, error: rpcError(-32602, 'Invalid params.', { code: 'INVALID_TOOL_NAME' }) };
    }
    const tools = selectVisibleTools(config.profile, config.writesEnabled);
    const tool = tools.find((candidate) => candidate.name === name);
    if (!tool) {
        return { ok: false, error: rpcError(-32602, 'Tool is not available.', { code: 'TOOL_NOT_AVAILABLE' }) };
    }
    const rawArgs = args === undefined ? {} : args;
    if (!isPlainObject(rawArgs)) {
        return { ok: false, error: rpcError(-32602, 'Invalid params.', { code: 'INVALID_PARAMS' }) };
    }

    const baseSchema = baseSchemaFor(tool);
    const baseProperties = isPlainObject(baseSchema.properties)
        ? Object.keys(baseSchema.properties as Record<string, unknown>)
        : [];
    const allowed = new Set<string>(baseProperties);
    if (tool.kind === 'write') allowed.add('confirm');

    for (const key of Object.keys(rawArgs)) {
        if (!allowed.has(key)) {
            return {
                ok: false,
                error: rpcError(-32602, 'Invalid arguments.', { code: 'UNKNOWN_ARGUMENT', field: key }),
            };
        }
    }

    if (tool.kind === 'write' && rawArgs.confirm !== true) {
        return {
            ok: false,
            error: rpcError(-32602, 'Write tools require confirm: true.', { code: 'CONFIRM_REQUIRED' }),
        };
    }

    const cleanArgs: Record<string, unknown> = { ...rawArgs };
    if (tool.kind === 'write') delete cleanArgs.confirm;

    let rawLength: number;
    try {
        rawLength = JSON.stringify(cleanArgs).length;
    } catch {
        return {
            ok: false,
            error: rpcError(-32602, 'Invalid arguments.', {
                code: 'INVALID_ARGUMENTS',
                issues: [{ path: 'arguments', message: 'Arguments are not serializable.' }],
            }),
        };
    }
    if (rawLength > MAX_TOOL_ARGUMENT_CHARS) {
        return {
            ok: false,
            error: rpcError(-32602, 'Tool arguments are too large.', {
                code: 'ARGUMENTS_TOO_LARGE',
                maxChars: MAX_TOOL_ARGUMENT_CHARS,
            }),
        };
    }

    const parsed = tool.input.safeParse(cleanArgs);
    if (!parsed.success) {
        const issues = parsed.error.issues.slice(0, 5).map((issue) => ({
            path: issue.path.map((part) => String(part)).join('.'),
            message: issue.message,
        }));
        return {
            ok: false,
            error: rpcError(-32602, 'Invalid arguments.', { code: 'INVALID_ARGUMENTS', issues }),
        };
    }

    return { ok: true, toolName: tool.name, cleanArgs };
}

const DROP = Symbol('dropped');

function cloneSanitized(value: unknown, secrets: string[], ancestors: WeakSet<object>): unknown {
    if (value === null) return null;
    switch (typeof value) {
        case 'string':
            return redactSecrets(value, secrets);
        case 'number':
            return Number.isFinite(value) ? value : null;
        case 'boolean':
            return value;
        case 'undefined':
        case 'bigint':
        case 'function':
        case 'symbol':
            return DROP;
        default:
            break;
    }
    if (Array.isArray(value)) {
        if (ancestors.has(value)) throw new Error('Circular structure');
        ancestors.add(value);
        const out: unknown[] = [];
        for (const item of value) {
            const cloned = cloneSanitized(item, secrets, ancestors);
            out.push(cloned === DROP ? null : cloned);
        }
        ancestors.delete(value);
        return out;
    }
    if (!isPlainObject(value)) return DROP;
    if (ancestors.has(value)) throw new Error('Circular structure');
    ancestors.add(value);
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
        if (key === 'auditError') continue;
        const cloned = cloneSanitized(item, secrets, ancestors);
        if (cloned !== DROP) out[key] = cloned;
    }
    ancestors.delete(value);
    return out;
}

/**
 * Sanitize a tool execution for protocol output: redact secrets, drop
 * `auditError`, bound summary text and serialized structured content.
 */
export function sanitizeExecutionResult(
    execution: { summary: string; data?: unknown },
    secrets: string[]
): { text: string; structured?: { summary: string; data?: unknown }; isError: boolean } {
    const summarySource = typeof execution?.summary === 'string' ? execution.summary : String(execution?.summary ?? '');
    const safeSummary = capText(redactSecrets(summarySource, secrets), MAX_TOOL_RESULT_CHARS);
    if (execution?.data === undefined) {
        return { text: safeSummary, isError: false };
    }
    let clonedData: unknown;
    try {
        clonedData = cloneSanitized(execution.data, secrets, new WeakSet<object>());
    } catch {
        return { text: TOOL_FAILED_TEXT, isError: true };
    }
    if (clonedData === DROP || clonedData === undefined) {
        return { text: safeSummary, isError: false };
    }
    const structured = { summary: safeSummary, data: clonedData };
    let serialized: string;
    try {
        serialized = JSON.stringify(structured);
    } catch {
        return { text: TOOL_FAILED_TEXT, isError: true };
    }
    if (typeof serialized !== 'string' || serialized.length > MAX_STRUCTURED_CONTENT_CHARS) {
        const text = capText(`${safeSummary} [structured data omitted: too large]`, MAX_TOOL_RESULT_CHARS);
        return { text, isError: false };
    }
    return { text: safeSummary, structured, isError: false };
}

function backendUnavailableOutcome(): ToolCallOutcome {
    return { kind: 'result', text: BACKEND_UNAVAILABLE_TEXT, isError: true };
}

function toolFailedOutcome(): ToolCallOutcome {
    return { kind: 'result', text: TOOL_FAILED_TEXT, isError: true };
}

async function defaultCreateClient(_accountEmail: string, _env: NodeJS.ProcessEnv): Promise<TenantClientLike> {
    const pocketbaseModule = await import('../src/lib/pocketbase');
    const client = await pocketbaseModule.createTenantClient(_accountEmail);
    return client as unknown as TenantClientLike;
}

/**
 * Create the Luminila MCP backend. PocketBase is imported and a fresh tenant
 * client is created lazily inside each `tools/call`; startup does no I/O.
 */
export function createLuminilaBackend(config: McpConfig, deps?: BackendDeps): McpBackend {
    const env = deps?.env ?? process.env;
    const createClient = deps?.createClient ?? defaultCreateClient;

    return {
        listTools: () => listToolDescriptors(config.profile, config.writesEnabled),
        callTool: async (name: unknown, args: unknown): Promise<ToolCallOutcome> => {
            const validated = validateToolCall(name, args, config);
            if (!validated.ok) {
                return { kind: 'rpc-error', error: validated.error };
            }
            const tools = selectVisibleTools(config.profile, config.writesEnabled);
            const tool = tools.find((candidate) => candidate.name === validated.toolName);
            if (!tool) {
                return {
                    kind: 'rpc-error',
                    error: rpcError(-32602, 'Tool is not available.', { code: 'TOOL_NOT_AVAILABLE' }),
                };
            }

            let client: TenantClientLike;
            try {
                client = await createClient(config.accountEmail, env);
            } catch {
                return backendUnavailableOutcome();
            }
            if (!client || !client.authStore || client.authStore.isValid !== true) {
                return backendUnavailableOutcome();
            }

            const context: AiToolContext = {
                client: client as unknown as PocketBase,
                accountEmail: config.accountEmail,
                conversationId: 'mcp',
                sessionEmail: config.actor,
                userId: '',
                now: new Date(),
            };

            let execution: AiToolExecution;
            try {
                const runtime = createToolRuntime(tool, context);
                execution = await runtime.execute(validated.cleanArgs);
            } catch {
                return toolFailedOutcome();
            }
            return { kind: 'result', ...sanitizeExecutionResult(execution, config.secretValues) };
        },
    };
}
