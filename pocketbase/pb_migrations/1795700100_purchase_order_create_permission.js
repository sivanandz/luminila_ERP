/// <reference path="../pb_data/types.d.ts" />

const COLLECTIONS = ['purchase_orders', 'purchase_order_items'];
const GRANTS = 'purchase_order_creators';
const SUFFIX = `) && @request.auth.id != "" && @collection.${GRANTS}.user ?= @request.auth.id`;

migrate((app) => {
  // PocketBase 0.25 rules cannot test membership in a nested JSON array.
  // Derive the grants from the live role links so permission changes take
  // effect immediately. The view has no public API rules.
  const creators = new Collection({
    type: 'view',
    name: GRANTS,
    viewQuery: `
      SELECT link.id AS id, link.user AS user
      FROM user_roles AS link
      JOIN users AS member ON member.id = link.user
      JOIN roles AS role ON role.id = link.role
      WHERE link.account_email != ''
        AND link.account_email = coalesce(nullif(member.account_email, ''), member.email)
        AND (role.is_system = true OR role.account_email = '' OR role.account_email = link.account_email)
        AND (
          (role.is_system = true AND lower(trim(role.name)) IN ('admin', 'super admin'))
          OR (
            json_type(role.permissions, '$.purchase_orders') = 'array'
            AND EXISTS (
              SELECT 1 FROM json_each(role.permissions, '$.purchase_orders')
              WHERE type = 'text' AND value = 'create'
            )
          )
        )
    `,
  });
  app.save(creators);

  for (const name of COLLECTIONS) {
    const collection = app.findCollectionByNameOrId(name);
    // Preserve the tenant body checks and any existing local restrictions.
    if (collection.createRule == null) continue;
    unmarshal({ createRule: `(${String(collection.createRule)}${SUFFIX}` }, collection);
    app.save(collection);
  }
}, (app) => {
  for (const name of COLLECTIONS) {
    const collection = app.findCollectionByNameOrId(name);
    const rule = String(collection.createRule);
    if (!rule.startsWith('(') || !rule.endsWith(SUFFIX)) continue;
    unmarshal({ createRule: rule.slice(1, -SUFFIX.length) }, collection);
    app.save(collection);
  }
  app.delete(app.findCollectionByNameOrId(GRANTS));
});
