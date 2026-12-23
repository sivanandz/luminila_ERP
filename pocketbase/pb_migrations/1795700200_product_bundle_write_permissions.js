/// <reference path="../pb_data/types.d.ts" />

const VIEW = 'product_bundle_write_grants';
const ACTIONS = { createRule: 'create', updateRule: 'update' };

function guard(rule) {
  const owner = rule === 'createRule' ? '@request.body.account_email' : 'account_email';
  const grant = `@collection.${VIEW}.${ACTIONS[rule]}_user ?= @request.auth.id`;
  return '((@request.body.is_bundle:isset = false && @request.body.bundle_items:isset = false) || '
    + `(@request.auth.id != "" && @request.auth.is_active = true && ${owner} != "" && (${owner} = @request.auth.account_email || `
    + `(@request.auth.account_email = "" && ${owner} = @request.auth.email)) && (${owner} = @request.auth.email || ${grant})))`;
}

migrate((app) => {
  // Use the same live tenant role links and exact JSON membership as the
  // metadata write grants. Ordinary product and stock updates keep their rules.
  const grant = (action) => `json_quote(CASE WHEN
    (r.is_system = true AND lower(trim(r.name)) IN ('admin', 'super admin'))
    OR EXISTS (
      SELECT 1 FROM json_each(r.permissions, '$.products')
      WHERE json_type(r.permissions, '$.products') = 'array'
        AND type = 'text' AND value = '${action}'
    ) THEN l.user END) AS ${action}_user`;
  app.save(new Collection({
    name: VIEW,
    type: 'view',
    viewQuery: `
      SELECT l.id, ${grant('create')}, ${grant('update')}
      FROM user_roles AS l
      JOIN users AS u ON u.id = l.user
        AND l.account_email = COALESCE(NULLIF(u.account_email, ''), u.email)
        AND l.account_email != ''
      JOIN roles AS r ON r.id = l.role
        AND (r.is_system = true OR r.account_email = l.account_email)
      WHERE u.is_active = true
    `,
  }));

  const products = app.findCollectionByNameOrId('products');
  const rules = {};
  for (const rule of Object.keys(ACTIONS)) {
    if (products[rule] == null) continue;
    const prior = String(products[rule]);
    rules[rule] = prior ? `(${prior}) && ${guard(rule)}` : guard(rule);
  }
  unmarshal(rules, products);
  app.save(products);
}, (app) => {
  const products = app.findCollectionByNameOrId('products');
  const rules = {};
  for (const rule of Object.keys(ACTIONS)) {
    if (products[rule] == null) continue;
    const current = String(products[rule]);
    const clause = guard(rule);
    const suffix = `) && ${clause}`;
    if (current === clause) rules[rule] = '';
    else if (current.startsWith('(') && current.endsWith(suffix)) {
      rules[rule] = current.slice(1, -suffix.length);
    }
  }
  unmarshal(rules, products);
  app.save(products);
  app.delete(app.findCollectionByNameOrId(VIEW));
});
