/// <reference path="../pb_data/types.d.ts" />

// Extend the settings rules from 1795500000 on both fresh and existing databases.
const VIEW = 'inventory_settings_writers';

const unprotected = (key) =>
  `(${key} != "omnichannel_buffer_configs" && ${key} != "product_gallery_angles")`;

const canWrite = (tenant) =>
  `(${tenant} != "" && (${tenant} = @request.auth.email || (` +
  `@collection.${VIEW}:writer.user_id ?= @request.auth.id && ` +
  `@collection.${VIEW}:writer.tenant_email ?= ${tenant})))`;

const existing = `(${unprotected('key')} || ${canWrite('account_email')})`;
const incoming = (tenant) => `(${unprotected('@request.body.key')} || ${canWrite(tenant)})`;
// PocketBase resolves field modifiers before evaluating @request.body.

const guards = {
  createRule: `${incoming('@request.body.account_email')}`,
  updateRule: `${existing} && ${incoming('account_email')}`,
  deleteRule: existing,
};

migrate((app) => {
  // View has no public API rules. Expand JSON arrays in SQLite so a grant
  // matches an exact permission on the caller's own tenant role link.
  const writers = new Collection({ type: 'view', name: VIEW });
  writers.viewQuery = `
    SELECT ur.id, ur.user AS user_id, ur.account_email AS tenant_email
    FROM user_roles ur
    JOIN roles r ON r.id = ur.role
    WHERE (r.is_system = true OR r.account_email = '' OR r.account_email = ur.account_email)
      AND (
        (r.is_system = true AND lower(trim(r.name)) IN ('admin', 'super admin'))
        OR EXISTS (
          SELECT 1 FROM json_each(r.permissions, '$.inventory')
          WHERE json_type(r.permissions, '$.inventory') = 'array' AND value = 'update'
        )
        OR EXISTS (
          SELECT 1 FROM json_each(r.permissions, '$.settings')
          WHERE json_type(r.permissions, '$.settings') = 'array' AND value = 'update'
        )
      )
  `;
  app.save(writers);

  const settings = app.findCollectionByNameOrId('store_settings');
  for (const [rule, guard] of Object.entries(guards)) {
    settings[rule] = `(${settings[rule]}) && ${guard}`;
  }
  app.save(settings);
}, (app) => {
  const settings = app.findCollectionByNameOrId('store_settings');
  for (const [rule, guard] of Object.entries(guards)) {
    const suffix = `) && ${guard}`;
    const current = String(settings[rule]);
    if (!current.startsWith('(') || !current.endsWith(suffix)) {
      throw new Error(`Cannot roll back modified store_settings.${rule}`);
    }
    settings[rule] = current.slice(1, -suffix.length);
  }
  app.save(settings);
  app.delete(app.findCollectionByNameOrId(VIEW));
});
