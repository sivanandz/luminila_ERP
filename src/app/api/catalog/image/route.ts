import { NextRequest, NextResponse } from 'next/server';
import { createTenantClient, sanitizeFilter } from '@/lib/pocketbase';
import { readCatalogTenantToken } from '@/lib/meta-catalog-batch';

export const dynamic = 'force-dynamic';

// Fallback high-res jewelry image
const DEFAULT_JEWELRY_IMAGE = 'https://images.unsplash.com/photo-1599643478518-a784e5dc4c8f?w=800&auto=format&fit=crop&q=80';
// INV-1: only raster types are served inline. An SVG would run script on this
// origin, and the response is reachable by anyone holding the link.
const INLINE_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

export async function GET(req: NextRequest) {
    try {
        const { searchParams } = new URL(req.url);
        const id = searchParams.get('id');
        // New links carry an opaque encrypted tenant token; the legacy
        // `account_email` parameter keeps older catalog entries working.
        const tokenTenant = readCatalogTenantToken(searchParams.get('tenant') || '');
        const accountEmail = (tokenTenant || searchParams.get('account_email') || '').trim().toLowerCase();

        if (!id || !accountEmail) {
            // Without a tenant there is nothing safe to serve: the product lookup
            // used to run as a server superuser and could read any tenant's row.
            return NextResponse.redirect(DEFAULT_JEWELRY_IMAGE);
        }

        // Per-request client: the shared one can carry another tenant's session
        // when two requests interleave.
        const client = await createTenantClient(accountEmail);

        // Scope the lookup itself instead of fetching by id and judging afterwards:
        // a row belonging to another tenant or a deactivated product never matches.
        // Empty account_email is kept for legacy rows (same rule as api-auth).
        const product = await client
            .collection('products')
            .getFirstListItem(
                `id = "${sanitizeFilter(id)}" && is_active = true && account_email = "${sanitizeFilter(accountEmail)}"`
            )
            .catch(() => null);

        if (!product) {
            return NextResponse.redirect(DEFAULT_JEWELRY_IMAGE);
        }

        // Defence in depth for legacy rows whose account_email was never stamped.
        if (product.account_email && String(product.account_email).toLowerCase() !== accountEmail) {
            return NextResponse.redirect(DEFAULT_JEWELRY_IMAGE);
        }

        if (product.is_active === false) {
            return NextResponse.redirect(DEFAULT_JEWELRY_IMAGE);
        }

        // 1. If explicit HTTP image_url exists (INV-1: only a real http(s) URL is followed)
        if (product.image_url && /^https?:\/\//i.test(product.image_url)) {
            return NextResponse.redirect(product.image_url);
        }

        // 2. If base64 data URI in image_data exists
        if (product.image_data && typeof product.image_data === 'string' && product.image_data.startsWith('data:image')) {
            const matches = product.image_data.match(/^data:([a-zA-Z0-9]+\/[a-zA-Z0-9-.+]+);base64,(.+)$/);
            if (matches && matches.length === 3 && INLINE_IMAGE_TYPES.has(matches[1])) {
                const contentType = matches[1];
                const buffer = Buffer.from(matches[2], 'base64');
                return new NextResponse(buffer, {
                    status: 200,
                    headers: {
                        'Content-Type': contentType,
                        'Content-Length': buffer.length.toString(),
                        'Cache-Control': 'public, max-age=86400, s-maxage=86400',
                        'X-Content-Type-Options': 'nosniff',
                        "Content-Security-Policy": "default-src 'none'; sandbox"
                    }
                });
            }
        }

        // 3. Fallback to default
        return NextResponse.redirect(DEFAULT_JEWELRY_IMAGE);

    } catch (err) {
        console.error('Catalog image serving error:', err);
        return NextResponse.redirect(DEFAULT_JEWELRY_IMAGE);
    }
}
