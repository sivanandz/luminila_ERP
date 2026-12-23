/**
 * PocketBase Per-Account Physical Database Isolation Manager
 *
 * Provisions and manages dedicated PocketBase SQLite database directories
 * (`pocketbase/pb_tenants/<tenant_slug>/`) and background server processes
 * per merchant account, guaranteeing 100% physical database isolation.
 */

import { spawn, execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import http from 'http';
import { readRegistrySecret, encryptSecret, parseRegistryKey } from './tenant-secrets';
import { isSingleAccountMode, SINGLE_ACCOUNT_EMAIL } from './deployment-mode';

export interface TenantDbRecord {
    email: string;
    tenantSlug: string;
    port: number;
    dataDir: string;
    storeName?: string;
    adminPassword?: string;
    createdAt: string;
    updatedAt: string;
}

export interface TenantRegistryData {
    activeTenantEmail?: string;
    tenants: Record<string, TenantDbRecord>;
}

const ROOT_DIR = process.cwd();
const PB_ROOT_DIR = path.join(ROOT_DIR, 'pocketbase');
const PB_EXE_PATH = path.join(
    PB_ROOT_DIR,
    process.platform === 'win32' ? 'pocketbase.exe' : 'pocketbase'
);
const PB_MIGRATIONS_DIR = path.join(PB_ROOT_DIR, 'pb_migrations');
const PB_DEFAULT_DATA_DIR = path.join(PB_ROOT_DIR, 'pb_data');
const PB_TENANTS_BASE_DIR = path.join(PB_ROOT_DIR, 'pb_tenants');
const REGISTRY_FILE_PATH = path.join(PB_TENANTS_BASE_DIR, 'registry.json');

const BASE_TENANT_PORT = 8092;
const MAX_TENANT_PORT = 8199;

const LEGACY_PRIMARY_EMAILS = new Set([
    'admin@luminila.local',
    'admin@luminila.com',
]);

/**
 * Normalize email into a filesystem-safe tenant slug
 */
export function getTenantDbSlug(email: string): string {
    const clean = email.trim().toLowerCase();
    if (!clean || LEGACY_PRIMARY_EMAILS.has(clean)) {
        return 'primary';
    }
    return clean.replace(/[^a-z0-9]/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '').slice(0, 64);
}

const TENANT_OWNER_MARKER = 'tenant-email.txt';

/**
 * Does this account own a database already?
 *
 * The registry alone is not enough: it can be cleared or half-written, and two
 * different addresses can normalize to the same on-disk slug
 * (`a_b@c.com` vs `a.b@c.com`). Provisioning an "existing" account requires a
 * session for that account, so this must be conservative (A-03).
 */
export function tenantDatabaseExists(email: string): boolean {
    const clean = email.trim().toLowerCase();
    if (!clean) return false;
    const registry = readTenantRegistry();
    if (registry.tenants[clean] || registry.activeTenantEmail === clean) return true;

    const slug = getTenantDbSlug(clean);
    if (slug === 'primary') return true; // the primary database always exists
    const dataDir = path.join(PB_TENANTS_BASE_DIR, slug);
    // Require the actual database file: an empty husk directory left by a
    // failed first provisioning must not report "account exists", or every
    // retry dead-ends at "sign in" with no superuser to sign in as (audit F2).
    return fs.existsSync(path.join(dataDir, 'data.db'));
}

/**
 * Return the account that already owns the directory this email would use, if
 * any. A marker file records the owner because the slug is lossy.
 */
export function findTenantSlugOwner(email: string): string | null {
    const clean = email.trim().toLowerCase();
    const slug = getTenantDbSlug(clean);
    if (!clean || slug === 'primary') return null;

    const registry = readTenantRegistry();
    for (const [registeredEmail, record] of Object.entries(registry.tenants)) {
        if (registeredEmail !== clean && record.tenantSlug === slug) {
            return registeredEmail;
        }
    }

    try {
        const marker = path.join(PB_TENANTS_BASE_DIR, slug, TENANT_OWNER_MARKER);
        if (fs.existsSync(marker)) {
            const owner = fs.readFileSync(marker, 'utf-8').trim().toLowerCase();
            if (owner && owner !== clean) return owner;
        }
    } catch {
        // Unreadable marker: fall through; provisioning re-checks before writing.
    }
    return null;
}

/** Refuse to bootstrap a directory outside the PocketBase roots (A-03). */
function assertSafeDataDir(dataDir: string): void {
    const resolved = path.resolve(dataDir);
    const tenantsRoot = path.resolve(PB_TENANTS_BASE_DIR);
    const defaultRoot = path.resolve(PB_DEFAULT_DATA_DIR);
    if (resolved !== defaultRoot && !resolved.startsWith(tenantsRoot + path.sep)) {
        throw new Error('Refusing to bootstrap a data directory outside the PocketBase roots');
    }
}

/**
 * Ensure `pocketbase/pb_tenants/` directory exists
 */
function ensureTenantsBaseDir(): void {
    if (!fs.existsSync(PB_TENANTS_BASE_DIR)) {
        fs.mkdirSync(PB_TENANTS_BASE_DIR, { recursive: true });
    }
}

/**
 * Read tenant registry from disk
 */
export function readTenantRegistry(): TenantRegistryData {
    try {
        if (fs.existsSync(REGISTRY_FILE_PATH)) {
            const raw = fs.readFileSync(REGISTRY_FILE_PATH, 'utf-8');
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === 'object' && parsed.tenants) {
                return parsed as TenantRegistryData;
            }
            throw new Error('registry.json has no tenants map');
        }
    } catch (err) {
        // Swallowing a corrupt registry made provisioning treat it as empty and
        // hand out ports/slugs that are already taken (SYN-12). Fail loudly and
        // let an operator restore the file from backup.
        console.error('[TenantDB] Registry is unreadable:', err);
        throw new Error(
            `Tenant registry at ${REGISTRY_FILE_PATH} is corrupt or unreadable: ${err instanceof Error ? err.message : String(err)}`
        );
    }
    return { tenants: {} };
}

/**
 * Save tenant registry to disk atomically (temp file + rename). A crash mid-write
 * can no longer leave a truncated registry behind (SYN-12).
 */
export function writeTenantRegistry(registry: TenantRegistryData): void {
    ensureTenantsBaseDir();
    const tmpPath = `${REGISTRY_FILE_PATH}.${process.pid}.tmp`;
    try {
        fs.writeFileSync(tmpPath, JSON.stringify(registry, null, 2), { encoding: 'utf-8', mode: 0o600 });
        fs.renameSync(tmpPath, REGISTRY_FILE_PATH);
    } catch (err) {
        try {
            if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
        } catch { /* best-effort cleanup */ }
        console.error('[TenantDB] Failed to write registry.json:', err);
        throw new Error(
            `Could not persist the tenant registry: ${err instanceof Error ? err.message : String(err)}`
        );
    }
}

/**
 * Check if a PocketBase instance is responding with 200 OK on `/api/health`
 */
export function isPocketBasePortHealthy(port: number, timeoutMs = 1500): Promise<boolean> {
    return new Promise((resolve) => {
        const req = http.get(`http://127.0.0.1:${port}/api/health`, { timeout: timeoutMs }, (res) => {
            res.resume();
            resolve(res.statusCode === 200);
        });
        req.on('error', () => resolve(false));
        req.on('timeout', () => {
            req.destroy();
            resolve(false);
        });
    });
}

/**
 * Check if ANY TCP listener is bound to a port on localhost
 */
function isPortOccupied(port: number, timeoutMs = 800): Promise<boolean> {
    return new Promise((resolve) => {
        const req = http.get(`http://127.0.0.1:${port}/`, { timeout: timeoutMs }, (res) => {
            res.resume();
            resolve(true);
        });
        req.on('error', () => resolve(false));
        req.on('timeout', () => {
            req.destroy();
            resolve(false);
        });
    });
}

/**
 * Discover which port the primary PocketBase instance is running on (8090 or 8091)
 */
const PRIMARY_PORT_TTL_MS = 30_000;
let primaryPortCache: { port: number; at: number } | null = null;

export async function resolvePrimaryPocketBasePort(): Promise<number> {
    // Native desktop startup has already identified the bundled database.
    const desktopPort = process.env.LUMINILA_DESKTOP_POCKETBASE_PORT;
    if (desktopPort !== undefined) {
        const port = Number(desktopPort);
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
            throw new Error('Invalid managed desktop PocketBase port');
        }
        return port;
    }
    // Runs on every authenticated request. Probing both candidate ports costs
    // ~2 health-check timeouts when PB is elsewhere, so cache the answer for a
    // short TTL; a PB restart on a new port re-resolves within 30 s.
    const now = Date.now();
    if (primaryPortCache && now - primaryPortCache.at < PRIMARY_PORT_TTL_MS) {
        return primaryPortCache.port;
    }
    let port: number;
    if (await isPocketBasePortHealthy(8091)) port = 8091;
    else if (await isPocketBasePortHealthy(8090)) port = 8090;
    else {
        const envUrl = process.env.PB_URL || process.env.NEXT_PUBLIC_POCKETBASE_URL || '';
        const match = envUrl.match(/:(\d+)/);
        port = match ? parseInt(match[1], 10) : 8091;
    }
    primaryPortCache = { port, at: now };
    return port;
}

/**
 * Allocate a deterministic free port for a tenant
 */
async function allocateTenantPort(registry: TenantRegistryData, existingPort?: number): Promise<number> {
    const usedPorts = new Set<number>(
        Object.values(registry.tenants).map((t) => t.port).filter(Boolean)
    );

    if (existingPort && existingPort >= BASE_TENANT_PORT) {
        return existingPort;
    }

    for (let port = BASE_TENANT_PORT; port <= MAX_TENANT_PORT; port++) {
        if (usedPorts.has(port)) continue;
        const occupied = await isPortOccupied(port);
        if (!occupied) {
            return port;
        }
    }

    throw new Error('No available ports in tenant range 8092-8199');
}

/**
 * Run PocketBase CLI `migrate up` and `superuser upsert` on the target data directory
 */
function bootstrapTenantDataDir(dataDir: string, email: string, password: string): void {
    assertSafeDataDir(dataDir);
    if (!fs.existsSync(PB_EXE_PATH)) {
        throw new Error(`PocketBase binary not found at ${PB_EXE_PATH}`);
    }

    if (!fs.existsSync(dataDir)) {
        fs.mkdirSync(dataDir, { recursive: true });
    }

    // 1. Apply all schema migrations to this isolated SQLite database
    try {
        execFileSync(
            PB_EXE_PATH,
            [
                'migrate',
                'up',
                `--dir=${dataDir}`,
                `--migrationsDir=${PB_MIGRATIONS_DIR}`,
            ],
            { stdio: 'pipe', timeout: 20000 }
        );
    } catch (migErr) {
        // A swallowed failure left the tenant serving a half-migrated schema
        // whose collections and rules didn't match the code (A-05), so
        // provisioning now fails loudly with the migration output attached.
        const err = migErr as { stderr?: Buffer; message?: string };
        const detail = err?.stderr?.toString().trim() || err?.message || String(migErr);
        throw new Error(`PocketBase migrate up failed for ${path.basename(dataDir)}: ${detail}`);
    }

    // 2. Upsert the PocketBase superuser with the exact setup email & password
    execFileSync(
        PB_EXE_PATH,
        [
            'superuser',
            'upsert',
            email.trim(),
            password,
            `--dir=${dataDir}`,
            `--migrationsDir=${PB_MIGRATIONS_DIR}`,
        ],
        { stdio: 'pipe', timeout: 15000 }
    );
}

/**
 * Ensure a PocketBase server process is actively serving `dataDir` on `port`
 */
export async function ensureTenantPocketBaseRunning(port: number, dataDir: string): Promise<boolean> {
    // Argument/path hardening for the spawn below: the directory must stay
    // inside the PocketBase roots and the port must be a real TCP port.
    assertSafeDataDir(dataDir);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) {
        throw new Error(`Invalid PocketBase port: ${port}`);
    }

    if (await isPocketBasePortHealthy(port)) {
        return true;
    }

    if (!fs.existsSync(PB_EXE_PATH)) {
        throw new Error(`PocketBase binary not found at ${PB_EXE_PATH}`);
    }

    if (!fs.existsSync(dataDir)) {
        fs.mkdirSync(dataDir, { recursive: true });
    }

    const child = spawn(
        PB_EXE_PATH,
        [
            'serve',
            // Tenant databases are loopback-only by default. LAN or tunnel access
            // is an explicit opt-in so a provisioned tenant is never exposed by
            // accident on a shared showroom network.
            `--http=${process.env.PB_TENANT_BIND || '127.0.0.1'}:${port}`,
            `--hooksDir=${path.join(PB_ROOT_DIR, 'pb_hooks')}`,
            `--dir=${dataDir}`,
            `--migrationsDir=${PB_MIGRATIONS_DIR}`,
        ],
        {
            cwd: PB_ROOT_DIR,
            detached: true,
            stdio: 'ignore',
            windowsHide: true,
        }
    );
    child.unref();

    // Poll `/api/health` for up to 8 seconds
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
        if (await isPocketBasePortHealthy(port, 800)) {
            return true;
        }
        await new Promise((r) => setTimeout(r, 250));
    }

    return isPocketBasePortHealthy(port, 1000);
}

/**
 * Provision (or update) a dedicated, isolated PocketBase instance for an account during `/setup`
 *
 * Serialized: allocate→bootstrap→spawn is a check-then-act sequence, so two
 * concurrent provisions could both probe the same free port and one tenant
 * would end up pointing at the other's database (SYN-1). The in-process lock
 * makes the sequence atomic for this server process.
 */
let provisionChain: Promise<unknown> = Promise.resolve();
export async function provisionTenantDatabase(params: {
    email: string;
    password: string;
    storeName?: string;
}): Promise<{
    success: boolean;
    pbUrl: string;
    port: number;
    tenantSlug: string;
    dataDir: string;
    isolated: boolean;
}> {
    const run = provisionChain.then(
        () => provisionTenantDatabaseLocked(params),
        () => provisionTenantDatabaseLocked(params)
    );
    provisionChain = run.then(() => undefined, () => undefined);
    return run;
}

async function provisionTenantDatabaseLocked(params: {
    email: string;
    password: string;
    storeName?: string;
}): Promise<{
    success: boolean;
    pbUrl: string;
    port: number;
    tenantSlug: string;
    dataDir: string;
    isolated: boolean;
}> {
    // Single mode serves one account from the primary database. Provisioning
    // would allocate a port, create a directory and write the registry, so it
    // is refused outright rather than silently no-op'd.
    if (isSingleAccountMode()) {
        throw new Error(
            'Multi-account tenant provisioning is disabled: this deployment runs in single-account mode (TENANT_MODE=single). Set TENANT_MODE=multi to re-enable per-account databases.'
        );
    }

    const cleanEmail = params.email.trim().toLowerCase();
    const tenantSlug = getTenantDbSlug(cleanEmail);
    const registry = readTenantRegistry();
    const now = new Date().toISOString();

    // Never persist the tenant superuser password in clear text. Without a
    // registry key there is no encryption path, so provisioning refuses rather
    // than silently downgrading to a plaintext password in registry.json
    // (SYN-13). Legacy plaintext entries still read via readRegistrySecret.
    const registryKey = parseRegistryKey(process.env.TENANT_REGISTRY_KEY);
    if (!registryKey) {
        throw new Error(
            'TENANT_REGISTRY_KEY is not set: refusing to persist the tenant admin password in plaintext. ' +
                'Set TENANT_REGISTRY_KEY (32+ character secret) before provisioning tenant databases.'
        );
    }
    const storedPassword = encryptSecret(params.password, registryKey);

    // Legacy primary admin uses primary pb_data on 8090/8091
    if (tenantSlug === 'primary') {
        const primaryPort = await resolvePrimaryPocketBasePort();
        bootstrapTenantDataDir(PB_DEFAULT_DATA_DIR, cleanEmail, params.password);
        await ensureTenantPocketBaseRunning(primaryPort, PB_DEFAULT_DATA_DIR);

        registry.activeTenantEmail = cleanEmail;
        registry.tenants[cleanEmail] = {
            email: cleanEmail,
            tenantSlug: 'primary',
            port: primaryPort,
            dataDir: PB_DEFAULT_DATA_DIR,
            storeName: params.storeName,
            adminPassword: storedPassword,
            createdAt: registry.tenants[cleanEmail]?.createdAt || now,
            updatedAt: now,
        };
        writeTenantRegistry(registry);

        return {
            success: true,
            pbUrl: `http://127.0.0.1:${primaryPort}`,
            port: primaryPort,
            tenantSlug: 'primary',
            dataDir: PB_DEFAULT_DATA_DIR,
            isolated: false,
        };
    }

    // Dedicated physical SQLite directory for this tenant account
    const existingRecord = registry.tenants[cleanEmail];
    // `getTenantDbSlug` lowercases and strips everything outside [a-z0-9_];
    // re-check the whitelist before the value reaches the filesystem.
    if (!/^[a-z0-9_]{1,64}$/.test(tenantSlug)) {
        throw new Error('Invalid tenant slug');
    }
    const tenantRoot = path.resolve(PB_TENANTS_BASE_DIR);
    const dataDir = path.resolve(tenantRoot, tenantSlug);
    if (!dataDir.startsWith(tenantRoot + path.sep)) {
        throw new Error('Refusing to bootstrap a data directory outside the tenants root');
    }

    // Slug collisions are silent data loss: `a_b@c.com` and `a.b@c.com` map to
    // the same directory, so a second provision would take over the first
    // tenant's database. Refuse unless the marker names this account (A-03).
    const slugOwner = findTenantSlugOwner(cleanEmail);
    if (slugOwner) {
        throw new Error(`This account slug is already owned by another account (${slugOwner}). Choose a different login email.`);
    }

    const port = await allocateTenantPort(registry, existingRecord?.port);

    // Record the owner before migrations so a later collision can be detected
    // even if the registry is lost.
    fs.mkdirSync(dataDir, { recursive: true });
    const markerPath = path.resolve(dataDir, TENANT_OWNER_MARKER);
    if (!markerPath.startsWith(dataDir + path.sep)) {
        throw new Error('Refusing to write the tenant marker outside its data directory');
    }
    fs.writeFileSync(markerPath, cleanEmail, 'utf-8');

    // Run migrations and create/update superuser with the exact setup email & password
    bootstrapTenantDataDir(dataDir, cleanEmail, params.password);

    // Start dedicated PocketBase server process for this tenant
    const healthy = await ensureTenantPocketBaseRunning(port, dataDir);
    if (!healthy) {
        throw new Error(`Failed to start isolated PocketBase instance on port ${port}`);
    }

    // A different tenant must never be registered on the port we just bound:
    // that is exactly the cross-tenant DB mix-up SYN-1 describes.
    const latestRegistry = readTenantRegistry();
    const portOwner = Object.entries(latestRegistry.tenants).find(
        ([ownerEmail, record]) => ownerEmail !== cleanEmail && record.port === port
    );
    if (portOwner) {
        throw new Error(
            `Port ${port} is already registered to ${portOwner[0]}; refusing to bind this tenant to it.`
        );
    }

    registry.activeTenantEmail = cleanEmail;
    registry.tenants[cleanEmail] = {
        email: cleanEmail,
        tenantSlug,
        port,
        dataDir,
        storeName: params.storeName || existingRecord?.storeName,
        adminPassword: storedPassword,
        createdAt: existingRecord?.createdAt || now,
        updatedAt: now,
    };
    writeTenantRegistry(registry);

    return {
        success: true,
        pbUrl: `http://127.0.0.1:${port}`,
        port,
        tenantSlug,
        dataDir,
        isolated: true,
    };
}

/**
 * Resolve and ensure the PocketBase instance for a given account email is running (used on `/login`)
 */export async function resolveTenantDatabase(
    email?: string,
    options?: { activate?: boolean }
): Promise<{
    success: boolean;
    found: boolean;
    pbUrl: string;
    port: number;
    tenantSlug: string;
    isolated: boolean;
}> {
    // Single mode has exactly one database: every account resolves to the
    // primary instance, and the registry is neither read nor written.
    if (isSingleAccountMode()) {
        const primaryPort = await resolvePrimaryPocketBasePort();
        return {
            success: true,
            found: false,
            pbUrl: `http://127.0.0.1:${primaryPort}`,
            port: primaryPort,
            tenantSlug: 'primary',
            isolated: false,
        };
    }

    const cleanEmail = (email || '').trim().toLowerCase();
    const registry = readTenantRegistry();
    // Callers that are only looking up a URL (login, API routes) must not change
    // the process-global active tenant. Activation is strictly opt-in; the old
    // `!== false` default flipped the global on every concurrent login (SYN-6).
    const shouldActivate = options?.activate === true;

    if (cleanEmail && !LEGACY_PRIMARY_EMAILS.has(cleanEmail)) {
        let record = registry.tenants[cleanEmail];
        const candidateSlug = getTenantDbSlug(cleanEmail);
        const candidateDir = path.join(PB_TENANTS_BASE_DIR, candidateSlug);

        // Also detect if tenant directory already exists on disk even if registry was cleared
        if (!record && fs.existsSync(path.join(candidateDir, 'data.db'))) {
            // Refuse to adopt a directory another account owns: after registry
            // loss a slug-colliding email could boot and re-register a
            // stranger's dataDir (audit F3). Fall through to the primary
            // instance instead of waking someone else's database.
            const slugOwner = findTenantSlugOwner(cleanEmail);
            if (slugOwner) {
                const primaryPort = await resolvePrimaryPocketBasePort();
                return {
                    success: true,
                    found: false,
                    pbUrl: `http://127.0.0.1:${primaryPort}`,
                    port: primaryPort,
                    tenantSlug: 'primary',
                    isolated: false,
                };
            }
            const port = await allocateTenantPort(registry);
            record = {
                email: cleanEmail,
                tenantSlug: candidateSlug,
                port,
                dataDir: candidateDir,
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
            };
            registry.tenants[cleanEmail] = record;
        }

        if (record && record.tenantSlug !== 'primary') {
            await ensureTenantPocketBaseRunning(record.port, record.dataDir);
            if (shouldActivate) {
                registry.activeTenantEmail = cleanEmail;
                writeTenantRegistry(registry);
            }
            return {
                success: true,
                found: true,
                pbUrl: `http://127.0.0.1:${record.port}`,
                port: record.port,
                tenantSlug: record.tenantSlug,
                isolated: true,
            };
        }
    }

    // Default / primary instance fallback
    const primaryPort = await resolvePrimaryPocketBasePort();
    if (cleanEmail && shouldActivate) {
        registry.activeTenantEmail = cleanEmail;
        writeTenantRegistry(registry);
    }
    return {
        success: true,
        found: false,
        pbUrl: `http://127.0.0.1:${primaryPort}`,
        port: primaryPort,
        tenantSlug: 'primary',
        isolated: false,
    };
}

/**
 * Resolve server-side PocketBase connection & superuser credentials for API routes
 */
export async function getServerTenantPocketBaseConfig(preferredEmail?: string): Promise<{
    pbUrl: string;
    adminEmail: string;
    adminPassword: string;
}> {
    // Single mode connects every caller to the primary database with the
    // configured superuser; the per-tenant registry is not consulted.
    if (isSingleAccountMode()) {
        const primaryPort = await resolvePrimaryPocketBasePort();
        const singlePassword =
            process.env.POCKETBASE_SUPERUSER_PASSWORD ||
            process.env.PB_ADMIN_PASSWORD;
        if (!singlePassword) {
            throw new Error('No PocketBase superuser credentials configured (set POCKETBASE_SUPERUSER_PASSWORD)');
        }
        return {
            pbUrl: `http://127.0.0.1:${primaryPort}`,
            adminEmail:
                process.env.POCKETBASE_SUPERUSER_EMAIL ||
                process.env.PB_ADMIN_EMAIL ||
                SINGLE_ACCOUNT_EMAIL,
            adminPassword: singlePassword,
        };
    }

    const registry = readTenantRegistry();
    const targetEmail = (preferredEmail || registry.activeTenantEmail || '').trim().toLowerCase();

    if (targetEmail && registry.tenants[targetEmail]) {
        const rec = registry.tenants[targetEmail];
        if (rec.tenantSlug !== 'primary') {
            await ensureTenantPocketBaseRunning(rec.port, rec.dataDir);
        }
        // No hardcoded fallback: a missing credential must fail loudly instead of
        // silently authenticating every tenant with a password that ships in code.
        const tenantPassword =
            (rec.adminPassword ? readRegistrySecret(rec.adminPassword) : '') ||
            process.env.POCKETBASE_SUPERUSER_PASSWORD ||
            process.env.PB_ADMIN_PASSWORD;
        if (!tenantPassword) {
            throw new Error(`No superuser credentials configured for tenant ${targetEmail}`);
        }
        return {
            pbUrl: `http://127.0.0.1:${rec.port}`,
            adminEmail: rec.email,
            adminPassword: tenantPassword,
        };
    }

    const primaryPort = await resolvePrimaryPocketBasePort();
    const primaryPassword =
        process.env.POCKETBASE_SUPERUSER_PASSWORD ||
        process.env.PB_ADMIN_PASSWORD;
    if (!primaryPassword) {
        throw new Error('No PocketBase superuser credentials configured (set POCKETBASE_SUPERUSER_PASSWORD)');
    }
    return {
        pbUrl: `http://127.0.0.1:${primaryPort}`,
        adminEmail:
            process.env.POCKETBASE_SUPERUSER_EMAIL ||
            process.env.PB_ADMIN_EMAIL ||
            'admin@luminila.local',
        adminPassword: primaryPassword,
    };
}
