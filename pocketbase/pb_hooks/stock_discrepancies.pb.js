/// <reference path="../pb_data/types.d.ts" />

routerAdd('POST', '/api/luminila/discrepancies/{id}/resolve', (e) => {
  const { action, quantity, note, account_email } = e.requestInfo().body;
  if (!['replacement_received', 'repaired', 'written_off'].includes(action)) {
    throw new BadRequestError('Invalid resolution action.');
  }
  if (quantity !== undefined && (!Number.isFinite(quantity) || quantity <= 0)) {
    throw new BadRequestError('Resolution quantity must be greater than zero.');
  }
  if (note !== undefined && typeof note !== 'string') {
    throw new BadRequestError('Invalid resolution note.');
  }

  const auth = e.auth;
  const superuser = e.hasSuperuserAuth();
  const tenant = superuser ? account_email : auth.getString('account_email') || auth.email();
  if (typeof tenant !== 'string' || !tenant) throw new ForbiddenError('No tenant account resolved.');

  let resolved;
  e.app.runInTransaction((tx) => {
    if (!superuser && !tx.findRecordsByFilter('stock_discrepancy_writers', 'id = {:id}', '', 1, 0, { id: auth.id }).length) {
      throw new ForbiddenError('Inventory update permission is required.');
    }
    const [record] = tx.findRecordsByFilter(
      'stock_discrepancies', 'id = {:id} && account_email = {:tenant}', '', 1, 0,
      { id: e.request.pathValue('id'), tenant }
    );
    if (!record) throw new NotFoundError();
    if (record.getString('status') !== 'active') {
      throw new BadRequestError('This discrepancy has already been resolved.');
    }

    const remaining = record.getFloat('quantity');
    const applied = quantity === undefined ? remaining : quantity;
    if (applied <= 0 || applied > remaining) {
      throw new BadRequestError('Resolution quantity exceeds the remaining quarantine. Refresh and try again.');
    }
    const left = remaining - applied;
    const writeOff = action === 'written_off';
    const actor = auth.getString('name') || auth.email();

    // Never credit a variant from another tenant, even if an old discrepancy
    // has an invalid relation. Preserve the SKU fallback for orphaned flags.
    const owned = (collection, filter, params, sort = '') => tx.findRecordsByFilter(
      collection, `account_email = {:tenant} && (${filter})`, sort, 1, 0, { ...params, tenant }
    )[0];
    const variantId = record.getString('variant');
    let variant = variantId ? owned('product_variants', 'id = {:id}', { id: variantId }) : null;
    const productId = record.getString('product');
    const product = productId ? owned('products', 'id = {:id}', { id: productId }) : null;
    if (!variant) {
      const skuProduct = owned('products', 'sku = {:sku}', { sku: record.getString('sku') });
      if (skuProduct) variant = owned('product_variants', 'product = {:id}', { id: skuProduct.id }, '-stock_level');
    }
    if (!variant && !writeOff) throw new BadRequestError('No matching inventory variant to restore.');

    record.set('variant', variant ? variant.id : '');
    record.set('product', product ? product.id : '');
    record.set('resolved_by', actor);
    record.set('resolution_note', note || '');
    if (left === 0) {
      record.set('status', 'resolved');
      record.set('resolved_at', new Date().toISOString());
      record.set('resolution_action', action);
    } else {
      record.set('quantity', left);
    }
    tx.save(record);

    if (variant) {
      if (!writeOff) {
        variant.set('stock_level', variant.getFloat('stock_level') + applied);
        tx.save(variant);
      }
      const movement = new Record(tx.findCollectionByNameOrId('stock_movements'));
      movement.set('account_email', tenant);
      movement.set('variant', variant.id);
      movement.set('movement_type', writeOff ? 'adjustment' : 'restock');
      movement.set('quantity', writeOff ? 0 : applied);
      movement.set('reference_id', record.id);
      movement.set('source', writeOff ? 'discrepancy_write_off' : 'replacement_arrival');
      movement.set('notes', `${action}: ${applied} units of ${record.getString('sku')}; ${left} remain quarantined. ${note || ''}`);
      tx.save(movement);
    }
    resolved = record;
  });

  return e.json(200, resolved);
}, $apis.requireAuth('users', '_superusers'));
