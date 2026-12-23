import { authenticateOperator, hasCapability } from '@/lib/api-auth';
import { assertDeploymentModeConsistent, isSingleAccountMode } from '@/lib/deployment-mode';
import { getTenantWhatsAppSessionId } from '@/lib/whatsapp';
import { catalogGrantKey, issueCatalogGrant } from '../../../../../wppconnect-sidecar/catalog-authorization';

export const runtime = 'nodejs';

export async function POST(req: Request) {
    try {
        assertDeploymentModeConsistent();
    } catch {
        return Response.json({ error: 'Tenant deployment mode is inconsistent' }, { status: 503 });
    }

    const key = catalogGrantKey(process.env.WPP_CATALOG_GRANT_KEY, process.env.WPPCONNECT_SECRET);
    if (!key) {
        return Response.json({ error: 'Catalog authorization is not configured' }, { status: 503 });
    }

    const body = await req.json().catch(() => null);
    const action = body?.action;
    if (action !== 'create' && action !== 'update' && action !== 'delete') {
        return Response.json({ error: 'Invalid catalog action' }, { status: 400 });
    }

    const hint = typeof body?.accountEmail === 'string' ? body.accountEmail : undefined;
    const operator = await authenticateOperator(req, hint);
    if (!operator.ok) {
        return Response.json({ error: operator.error }, { status: operator.status });
    }

    if (operator.client?.authStore.record?.is_active === false) {
        return Response.json({ error: 'Operator account is inactive' }, { status: 403 });
    }

    // Derive the profile from the verified tenant rather than the request hint.
    const session = isSingleAccountMode()
        ? getTenantWhatsAppSessionId()
        : operator.accountEmail && getTenantWhatsAppSessionId(operator.accountEmail);
    if (!session || body.session !== session || !(await hasCapability(operator, 'products', action))) {
        return Response.json({ error: 'Catalog permission or session access denied' }, { status: 403 });
    }

    return Response.json({ grant: issueCatalogGrant(key, session, action) }, {
        headers: { 'Cache-Control': 'no-store' },
    });
}
