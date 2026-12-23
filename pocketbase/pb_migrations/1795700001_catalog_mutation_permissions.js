/// <reference path="../pb_data/types.d.ts" />

// Inventory catalog writes use the same action grants as the inventory UI.
// PocketBase 0.25 cannot match individual entries in a nested JSON array in
// collection rules. Project the current role assignments into a locked view
// so permission changes take effect without rewriting users or their tokens.
const CATALOG_FIELDS = { createRule: 'create', updateRule: 'update', deleteRule: 'delete' };
const CATALOG_TENANT = '(account_email = @request.auth.email || account_email = @request.auth.account_email)';
const CATALOG_OWNER =
  '(account_email = @request.auth.email && (@request.auth.account_email = "" || @request.auth.account_email = @request.auth.email))';
const CATALOG_AUTH = '@request.auth.id != "" && @request.auth.email != ""';
const CATALOG_GRANT = (action) =>
  `(${CATALOG_OWNER} || (@collection.catalog_inventory_grants:grant.actor_id ?= @request.auth.id && @collection.catalog_inventory_grants:grant.allow_${action} ?= 1))`;

migrate((app) => {
  const actionColumns = Object.values(CATALOG_FIELDS).map((action) => `CAST(IIF(
    (role.is_system = TRUE AND lower(trim(role.name)) IN ('admin', 'super admin'))
    OR (
      json_type(role.permissions, '$.inventory') = 'array'
      AND EXISTS (
        SELECT 1 FROM json_each(role.permissions, '$.inventory') AS permission
        WHERE permission.type = 'text' AND permission.value = '${action}'
      )
    ), 1, 0) AS INTEGER) AS allow_${action}`);
  app.save(new Collection({
    type: 'view',
    name: 'catalog_inventory_grants',
    viewQuery: `
      SELECT link.id, link.user AS actor_id, ${actionColumns.join(', ')}
      FROM user_roles AS link
      JOIN users AS actor ON actor.id = link.user
      JOIN roles AS role ON role.id = link.role
      WHERE link.account_email = COALESCE(NULLIF(actor.account_email, ''), actor.email)
        AND (role.is_system = TRUE OR role.account_email = '' OR role.account_email = link.account_email)
    `,
  }));

  for (const name of ['products', 'categories']) {
    const collection = app.findCollectionByNameOrId(name);
    const rules = {};
    for (const [field, action] of Object.entries(CATALOG_FIELDS)) {
      if (collection[field] == null) continue; // Preserve a superuser-only rule.
      const guard = action === 'update' ? ' && @request.body.account_email:isset = false' : '';
      // Create rules can check the candidate row, including its stored owner.
      rules[field] = `(${String(collection[field])}) && (${CATALOG_AUTH} && account_email != "" && ${CATALOG_TENANT}${guard} && ${CATALOG_GRANT(action)})`;
    }
    unmarshal(rules, collection);
    app.save(collection);
  }
}, (app) => {
  for (const name of ['products', 'categories']) {
    const collection = app.findCollectionByNameOrId(name);
    const rules = {};
    for (const field of Object.keys(CATALOG_FIELDS)) {
      const rule = collection[field] == null ? '' : String(collection[field]);
      const boundary = rule.indexOf(`) && (${CATALOG_AUTH} && account_email != "" && `);
      if (rule.startsWith('(') && boundary !== -1) rules[field] = rule.slice(1, boundary);
    }
    unmarshal(rules, collection);
    app.save(collection);
  }
  app.delete(app.findCollectionByNameOrId('catalog_inventory_grants'));
});
