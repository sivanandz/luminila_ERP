/// <reference path="../pb_data/types.d.ts" />

// The allocation and every inventory write use the same PocketBase transaction.
// This works across ERP instances and serializes with stock and settings writes.
routerAdd('POST', '/api/luminila/storefront-stock', (e) => {
  const { accountEmail, targets, referenceId, notes } = e.requestInfo().body;
  if (typeof accountEmail !== 'string' || !accountEmail || !Array.isArray(targets) || !targets.length) {
    throw new BadRequestError('Missing storefront stock targets.');
  }

  const quantities = new Map();
  for (const { id, quantity } of targets) {
    if (typeof id !== 'string' || !/^[a-z0-9]{15}$/.test(id) ||
        !Number.isSafeInteger(quantity) || quantity < 1) {
      throw new BadRequestError('Invalid storefront stock target.');
    }
    quantities.set(id, (quantities.get(id) || 0) + quantity);
  }

  const shortages = [];
  e.app.runInTransaction((tx) => {
    let order;
    if (referenceId !== undefined) {
      order = tx.findRecordsByFilter(
        'sales_orders', 'id = {:id} && account_email = {:tenant} && capture_source = "storefront" && status != "cancelled"',
        '', 1, 0, { id: referenceId, tenant: accountEmail }
      )[0];
      if (!order) throw new NotFoundError('Storefront order not found.');
      // Settlement can be retried on another ERP instance.
      const previous = tx.findRecordsByFilter(
        'stock_movements', 'reference_id = {:id} && account_email = {:tenant} && movement_type = "sale"',
        '', 1, 0, { id: referenceId, tenant: accountEmail }
      );
      if (previous.length) return;
    }

    const settings = tx.findRecordsByFilter(
      'store_settings', 'key = "omnichannel_buffer_configs" && account_email = {:tenant}', 'id', 0, 0,
      { tenant: accountEmail }
    );
    // Match the catalog: default Shopify buffer, Shopify before WooCommerce
    // in custom settings, and no buffer if a custom list omits both channels.
    let configs = [{ channel: 'shopify', safetyBuffer: 2 }];
    for (const row of settings) {
      const raw = row.getString('value');
      if (!raw) continue;
      let parsed = JSON.parse(raw);
      if (typeof parsed === 'string') parsed = JSON.parse(parsed);
      if (Array.isArray(parsed) && parsed.length) configs = parsed;
    }
    const reversed = configs.slice().reverse();
    const config = reversed.find((rule) => rule?.channel === 'shopify') ??
      reversed.find((rule) => rule?.channel === 'woocommerce');
    const reserve = config ? config.safetyBuffer : 0;
    if (!Number.isFinite(reserve) || reserve < 0) throw new BadRequestError('Invalid website stock reserve.');

    const debits = [];
    for (const [id, quantity] of quantities) {
      const variant = tx.findRecordsByFilter(
        'product_variants', 'id = {:id} && account_email = {:tenant} && product.account_email = {:tenant} && product.is_active = true',
        '', 1, 0, { id, tenant: accountEmail }
      )[0];
      const physical = variant ? variant.getFloat('stock_level') : 0;
      const available = config?.isFrozen ? 0 : Math.max(0, Math.floor(physical) - reserve);
      if (!variant || quantity > available) shortages.push({ id, available });
      else debits.push({ variant, quantity, physical });
    }

    if (referenceId === undefined || shortages.length) return;
    const movements = tx.findCollectionByNameOrId('stock_movements');
    for (const { variant, quantity, physical } of debits) {
      variant.set('stock_level', physical - quantity);
      tx.save(variant);
      const movement = new Record(movements);
      movement.set('variant', variant.id);
      movement.set('account_email', accountEmail);
      movement.set('movement_type', 'sale');
      movement.set('quantity', -quantity);
      movement.set('reference_id', referenceId);
      movement.set('source', 'storefront');
      movement.set('notes', notes || `Storefront order ${referenceId}`);
      tx.save(movement);
    }
    if (order.getString('status') === 'draft') {
      order.set('status', 'confirmed');
      tx.save(order);
    }
  });

  return e.json(200, { shortages });
}, $apis.requireAuth('_superusers'));
