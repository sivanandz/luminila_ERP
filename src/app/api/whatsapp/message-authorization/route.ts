import { authenticateOperator, hasCapability } from '@/lib/api-auth';
import { assertDeploymentModeConsistent, isSingleAccountMode } from '@/lib/deployment-mode';
import { getTenantWhatsAppSessionId } from '@/lib/whatsapp';
import { MESSAGE_ACTIONS, issueMessageGrant, messageGrantKey } from '../../../../../wppconnect-sidecar/message-authorization';

export const runtime = 'nodejs';

export async function POST(req: Request) {
    try {
        assertDeploymentModeConsistent();
    } catch {
        return Response.json({ error: 'Tenant deployment mode is inconsistent' }, { status: 503 });
    }

    const key = messageGrantKey(process.env.WPP_CATALOG_GRANT_KEY, process.env.WPPCONNECT_SECRET);
    if (!key) {
        return Response.json({ error: 'WhatsApp send authorization is not configured' }, { status: 503 });
    }

    const body = await req.json().catch(() => null);
    const action = body?.action;
    if (typeof action !== 'string' || !MESSAGE_ACTIONS.includes(action)) {
        return Response.json({ error: 'Invalid WhatsApp send action' }, { status: 400 });
    }

    const hint = typeof body.accountEmail === 'string' ? body.accountEmail : undefined;
    const operator = await authenticateOperator(req, hint);
    if (!operator.ok) {
        return Response.json({ error: operator.error }, { status: operator.status });
    }

    const session = isSingleAccountMode()
        ? getTenantWhatsAppSessionId()
        : operator.accountEmail && getTenantWhatsAppSessionId(operator.accountEmail);
    if (!session || body.session !== session || operator.client?.authStore.record?.is_active === false
        || !(await hasCapability(operator, 'sales', 'update'))) {
        return Response.json({ error: 'Sales update permission and WhatsApp session access are required' }, { status: 403 });
    }

    return Response.json({ grant: await issueMessageGrant(key, session, action) }, {
        headers: { 'Cache-Control': 'no-store' },
    });
}
