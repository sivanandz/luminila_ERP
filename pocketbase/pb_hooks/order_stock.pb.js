/// <reference path="../pb_data/types.d.ts" />

routerAdd('POST', '/api/luminila/orders/{id}/deduct-stock', (e) => {
  const action = e.requestInfo().body.action;
  if (!['confirm', 'estimate', 'proforma', 'invoice'].includes(action)) {
    throw new BadRequestError('Invalid order stock action.');
  }

  const orderId = e.request.pathValue('id');
  e.app.runInTransaction((tx) => {
    const order = tx.findRecordsByFilter('sales_orders', 'id = {:id}', '', 1, 0, { id: orderId })[0];
    if (!order) throw new NotFoundError();

    const tenant = order.getString('account_email');
    const info = e.requestInfo();
    if (!tenant || (!e.hasSuperuserAuth() && tenant !== (e.auth.getString('account_email') || e.auth.email()))) {
      throw new NotFoundError();
    }

    const transition = action === 'invoice' ? {} : action === 'confirm'
      ? { status: 'confirmed' }
      : { order_type: 'sales_order', status: 'confirmed', order_date: new Date().toISOString() };
    const allowed = (record, rule, body) => {
      // Use the current collection rule with the exact body of the intended
      // write, rather than the body supplied to this endpoint.
      info.body = body;
      return tx.canAccessRecord(record, info, rule);
    };
    if (!allowed(order, order.collection().updateRule, transition)) {
      throw new ForbiddenError('Order update permission is required.');
    }

    const type = order.getString('order_type');
    const status = order.getString('status');
    const completed = tx.findRecordsByFilter('order_stock_deductions', 'order = {:id}', '', 1, 0, { id: orderId })[0];
    if (status === 'confirmed' && type === 'sales_order' && (completed || action === 'confirm')) return;
    if (action === 'confirm' || action === 'invoice') {
      if (type !== 'sales_order' || status !== 'draft') {
        throw new BadRequestError('Only a draft Sales Order can reserve stock here.');
      }
    } else if (type !== action || status === 'cancelled') {
      throw new BadRequestError('This order is no longer eligible for conversion.');
    }

    if (!completed) {
      const owned = (collection, filter, params, limit = 0, sort = '') => tx.findRecordsByFilter(
        collection, `account_email = {:tenant} && (${filter})`, sort, limit, 0, { ...params, tenant },
      );
      const targets = new Map();
      const add = (record, quantity, name) => {
        if (!Number.isFinite(quantity) || quantity <= 0) throw new BadRequestError('Invalid stock quantity.');
        const key = `${record.collection().name}:${record.id}`;
        const target = targets.get(key);
        if (target) target.quantity += quantity;
        else targets.set(key, { record, quantity, name });
      };
      const lines = tx.findRecordsByFilter('sales_order_items', 'order = {:id}', '', 0, 0, { id: orderId });
      for (const line of lines) {
        if (line.getString('account_email') !== tenant) {
          throw new BadRequestError('Order lines need to be reconciled with the order account.');
        }
        const productId = line.getString('product');
        const rawQuantity = line.getFloat('quantity');
        if (!productId || rawQuantity <= 0) continue;
        const quantity = Math.floor(rawQuantity);
        if (quantity < 1) throw new BadRequestError('Invalid stock quantity.');
        const product = owned('products', 'id = {:id}', { id: productId }, 1)[0];
        if (!product) throw new BadRequestError('Order product is unavailable.');
        const name = line.getString('description') || product.getString('name') || productId;

        // Match the channel stock resolver: bundles consume components,
        // otherwise an explicit variant, a sole variant, or the legacy product.
        const bundle = product.getBool('is_bundle') ? JSON.parse(product.getString('bundle_items') || 'null') : null;
        if (Array.isArray(bundle) && bundle.length) {
          for (const component of bundle) {
            const componentProduct = component.product_id;
            const variant = component.variant_id
              ? owned('product_variants', 'id = {:id}', { id: component.variant_id }, 1)[0]
              : componentProduct && owned('product_variants', 'product = {:id}', { id: componentProduct }, 1, 'id')[0];
            if (!variant || (componentProduct && variant.getString('product') !== componentProduct)) {
              throw new BadRequestError('A bundle component variant is unavailable.');
            }
            add(variant, quantity * (Number(component.quantity) || 1), component.name || name);
          }
        } else {
          const variantId = line.getString('variant');
          const variants = variantId
            ? owned('product_variants', 'product = {:id} && id = {:variant}', { id: productId, variant: variantId }, 1)
            : owned('product_variants', 'product = {:id}', { id: productId }, 2);
          if ((variantId && variants.length === 0) || variants.length > 1) {
            throw new BadRequestError(`Select a valid variant for ${name}.`);
          }
          add(variants[0] || product, quantity, name);
        }
      }

      // Old audit claims are not evidence. A pre-cutover sale movement may
      // indicate debited stock, so surface it for reconciliation rather than
      // silently accepting or repeating the old nontransactional write.
      if (owned('stock_movements', 'reference_id = {:id} && movement_type = "sale"', { id: orderId }, 1).length) {
        throw new BadRequestError('This order has existing stock movements. Reconcile them before retrying.');
      }

      for (const { record, quantity, name } of targets.values()) {
        const available = record.getFloat('stock_level');
        const stock = available - quantity;
        if (!allowed(record, record.collection().updateRule, { stock_level: stock })) {
          throw new ForbiddenError('Stock update permission is required.');
        }
        if (stock < 0) throw new BadRequestError(`Insufficient stock for ${name}: ${available} available, ${quantity} requested.`);
        record.set('stock_level', stock);
        tx.save(record);

        if (record.collection().name === 'product_variants') {
          const movement = new Record(tx.findCollectionByNameOrId('stock_movements'));
          const body = {
            variant: record.id, movement_type: 'sale', quantity: -quantity,
            reference_id: orderId, source: 'pos', account_email: tenant,
            notes: `B2B Sales Order ${order.getString('order_number') || orderId}`,
          };
          for (const [field, value] of Object.entries(body)) movement.set(field, value);
          tx.save(movement);
          // Evaluate the create rule against the resulting row. A denial
          // rolls back this row and every other write in this transaction.
          if (!allowed(movement, movement.collection().createRule, body)) {
            throw new ForbiddenError('Stock movement creation permission is required.');
          }
        }
      }
      if (targets.size) {
        const marker = new Record(tx.findCollectionByNameOrId('order_stock_deductions'));
        marker.set('order', orderId);
        tx.save(marker);
      }
    }

    if (action !== 'invoice') {
      for (const [field, value] of Object.entries(transition)) order.set(field, value);
      tx.save(order);
    }
  });

  return e.json(200, { success: true });
}, $apis.requireAuth('users', '_superusers'));
