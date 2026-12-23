/// <reference path="../pb_data/types.d.ts" />

// Public storefront reads select this key regardless of category. Reserve it
// for the capability-checked publishing route, which writes as a superuser.
const STOREFRONT_ROW = 'key != "storefront_content"';
const STOREFRONT_BODY = '@request.body.key != "storefront_content"';
const STOREFRONT_WRITE_GUARDS = {
  createRule: STOREFRONT_BODY,
  updateRule: `${STOREFRONT_ROW} && (@request.body.key:isset = false || ${STOREFRONT_BODY})`,
  deleteRule: STOREFRONT_ROW,
};

migrate((app) => {
  const col = app.findCollectionByNameOrId('store_settings');
  for (const [kind, guard] of Object.entries(STOREFRONT_WRITE_GUARDS)) {
    if (col[kind] == null) continue;
    const prior = String(col[kind]);
    col[kind] = prior ? `(${prior}) && ${guard}` : guard;
  }
  app.save(col);
}, (app) => {
  const col = app.findCollectionByNameOrId('store_settings');
  for (const [kind, guard] of Object.entries(STOREFRONT_WRITE_GUARDS)) {
    const rule = String(col[kind]);
    const suffix = `) && ${guard}`;
    if (rule === guard) col[kind] = '';
    else if (rule.startsWith('(') && rule.endsWith(suffix)) col[kind] = rule.slice(1, -suffix.length);
  }
  app.save(col);
});
