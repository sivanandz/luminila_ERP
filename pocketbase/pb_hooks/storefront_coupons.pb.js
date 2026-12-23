/// <reference path="../pb_data/types.d.ts" />

// Only the ERP's server client may supply a validated cart and order payload.
routerAdd('POST', '/api/luminila/storefront/coupon', (e) => {
  const { action, tenant, code, customerId, phone, lines, order, orderId, quote, gatewayOrderId } = e.requestInfo().body;
  if (!tenant) throw new BadRequestError('A store account is required.');

  const evaluate = (app) => {
    const none = { discountId: '', amount: 0 };
    const subtotal = lines.reduce((sum, line) => sum + line.quantity * line.unit_price, 0);
    const count = lines.reduce((sum, line) => sum + line.quantity, 0);
    const [coupon] = app.findRecordsByFilter(
      'discounts', 'account_email = {:tenant} && code = {:code}', '-is_active,id', 1, 0, { tenant, code }
    );
    if (!coupon) {
      if (code === 'FESTIVE10' && subtotal >= 1499) return { ...none, amount: Math.round(subtotal * 0.10) };
      if (code === 'MYCART49' && subtotal >= 799) return { ...none, amount: 49 };
      return none;
    }

    const n = (field) => coupon.getFloat(field);
    const s = (field) => coupon.getString(field);
    const start = s('valid_from') || s('start_date');
    const end = s('valid_until') || s('end_date');
    const now = Date.now();
    const limit = n('usage_limit') || n('max_uses');
    if (!coupon.getBool('is_active') ||
        (start && !(Date.parse(start) <= now)) || (end && !(Date.parse(end) >= now)) ||
        subtotal < (n('min_order_value') || n('min_purchase')) || count < n('min_items') ||
        (limit > 0 && n('used_count') + 1 > limit)) return none;

    const [customer] = app.findRecordsByFilter(
      'customers', 'account_email = {:tenant} && id = {:customerId}', '', 1, 0, { tenant, customerId }
    );
    const mobile = /^(?:\+?91)?([6-9]\d{9})$/.exec((customer?.getString('phone') || '').replace(/[\s().-]/g, ''));
    if (!mobile || mobile[1] !== phone) throw new ForbiddenError('The customer session no longer matches this profile.');

    const appliesTo = s('applies_to');
    if (appliesTo === 'customer_type') {
      const allowed = JSON.parse(s('applies_to_ids') || 'null');
      const type = customer.getString('customer_type');
      if (!type || !Array.isArray(allowed) || !allowed.includes(type)) return none;
    } else if (appliesTo && appliesTo !== 'all') {
      // Storefront has no allocation rules for category or product coupons.
      return none;
    }

    const perCustomer = n('per_customer_limit');
    if (perCustomer > 0) {
      // Include older storefront uses missing the customer relation and uses
      // recorded against duplicate CRM profiles for the same verified phone.
      const used = app.findRecordsByFilter(
        'discount_usage',
        'account_email = {:tenant} && discount = {:discount} && ' +
          '(customer = {:customerId} || order.customer = {:customerId} || ' +
          'order.customer_phone ~ {:suffix} || customer.phone ~ {:suffix})',
        '', Math.ceil(perCustomer), 0, { tenant, discount: coupon.id, customerId, suffix: '%' + phone }
      );
      if (used.length + 1 > perCustomer) return none;
    }

    const type = s('discount_type') || s('type') || 'percentage';
    let amount;
    if (type === 'percentage') {
      const raw = Math.round(subtotal * n('value') / 100);
      const max = n('max_discount');
      amount = max > 0 ? Math.min(raw, max) : raw;
    } else if (type === 'fixed') {
      amount = n('value');
    } else {
      return none;
    }
    return { discountId: coupon.id, amount: Math.max(0, Math.min(subtotal, amount)) };
  };

  if (action === 'quote') return e.json(200, evaluate(e.app));

  let result;
  e.app.runInTransaction((tx) => {
    if (action === 'cancel' || action === 'link_gateway') {
      const [saved] = tx.findRecordsByFilter(
        'sales_orders', 'id = {:orderId} && account_email = {:tenant} && capture_source = "storefront"',
        '', 1, 0, { orderId, tenant }
      );
      if (!saved) throw new NotFoundError();
      if (action === 'link_gateway') {
        // Cancellation and payment attachment must serialize: once the
        // redemption is released, no retry may expose a payable gateway order.
        if (saved.getString('status') === 'cancelled' ||
            saved.getString('payment_method') !== 'razorpay_online' || !gatewayOrderId) {
          throw new BadRequestError('This order cannot accept a payment link.');
        }
        const previous = saved.getString('gateway_order_id');
        if (!previous) {
          saved.set('gateway', 'razorpay');
          saved.set('gateway_order_id', gatewayOrderId);
          tx.save(saved);
        }
        result = { gatewayOrderId: previous || gatewayOrderId };
        return;
      }
      // A gateway link may have been committed even if its HTTP response was lost.
      if (saved.getString('gateway_order_id') || saved.getString('payment_status') === 'PAID') return;
      const uses = tx.findRecordsByFilter(
        'discount_usage', 'order = {:orderId} && account_email = {:tenant}', '', 0, 0, { orderId, tenant }
      );
      for (const usage of uses) {
        const [coupon] = tx.findRecordsByFilter(
          'discounts', 'id = {:id} && account_email = {:tenant}', '', 1, 0, { id: usage.getString('discount'), tenant }
        );
        if (coupon) {
          coupon.set('used_count', Math.max(0, coupon.getFloat('used_count') - 1));
          tx.save(coupon);
        }
        tx.delete(usage);
      }
      saved.set('status', 'cancelled');
      tx.save(saved);
      return;
    }

    if (action !== 'commit' || !lines.length || order.capture_source !== 'storefront') throw new BadRequestError();
    const existing = tx.findRecordsByFilter(
      'sales_orders', 'account_email = {:tenant} && order_number = {:number}', '', 1, 0, { tenant, number: order.order_number }
    );
    if (existing.length) {
      result = { code: 'CHECKOUT_ALREADY_SUBMITTED' };
      return;
    }

    // PocketBase serializes writers. Recheck policy and both caps inside the
    // same transaction that inserts the order, lines and redemption.
    const current = evaluate(tx);
    if (current.amount !== quote.amount || current.discountId !== quote.discountId ||
        current.amount <= 0 || current.amount !== order.discount_total) {
      result = { code: 'CHECKOUT_COUPON_CHANGED' };
      return;
    }
    const save = (name, data) => {
      const record = new Record(tx.findCollectionByNameOrId(name));
      for (const key of Object.keys(data)) record.set(key, data[key]);
      tx.save(record);
      return record;
    };
    const saved = save('sales_orders', { ...order, account_email: tenant, customer: customerId });
    for (const line of lines) {
      save('sales_order_items', { ...line, account_email: tenant, order: saved.id });
    }
    if (current.discountId) {
      const coupon = tx.findRecordById('discounts', current.discountId);
      coupon.set('used_count', coupon.getFloat('used_count') + 1);
      tx.save(coupon);
      save('discount_usage', {
        account_email: tenant,
        discount: coupon.id,
        customer: customerId,
        order: saved.id,
        order_value: order.subtotal,
        discount_amount: current.amount,
        amount_saved: current.amount,
      });
    }
    result = { id: saved.id };
  });
  return e.json(result?.code ? 409 : 200, result || {});
}, $apis.requireSuperuserAuth());
