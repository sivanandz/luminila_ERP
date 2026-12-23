/// <reference path="../pb_data/types.d.ts" />

const VIEW = 'metadata_write_grants';
const COLLECTIONS = ['categories', 'product_attributes', 'inventory_locations'];
const MUTATIONS = ['createRule', 'updateRule', 'deleteRule'];

// PocketBase 0.25 doesn't match individual members of nested JSON arrays in
// API rules. Resolve exact permissions from the live, tenant-scoped role links.
const grants = (resource, action) => `EXISTS (
  SELECT 1 FROM json_each(r.permissions, '$.${resource}')
  WHERE json_type(r.permissions, '$.${resource}') = 'array'
    AND type = 'text' AND value = '${action}'
)`;

function guard(collection, rule) {
  const owner = rule === 'createRule' ? '@request.body.account_email' : 'account_email';
  const settings = `@collection.${VIEW}.settings_user ?= @request.auth.id`;
  const capability = collection === 'categories' && rule === 'createRule'
    ? `(${settings} || @collection.${VIEW}.product_creator ?= @request.auth.id)`
    : settings;
  return `@request.auth.id != "" && ${owner} != "" && (`
    + `${owner} = @request.auth.account_email || (@request.auth.account_email = "" && ${owner} = @request.auth.email))`
    + (rule === 'updateRule' ? ' && @request.body.account_email:isset = false' : '')
    + ` && ${capability}`;
}

migrate((app) => {
  const admin = "(r.is_system = true AND lower(trim(r.name)) IN ('admin', 'super admin'))";
  app.save(new Collection({
    name: VIEW,
    type: 'view',
    viewQuery: `
      SELECT l.id,
        json_quote(CASE WHEN ${admin} OR ${grants('settings', 'update')} THEN l.user END) AS settings_user,
        json_quote(CASE WHEN ${grants('products', 'create')} THEN l.user END) AS product_creator
      FROM user_roles AS l
      JOIN users AS u ON u.id = l.user
        AND l.account_email = COALESCE(NULLIF(u.account_email, ''), u.email)
        AND l.account_email != ''
      JOIN roles AS r ON r.id = l.role
        AND (r.is_system = true OR r.account_email = l.account_email)
      WHERE u.is_active = true
    `,
  }));

  for (const name of COLLECTIONS) {
    const col = app.findCollectionByNameOrId(name);
    const rules = {};
    for (const kind of MUTATIONS) {
      if (col[kind] == null) continue; // Preserve superuser-only access.
      const prior = String(col[kind]);
      rules[kind] = prior ? `(${prior}) && ${guard(name, kind)}` : guard(name, kind);
    }
    unmarshal(rules, col);
    app.save(col);
  }
}, (app) => {
  for (const name of COLLECTIONS) {
    const col = app.findCollectionByNameOrId(name);
    const rules = {};
    for (const kind of MUTATIONS) {
      if (col[kind] == null) continue;
      const current = String(col[kind]);
      const clause = guard(name, kind);
      const suffix = `) && ${clause}`;
      if (current === clause) rules[kind] = '';
      else if (current.startsWith('(') && current.endsWith(suffix)) {
        rules[kind] = current.slice(1, -suffix.length);
      }
    }
    unmarshal(rules, col);
    app.save(col);
  }
  app.delete(app.findCollectionByNameOrId(VIEW));
});
