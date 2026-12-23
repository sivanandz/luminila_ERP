import type PocketBase from 'pocketbase';
import {
    InsufficientStockError,
    resolveStockTargets,
    toStockDb,
    type ChannelStockLine,
    type StockAvailability,
} from './channel-stock';

/** With no order reference, check availability without writing stock. */
export async function checkStorefrontStock(
    client: PocketBase,
    lines: ChannelStockLine[],
    accountEmail: string,
    commit?: { referenceId: string; notes?: string },
): Promise<StockAvailability> {
    const targets = await resolveStockTargets(toStockDb(client), lines, { accountEmail });
    if (!targets.length) throw new Error('No storefront stock targets resolved.');
    // Preserve checkout's existing rejection for products without a variant.
    if (!commit && targets.some((target) => target.kind === 'product')) return { ok: true, targets };
    if (targets.some((target) => target.kind !== 'variant')) throw new Error('Storefront stock requires variants.');

    const result = await client.send<{ shortages: { id: string; available: number }[] }>(
        '/api/luminila/storefront-stock',
        {
            method: 'POST',
            body: { accountEmail, targets: targets.map(({ id, quantity }) => ({ id, quantity })), ...commit },
        },
    );
    const shortages = result.shortages.map(({ id, available }) => {
        const target = targets.find((entry) => entry.id === id);
        if (!target) throw new Error('Unexpected storefront stock target.');
        return { productId: target.productId, variantId: id, name: target.name, requested: target.quantity, available };
    });
    if (shortages.length) {
        if (commit) {
            const { productId, requested, available, name } = shortages[0];
            throw new InsufficientStockError(productId, requested, available, name);
        }
        return { ok: false, targets, shortages };
    }
    return { ok: true, targets };
}
