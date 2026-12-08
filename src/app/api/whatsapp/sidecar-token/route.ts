import { NextResponse } from 'next/server';
import { authenticateOperator } from '@/lib/api-auth';
import { resolveWppSecret } from '@/lib/whatsapp';

export const runtime = 'nodejs';

/**
 * SEC-1: the development server has no desktop shell to inject the sidecar
 * token, but rendering it into the root layout exposed it to every visitor of
 * every page (including /login). A signed-in operator fetches it from here; the
 * desktop build injects it at launch and never needs this route.
 */
export async function GET(req: Request) {
    if (process.env.NODE_ENV === 'production') {
        return NextResponse.json({ success: false, error: 'Not found' }, { status: 404 });
    }
    const session = await authenticateOperator(req);
    if (!session.ok) {
        return NextResponse.json(
            { success: false, error: session.error || 'Unauthorized' },
            { status: session.status || 401 }
        );
    }
    const token = resolveWppSecret(undefined, undefined, process.env.WPPCONNECT_SECRET);
    if (!token) {
        return NextResponse.json({ success: false, error: 'Sidecar token is not configured' }, { status: 503 });
    }
    return NextResponse.json(
        { success: true, token },
        { headers: { 'Cache-Control': 'no-store' } }
    );
}
