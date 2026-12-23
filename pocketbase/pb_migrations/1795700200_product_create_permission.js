/// <reference path="../pb_data/types.d.ts" />

const GRANTS = 'product_create_grants';

function userSession(app) {
  const users = app.findCollectionByNameOrId('users');
  return `@request.auth.id != "" && @request.auth.collectionId = "${users.id}"`;
}

function productGuard(app) {
  return `${userSession(app)} && @collection.${GRANTS}.id ?= @request.auth.id`;
}

migrate((app) => {
  // Resolve exact permissions from live role links (as in the PO create rule).
  // The view only exposes the caller's own grant for import preflight checks.
  app.save(new Collection({
    type: 'view',
    name: GRANTS,
    listRule: `${userSession(app)} && id = @request.auth.id`,
    viewQuery: `
      SELECT member.id AS id
      FROM users AS member
      WHERE member.is_active = true AND (
        member.email = coalesce(nullif(member.account_email, ''), member.email)
        OR EXISTS (
          SELECT 1
          FROM user_roles AS link
          JOIN roles AS role ON role.id = link.role
          WHERE link.user = member.id
            AND link.account_email != ''
            AND link.account_email = coalesce(nullif(member.account_email, ''), member.email)
            AND (role.is_system = true OR role.account_email = '' OR role.account_email = link.account_email)
            AND (
              (role.is_system = true AND lower(trim(role.name)) IN ('admin', 'super admin'))
              OR (
                json_type(role.permissions, '$.products') = 'array'
                AND EXISTS (
                  SELECT 1 FROM json_each(role.permissions, '$.products')
                  WHERE type = 'text' AND value = 'create'
                )
              )
            )
        )
      )
    `,
  }));

  const products = app.findCollectionByNameOrId('products');
  if (products.createRule == null) return;
  const prior = String(products.createRule);
  const guard = productGuard(app);
  unmarshal({ createRule: prior ? `(${prior}) && ${guard}` : guard }, products);
  app.save(products);
}, (app) => {
  const products = app.findCollectionByNameOrId('products');
  const rule = String(products.createRule);
  const guard = productGuard(app);
  const suffix = `) && ${guard}`;
  if (rule === guard || (rule.startsWith('(') && rule.endsWith(suffix))) {
    unmarshal({ createRule: rule === guard ? '' : rule.slice(1, -suffix.length) }, products);
    app.save(products);
  }
  app.delete(app.findCollectionByNameOrId(GRANTS));
});
