/**
 * Pure JSON-RPC / MCP protocol core.
 *
 * Owns line framing errors, method routing, version negotiation and all
 * per-version descriptor/result projection. Has no registry or PocketBase
 * imports; the backend supplies full descriptors and version-independent
 * tool outcomes. Timeout enforcement lives here because it bounds the
 * whole `tools/call` (authentication + handler).
 */

export const SUPPORTED_VERSIONS = ['2026-07-28', '2025-11-25', '2025-06-18', '2024-11-05'] as const;
export const PRIMARY_VERSION = '2026-07-28' as const;
export type EffectiveVersion = (typeof SUPPORTED_VERSIONS)[number];

/** Maximum inbound protocol line size in bytes (excluding the newline). */
export const MAX_LINE_BYTES = 1_048_576;

const META_VERSION_KEY = 'io.modelcontextprotocol/protocolVersion';
const META_CAPABILITIES_KEY = 'io.modelcontextprotocol/clientCapabilities';
const LEGACY_META_VERSION_KEY = 'protocolVersion';
const LEGACY_META_CAPABILITIES_KEY = 'clientCapabilities';
const TIMEOUT = Symbol('mcp-timeout');

const TOOL_TIMEOUT_TEXT = 'Tool execution timed out.';
const TOOL_FAILED_TEXT = 'Tool execution failed.';

export interface McpToolAnnotations {
    title: string;
    readOnlyHint: boolean;
    destructiveHint: boolean;
    idempotentHint: boolean;
    openWorldHint: boolean;
}

export interface McpToolDescriptor {
    name: string;
    title: string;
    description: string;
    inputSchema: Record<string, unknown>;
    annotations: McpToolAnnotations;
}

export type RpcErrorObject = {
    code: number;
    message: string;
    data: Record<string, unknown>;
};

export type ToolCallOutcome =
    | { kind: 'result'; text: string; structured?: { summary: string; data?: unknown }; isError: boolean }
    | { kind: 'rpc-error'; error: RpcErrorObject };

export interface McpBackend {
    listTools(): McpToolDescriptor[];
    callTool(name: unknown, args: unknown): Promise<ToolCallOutcome>;
}

export interface McpHandlerDeps {
    backend: McpBackend;
    serverInfo: { name: string; version: string };
    timeoutMs: number;
}

function parseError(): RpcErrorObject {
    return { code: -32700, message: 'Parse error.', data: { code: 'PARSE_ERROR' } };
}

function messageTooLargeError(): RpcErrorObject {
    return {
        code: -32600,
        message: 'Message too large.',
        data: { code: 'MESSAGE_TOO_LARGE', maxBytes: MAX_LINE_BYTES },
    };
}

function batchError(): RpcErrorObject {
    return { code: -32600, message: 'Invalid Request.', data: { code: 'BATCH_NOT_SUPPORTED' } };
}

function invalidRequestError(): RpcErrorObject {
    return { code: -32600, message: 'Invalid Request.', data: { code: 'INVALID_REQUEST' } };
}

function methodNotFoundError(): RpcErrorObject {
    return { code: -32601, message: 'Method not found.', data: { code: 'METHOD_NOT_FOUND' } };
}

function invalidParamsError(): RpcErrorObject {
    return { code: -32602, message: 'Invalid params.', data: { code: 'INVALID_PARAMS' } };
}

function missingVersionError(): RpcErrorObject {
    return {
        code: -32602,
        message: 'Protocol version metadata is required.',
        data: { code: 'MISSING_PROTOCOL_VERSION', supportedVersions: [...SUPPORTED_VERSIONS] },
    };
}

function unsupportedVersionError(): RpcErrorObject {
    return {
        code: -32602,
        message: 'Unsupported protocol version.',
        data: { code: 'UNSUPPORTED_PROTOCOL_VERSION', supportedVersions: [...SUPPORTED_VERSIONS] },
    };
}

function internalError(): RpcErrorObject {
    return { code: -32603, message: 'Internal error.', data: { code: 'INTERNAL_ERROR' } };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSupportedVersion(value: unknown): value is EffectiveVersion {
    return typeof value === 'string' && (SUPPORTED_VERSIONS as readonly string[]).includes(value);
}

function freshCapabilities(): { tools: { listChanged: false } } {
    return { tools: { listChanged: false } };
}

function respond(id: string | number | null, result: unknown): string {
    return JSON.stringify({ jsonrpc: '2.0', id, result });
}

function respondError(id: string | number | null, error: RpcErrorObject): string {
    return JSON.stringify({ jsonrpc: '2.0', id, error });
}

function projectDescriptor(tool: McpToolDescriptor, version: EffectiveVersion): Record<string, unknown> {
    const inputSchema = tool.inputSchema;
    if (version === '2024-11-05') {
        return {
            name: tool.name,
            description: tool.description,
            inputSchema,
        };
    }
    return {
        name: tool.name,
        title: tool.title,
        description: tool.description,
        inputSchema,
        annotations: {
            title: tool.annotations.title,
            readOnlyHint: tool.annotations.readOnlyHint,
            destructiveHint: tool.annotations.destructiveHint,
            idempotentHint: tool.annotations.idempotentHint,
            openWorldHint: tool.annotations.openWorldHint,
        },
    };
}

function projectResult(
    outcome: Extract<ToolCallOutcome, { kind: 'result' }>,
    version: EffectiveVersion
): Record<string, unknown> {
    const content = [{ type: 'text', text: outcome.text }];
    const isError = outcome.isError === true;
    const result: Record<string, unknown> = { content };
    if (!isError && version !== '2024-11-05' && outcome.structured !== undefined && outcome.structured.data !== undefined) {
        result.structuredContent = {
            summary: outcome.structured.summary,
            data: outcome.structured.data,
        };
    }
    result.isError = isError;
    if (version === '2026-07-28') {
        result.resultType = 'complete';
    }
    return result;
}

export function createMcpHandler(deps: McpHandlerDeps): {
    handleLine(line: string): Promise<string | null>;
} {
    let handshakeVersion: EffectiveVersion | null = null;

    async function processMessage(parsed: Record<string, unknown>): Promise<string | null> {
        const hasId = Object.prototype.hasOwnProperty.call(parsed, 'id');
        const rawId = parsed.id;
        const idValid = typeof rawId === 'string' || typeof rawId === 'number';
        const jsonrpcValid = parsed.jsonrpc === '2.0';
        const methodValid = typeof parsed.method === 'string' && parsed.method.length > 0;

        if (!hasId) {
            // Notifications and other id-less messages never execute side
            // effects and never produce output when structurally valid.
            if (jsonrpcValid && methodValid) return null;
            return respondError(null, invalidRequestError());
        }

        if (!idValid) {
            return respondError(null, invalidRequestError());
        }
        const id = rawId as string | number;

        if (!jsonrpcValid || !methodValid) {
            return respondError(id, invalidRequestError());
        }
        const method = parsed.method as string;

        if (method.startsWith('notifications/')) {
            return respondError(id, methodNotFoundError());
        }

        const knownMethod =
            method === 'server/discover' ||
            method === 'initialize' ||
            method === 'ping' ||
            method === 'tools/list' ||
            method === 'tools/call';
        if (!knownMethod) {
            return respondError(id, methodNotFoundError());
        }

        const hasParams = Object.prototype.hasOwnProperty.call(parsed, 'params');
        if (hasParams && !isPlainObject(parsed.params)) {
            return respondError(id, invalidParamsError());
        }
        const params: Record<string, unknown> = hasParams
            ? (parsed.params as Record<string, unknown>)
            : {};

        let metaVersionPresent = false;
        let metaVersionValue: unknown;
        if (Object.prototype.hasOwnProperty.call(params, '_meta')) {
            if (!isPlainObject(params._meta)) {
                return respondError(id, invalidParamsError());
            }
            const meta = params._meta;
            // Namespaced keys take precedence over the legacy plain names;
            // the legacy key is active only when the namespaced one is absent.
            if (Object.prototype.hasOwnProperty.call(meta, META_VERSION_KEY)) {
                metaVersionPresent = true;
                metaVersionValue = meta[META_VERSION_KEY];
            } else if (Object.prototype.hasOwnProperty.call(meta, LEGACY_META_VERSION_KEY)) {
                metaVersionPresent = true;
                metaVersionValue = meta[LEGACY_META_VERSION_KEY];
            }
            if (metaVersionPresent && typeof metaVersionValue !== 'string') {
                return respondError(id, invalidParamsError());
            }
            const hasNamespacedCapabilities = Object.prototype.hasOwnProperty.call(meta, META_CAPABILITIES_KEY);
            if (hasNamespacedCapabilities) {
                if (!isPlainObject(meta[META_CAPABILITIES_KEY])) {
                    return respondError(id, invalidParamsError());
                }
            } else if (Object.prototype.hasOwnProperty.call(meta, LEGACY_META_CAPABILITIES_KEY)) {
                if (!isPlainObject(meta[LEGACY_META_CAPABILITIES_KEY])) {
                    return respondError(id, invalidParamsError());
                }
            }
        }

        try {
            switch (method) {
                case 'server/discover': {
                    const result = {
                        protocolVersion: PRIMARY_VERSION,
                        supportedVersions: [...SUPPORTED_VERSIONS],
                        capabilities: freshCapabilities(),
                        serverInfo: { name: deps.serverInfo.name, version: deps.serverInfo.version },
                        resultType: 'complete',
                    };
                    return respond(id, result);
                }
                case 'initialize': {
                    const hasProtocolVersion = Object.prototype.hasOwnProperty.call(params, 'protocolVersion');
                    let selected: EffectiveVersion = PRIMARY_VERSION;
                    if (hasProtocolVersion) {
                        const requested = params.protocolVersion;
                        if (typeof requested !== 'string') {
                            return respondError(id, invalidParamsError());
                        }
                        if (isSupportedVersion(requested)) {
                            selected = requested;
                        }
                    }
                    handshakeVersion = selected;
                    const result: Record<string, unknown> = {
                        protocolVersion: selected,
                        capabilities: freshCapabilities(),
                        serverInfo: { name: deps.serverInfo.name, version: deps.serverInfo.version },
                    };
                    if (selected === PRIMARY_VERSION) {
                        result.resultType = 'complete';
                    }
                    return respond(id, result);
                }
                case 'ping': {
                    return respond(id, {});
                }
                case 'tools/list':
                case 'tools/call': {
                    let effective: EffectiveVersion;
                    if (metaVersionPresent) {
                        if (!isSupportedVersion(metaVersionValue)) {
                            return respondError(id, unsupportedVersionError());
                        }
                        effective = metaVersionValue;
                    } else if (handshakeVersion !== null) {
                        effective = handshakeVersion;
                    } else {
                        return respondError(id, missingVersionError());
                    }
                    // Client capabilities were validated as objects above
                    // (namespaced key active, legacy fallback); they are
                    // metadata only and never used for authorization.
                    if (method === 'tools/list') {
                        let loaded: unknown;
                        try {
                            loaded = await Promise.resolve(deps.backend.listTools() as unknown);
                        } catch {
                            return respondError(id, internalError());
                        }
                        if (!Array.isArray(loaded)) {
                            return respondError(id, internalError());
                        }
                        const tools = (loaded as McpToolDescriptor[]).map((tool) =>
                            projectDescriptor(tool, effective)
                        );
                        const result: Record<string, unknown> = { tools };
                        if (effective === PRIMARY_VERSION) {
                            result.resultType = 'complete';
                        }
                        return respond(id, result);
                    }

                    // tools/call
                    const name = params.name;
                    const args =
                        Object.prototype.hasOwnProperty.call(params, 'arguments') && params.arguments !== undefined
                            ? params.arguments
                            : {};
                    const started: Promise<ToolCallOutcome> = Promise.resolve().then(() =>
                        deps.backend.callTool(name, args)
                    );
                    // Suppress unhandled rejections when a timed-out call settles later.
                    started.catch(() => {});

                    let raced: ToolCallOutcome | typeof TIMEOUT;
                    let timer: ReturnType<typeof setTimeout> | undefined;
                    try {
                        const timeoutMs = Number.isFinite(deps.timeoutMs) ? Math.max(0, deps.timeoutMs) : 0;
                        const timeoutPromise = new Promise<typeof TIMEOUT>((resolve) => {
                            timer = setTimeout(() => resolve(TIMEOUT), timeoutMs);
                        });
                        raced = await Promise.race([started, timeoutPromise]);
                    } catch {
                        if (timer) clearTimeout(timer);
                        return respond(
                            id,
                            projectResult({ kind: 'result', text: TOOL_FAILED_TEXT, isError: true }, effective)
                        );
                    }
                    if (timer) clearTimeout(timer);

                    if (raced === TIMEOUT) {
                        return respond(
                            id,
                            projectResult({ kind: 'result', text: TOOL_TIMEOUT_TEXT, isError: true }, effective)
                        );
                    }
                    const outcome = raced;
                    if (!outcome || typeof outcome !== 'object') {
                        return respondError(id, internalError());
                    }
                    if (outcome.kind === 'rpc-error') {
                        return respondError(id, outcome.error);
                    }
                    if (outcome.kind === 'result') {
                        return respond(id, projectResult(outcome, effective));
                    }
                    return respondError(id, internalError());
                }
                default:
                    return respondError(id, methodNotFoundError());
            }
        } catch {
            return respondError(id, internalError());
        }
    }

    async function handleLine(line: string): Promise<string | null> {
        if (typeof line !== 'string') return null;
        let text = line;
        if (text.endsWith('\r')) text = text.slice(0, -1);
        if (Buffer.byteLength(text, 'utf8') > MAX_LINE_BYTES) {
            return respondError(null, messageTooLargeError());
        }
        if (text.trim().length === 0) return null;

        let parsed: unknown;
        try {
            parsed = JSON.parse(text);
        } catch {
            return respondError(null, parseError());
        }
        if (Array.isArray(parsed)) {
            return respondError(null, batchError());
        }
        if (!isPlainObject(parsed)) {
            return respondError(null, invalidRequestError());
        }
        return processMessage(parsed);
    }

    return { handleLine };
}
