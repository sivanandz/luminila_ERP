/// <reference path="../pb_data/types.d.ts" />

// PocketBase 0.25 rules cannot test exact membership in a nested JSON array.
const WRITERS = 'stock_discrepancy_writers';
const TENANT = (field) =>
  `(${field} = @request.auth.account_email || (@request.auth.account_email = "" && ${field} = @request.auth.email))`;
const CAN_WRITE = `@request.auth.id != "" && @collection.${WRITERS}.id ?= @request.auth.id`;

migrate((app) => {
  // Private view shared by the CRUD rules and the resolution endpoint. A grant
  // must come from a role linked to this user in their own tenant.
  const writers = new Collection({
    type: 'view',
    name: WRITERS,
    viewQuery: `
      SELECT u.id FROM users u
      WHERE u.is_active = true AND (
        u.email = coalesce(nullif(u.account_email, ''), u.email)
        OR EXISTS (
          SELECT 1 FROM user_roles link JOIN roles r ON r.id = link.role
          WHERE link.user = u.id AND link.account_email = u.account_email
            AND (r.is_system = true OR r.account_email = u.account_email)
            AND (
              (r.is_system = true AND lower(trim(r.name)) IN ('admin', 'super admin'))
              OR (
                json_type(r.permissions, '$.inventory') = 'array'
                AND EXISTS (
                  SELECT 1 FROM json_each(r.permissions, '$.inventory') p
                  WHERE p.type = 'text' AND p.value = 'update'
                )
              )
            )
        )
      )`,
  });
  app.save(writers);

  const collection = app.findCollectionByNameOrId('stock_discrepancies');
  unmarshal({
    createRule: `${CAN_WRITE} && account_email != "" && ${TENANT('account_email')} && status = "active"`,
    updateRule: null, // Resolution goes through the transactional endpoint.
    deleteRule: `${CAN_WRITE} && account_email != "" && ${TENANT('account_email')}`,
  }, collection);
  app.save(collection);
}, (app) => {
  const collection = app.findCollectionByNameOrId('stock_discrepancies');
  const member = '@request.auth.id != "" && (account_email = @request.auth.email || account_email = @request.auth.account_email)';
  unmarshal({
    createRule: '@request.auth.id != "" && (@request.body.account_email:isset = false || (@request.body.account_email = @request.auth.email || @request.body.account_email = @request.auth.account_email))',
    updateRule: `(${member} && status = "active") && @request.body.account_email:isset = false`,
    deleteRule: member,
  }, collection);
  app.save(collection);
  app.delete(app.findCollectionByNameOrId(WRITERS));
});
