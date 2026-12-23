/// <reference path="../pb_data/types.d.ts" />

const GRANTS = 'vendor_delete_grants';
const CAN_DELETE =
  '@request.auth.id != "" && ' +
  '@collection.vendor_delete_grants.user_id ?= @request.auth.id && ' +
  '@collection.vendor_delete_grants.account_email ?= account_email';
const SUFFIX = ') && (' + CAN_DELETE + ')';

migrate((app) => {
  // A locked view gives the rule exact JSON array membership, keeping custom
  // role grants in sync without copying or matching substrings of permissions.
  const grants = new Collection({
    name: GRANTS,
    type: 'view',
    viewQuery: `
      SELECT link.id, link.user AS user_id, link.account_email
      FROM user_roles AS link
      JOIN roles AS role ON role.id = link.role
      WHERE link.account_email != ''
        AND (role.is_system = TRUE OR role.account_email IN ('', link.account_email))
        AND (
          (role.is_system = TRUE AND lower(trim(role.name)) IN ('admin', 'super admin'))
          OR (
            json_type(role.permissions, '$.vendors') = 'array'
            AND EXISTS (
              SELECT 1 FROM json_each(role.permissions, '$.vendors') AS permission
              WHERE permission.type = 'text' AND permission.value = 'delete'
            )
          )
        )
    `,
  });
  app.save(grants);

  const vendors = app.findCollectionByNameOrId('vendors');
  // Preserve the tenant filter and any deployment restrictions (including null).
  if (vendors.deleteRule != null) {
    const previous = String(vendors.deleteRule);
    unmarshal({ deleteRule: previous ? '(' + previous + SUFFIX : CAN_DELETE }, vendors);
    app.save(vendors);
  }
}, (app) => {
  const vendors = app.findCollectionByNameOrId('vendors');
  const rule = String(vendors.deleteRule);
  if (rule === CAN_DELETE || (rule.startsWith('(') && rule.endsWith(SUFFIX))) {
    unmarshal({ deleteRule: rule === CAN_DELETE ? '' : rule.slice(1, -SUFFIX.length) }, vendors);
    app.save(vendors);
  }
  app.delete(app.findCollectionByNameOrId(GRANTS));
});
