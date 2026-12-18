/**
 * MCP server configuration resolver.
 *
 * Pure and fail-closed: reads the process environment once at startup, trims
 * values, and throws `McpConfigError` with a stable code that the entrypoint
 * reports as `MCP_CONFIG_ERROR: <CODE>` (no secrets). This module has no
 * PocketBase or client imports so it can be exhaustively tested with explicit
 * env objects.
 */

export class McpConfigError extends Error {
    readonly code: string;

    constructor(code: string, message?: string) {
        super(message ?? code);
        this.name = 'McpConfigError';
        this.code = code;
    }
}

export interface McpConfig {
    profile: 'analyst' | 'operator';
    writesEnabled: boolean;
    accountEmail: string;
    actor: string;
    timeoutMs: number;
    secretValues: string[];
}

/** Values of env keys matching this pattern are redacted from logs/errors. */
const SECRET_KEY_PATTERN = /(PASSWORD|SECRET|TOKEN|KEY)$/i;

function readEnv(value: string | undefined): string | undefined {
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
}

function resolveAccountEmail(env: NodeJS.ProcessEnv): string {
    const publicEmail = readEnv(env.NEXT_PUBLIC_ACCOUNT_EMAIL);
    const serverEmail = readEnv(env.ACCOUNT_EMAIL);
    if (!publicEmail && !serverEmail) {
        throw new McpConfigError('ACCOUNT_EMAIL_REQUIRED');
    }
    if (publicEmail && serverEmail && publicEmail.toLowerCase() !== serverEmail.toLowerCase()) {
        throw new McpConfigError('ACCOUNT_EMAIL_MISMATCH');
    }
    return (publicEmail ?? serverEmail ?? '').toLowerCase();
}

function assertSingleTenantMode(env: NodeJS.ProcessEnv): void {
    for (const key of ['TENANT_MODE', 'NEXT_PUBLIC_TENANT_MODE'] as const) {
        const raw = readEnv(env[key]);
        if (raw !== undefined && raw.toLowerCase() !== 'single') {
            throw new McpConfigError('MULTI_ACCOUNT_UNSUPPORTED');
        }
    }
}

function resolveProfile(env: NodeJS.ProcessEnv): 'analyst' | 'operator' {
    const raw = readEnv(env.LUMINILA_MCP_PROFILE) ?? 'analyst';
    if (raw !== 'analyst' && raw !== 'operator') {
        throw new McpConfigError('INVALID_PROFILE');
    }
    return raw;
}

function resolveWritesFlag(env: NodeJS.ProcessEnv): boolean {
    const raw = readEnv(env.LUMINILA_MCP_ENABLE_WRITES);
    if (raw === undefined) return false;
    const normalized = raw.toLowerCase();
    if (normalized === '1' || normalized === 'true') return true;
    if (normalized === '0' || normalized === 'false') return false;
    throw new McpConfigError('INVALID_WRITES_FLAG');
}

function resolveActor(env: NodeJS.ProcessEnv): string {
    const raw = readEnv(env.LUMINILA_MCP_ACTOR);
    if (raw === undefined) return 'mcp-client';
    if (raw.length > 120) {
        throw new McpConfigError('INVALID_ACTOR');
    }
    return raw;
}

function resolveTimeoutMs(env: NodeJS.ProcessEnv): number {
    const raw = readEnv(env.LUMINILA_MCP_TIMEOUT_MS);
    if (raw === undefined) return 15000;
    if (!/^\d+$/.test(raw)) {
        throw new McpConfigError('INVALID_TIMEOUT');
    }
    const parsed = Number(raw);
    if (!Number.isInteger(parsed) || parsed < 100 || parsed > 120000) {
        throw new McpConfigError('INVALID_TIMEOUT');
    }
    return parsed;
}

function collectSecrets(env: NodeJS.ProcessEnv): string[] {
    const secrets: string[] = [];
    for (const [key, value] of Object.entries(env)) {
        if (!SECRET_KEY_PATTERN.test(key)) continue;
        if (typeof value !== 'string') continue;
        if (value.length >= 4 && !secrets.includes(value)) {
            secrets.push(value);
        }
    }
    return secrets;
}

/**
 * Resolve and validate the MCP server configuration from `env`.
 *
 * @throws {McpConfigError} with a stable code on any invalid/ambiguous value.
 */
export function resolveMcpConfig(env: NodeJS.ProcessEnv): McpConfig {
    const accountEmail = resolveAccountEmail(env);
    assertSingleTenantMode(env);
    const profile = resolveProfile(env);
    const writesEnabled = resolveWritesFlag(env);
    const actor = resolveActor(env);
    const timeoutMs = resolveTimeoutMs(env);
    const secretValues = collectSecrets(env);
    return { profile, writesEnabled, accountEmail, actor, timeoutMs, secretValues };
}
