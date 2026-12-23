/// <reference path="../pb_data/types.d.ts" />

onRecordUpdateRequest((e) => {
  const original = e.record.original();
  // Check the loaded record so alternate request field setters are covered.
  // Manual recording also stores the transporter ID in invoice notes.
  const fields = [
    'eway_bill_no', 'eway_bill_date', 'eway_bill_valid_until', 'eway_bill_status',
    'vehicle_number', 'notes',
  ];
  if (e.hasSuperuserAuth() || !fields.some((field) => original.getString(field) !== e.record.getString(field))) {
    return e.next();
  }

  const tenant = original.getString('account_email');
  const caller = e.auth;
  if (tenant && caller && caller.getBool('is_active') && tenant === (caller.getString('account_email') || caller.email())) {
    const links = e.app.findRecordsByFilter(
      'user_roles', 'user = {:user} && account_email = {:tenant}', '', 0, 0,
      { user: caller.id, tenant },
    );
    for (const link of links) {
      const [role] = e.app.findRecordsByFilter('roles', 'id = {:id}', '', 1, 0, { id: link.getString('role') });
      if (!role) continue;
      const system = role.getBool('is_system');
      const roleTenant = role.getString('account_email');
      if (!system && roleTenant && roleTenant !== tenant) continue;
      if (system && ['admin', 'super admin'].includes(role.getString('name').trim().toLowerCase())) return e.next();
      const actions = JSON.parse(role.getString('permissions') || '{}')?.invoices;
      if (Array.isArray(actions) && actions.includes('update')) return e.next();
    }
  }
  throw new ForbiddenError('Invoice update permission is required.');
}, 'invoices');
