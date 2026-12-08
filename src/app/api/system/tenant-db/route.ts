import { NextRequest, NextResponse } from 'next/server';
import {
    resolvePrimaryPocketBasePort,
    resolveTenantDatabase,
    readTenantRegistry,
} from '@/lib/tenant-db-manager';
import { authenticateOperator, tenantAccessAllowed } from '@/lib/api-auth';
import { isSingleAccountMode } from '@/lib/deployment-mode';

export const runtime = 'nodejs';

function errorResponse(message: string, status: number) {
    return NextResponse.json({ success: false, error: message }, { status });
}

/**
 * Single-account deployments have one database. Resolve it through the same
 * port probe the tenant paths use, so a deployment listening on 8091 is not
 * reported as 8090.
 */
async function primaryPocketBaseUrl(): Promise<string> {
    const port = await resolvePrimaryPocketBasePort();
    return `http://127.0.0.1:${port}`;
}

/**
 * GET /api/system/tenant-db?email=...
 *
 * The login screen runs before a session exists, so the lookup itself stays
 * open. Two things changed: it no longer switches the process-global active
 * tenant, and an unauthenticated caller only receives the URL needed to
 * connect, not the tenant inventory (existence, port, slug).
 */
export async function GET(req: NextRequest) {
    try {
        // One database per deployment: the email parameter cannot select another
        // instance, so it is neither read nor trusted.
        if (isSingleAccountMode()) {
            return NextResponse.json({ success: true, pbUrl: await primaryPocketBaseUrl() });
        }

        const emailParam = (req.nextUrl.searchParams.get('email') || '').trim().toLowerCase();
        const registry = readTenantRegistry();
        const targetEmail = emailParam || registry.activeTenantEmail;

        // T-08: authenticate before any resolve. `resolveTenantDatabase` wakes
        // (and can register) a tenant process, so an unauthenticated caller must
        // never trigger it. A missing token returns early from authenticateOperator
        // with no side effects.
        const session = await authenticateOperator(req, targetEmail);
        if (targetEmail && session.ok && tenantAccessAllowed(session.email, session.isSuperuser, targetEmail)) {
            const resolved = await resolveTenantDatabase(targetEmail, { activate: false });
            return NextResponse.json(resolved);
        }

        // T-07: the login screen runs before a session exists. Give the browser
        // only the URL it needs to reach a registered tenant, read straight
        // from the registry so no database is woken or registered. No existence,
        // port or slug inventory is exposed beyond the connection URL itself.
        // Only the PRE-LOGIN case may take this path — an authenticated caller
        // that failed tenantAccessAllowed must not be handed the URL anyway,
        // which made the gate above decorative.
        if (!session.ok && targetEmail) {
            const record = registry.tenants[targetEmail];
            const pbUrl = record?.port
                ? `http://127.0.0.1:${record.port}`
                : await primaryPocketBaseUrl();
            return NextResponse.json({ success: true, pbUrl });
        }

        if (session.ok && targetEmail) {
            return NextResponse.json(
                { success: false, error: 'You are not permitted to resolve this tenant database.' },
                { status: 403 }
            );
        }

        return NextResponse.json(
            { success: false, error: 'Authentication required to resolve tenant database endpoint' },
            { status: 401 }
        );
    } catch (err) {
        return errorResponse(err instanceof Error ? err.message : String(err), 500);
    }
}

/**
 * POST /api/system/tenant-db
 * Body: { mode: 'resolve', email }
 *
 * Provisioning is disabled: a brand-new tenant is created server-side only,
 * and resolving a tenant needs a session for that tenant (or a superuser).
 */
export async function POST(req: NextRequest) {
    try {
        const body = await req.json();
        // T-10: normalize before comparing. `"Provision"`, `" PROVISION "` etc.
        // used to skip both early returns and fall through to the provisioning
        // path, voiding the feature lock (and its superuser-password reset).
        const mode = String(body.mode ?? 'resolve').trim().toLowerCase();

        if (mode === 'provision') {
            return NextResponse.json(
                { success: false, error: 'Dynamic web provisioning is disabled. Use server-side CLI bootstrap.' },
                { status: 403 }
            );
        }
        if (mode !== 'resolve') {
            return errorResponse('Unsupported mode', 400);
        }

        // Provisioning is disabled; resolve answers with the primary instance.
        if (isSingleAccountMode()) {
            return NextResponse.json({ success: true, pbUrl: await primaryPocketBaseUrl() });
        }

        const email = String(body.email || '').trim().toLowerCase();

        if (!email) {
            return errorResponse('Account email is required', 400);
        }

        const session = await authenticateOperator(req, email);
        if (!session.ok || !tenantAccessAllowed(session.email, session.isSuperuser, email)) {
            return NextResponse.json(
                { success: false, error: 'Authentication required to resolve tenant database endpoint' },
                { status: 401 }
            );
        }
        const resolved = await resolveTenantDatabase(email, { activate: false });
        return NextResponse.json({ success: resolved.success, pbUrl: resolved.pbUrl });
    } catch (err) {
        console.error('[API /api/system/tenant-db] Error:', err);
        return errorResponse(err instanceof Error ? err.message : String(err), 500);
    }
}
