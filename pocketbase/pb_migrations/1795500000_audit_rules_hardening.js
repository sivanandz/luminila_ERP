/// <reference path="../pb_data/types.d.ts" />

/**
 * Audit 2026-11-23, finding SYS-2. Every change below was reproduced against a
 * freshly migrated database before it was made; src/scripts/test-pb-rules.ts
 * pins the result with real user tokens (owner, Admin, Manager, Staff, custom
 * role, Viewer, role-less, another tenant's Admin).
 *
 * 2.1  customers / invoices / sales_orders: the Admin branch of deleteRule had
 *      no tenant clause, so any tenant's Admin could delete another tenant's rows.
 * 2.2  roles: a tenant Admin could create an is_system role and promote a
 *      custom role to is_system.
 * 2.3  user_roles: a tenant Admin could link another tenant's user or role.
 * 2.4  store_settings: eway_bill / whatsapp_binding / "store_config"-keyed rows
 *      were open to every tenant member, and PocketBase checks an update rule
 *      against the OLD row, so a member could re-key an innocent row into
 *      gateway_secrets.
 * 2.5  15 collections had no created/updated, so `sort=-created` returned 400.
 * 2.7  consent_events.createRule was unsatisfiable.
 * 2.8  broadcast_messages.status rejected "sending".
 * 2.9  PocketBase treats 0 as blank for a required number field, so every ₹0
 *      total, free line and zero-point loyalty tier was rejected.
 * 2.10 Viewer and role-less users could write every transactional collection.
 * 2.11 products.image_data was capped at the 5,000-character text default, and
 *      shipments.shipping_status lacked values the app's own type declares.
 * INV-9  catalog_sync_logs.status rejected the "partial" the sync writes.
 * INV-13 the live reverse-image matcher needs products.image_hash.
 *
 * Deliberately NOT done: composite (account_email, …) unique indexes (2.6).
 * Rows with an empty owner from before tenant scoping share an account's
 * visible data in single-account deployments, and a shared database can hold
 * cross-tenant duplicates, which would abort this migration at startup.
 */

const TENANT_MEMBER =
  '(@request.auth.email != "" && (account_email = @request.auth.email || account_email = @request.auth.account_email))';
const TENANT_BODY_OWNER =
  '(@request.body.account_email:isset = false || @request.body.account_email = @request.auth.email || @request.body.account_email = @request.auth.account_email)';
const ADMIN_OR_OWNER =
  '(@request.auth.id != "" && (@request.auth.email = account_email || (@collection.user_roles:auth.user ?= @request.auth.id && @collection.user_roles:auth.role.name ?= "Admin")))';
// The tenant owner, a system role that writes, or any custom role. `?=` is
// required: the all-match form denies users whose roles are all custom.
const WRITER =
  '(@request.auth.email = account_email || (@collection.user_roles:auth.user ?= @request.auth.id && (@collection.user_roles:auth.role.name ?= "Admin" || @collection.user_roles:auth.role.name ?= "Manager" || @collection.user_roles:auth.role.name ?= "Staff" || @collection.user_roles:auth.role.is_system ?= false)))';
const WRITER_MARK = '@collection.user_roles:auth.role.is_system ?= false';
const LINK_TARGET =
  '(@request.body.user.account_email = @request.auth.account_email && (@request.body.role.is_system = true || @request.body.role.account_email = @request.auth.account_email))';

// Collections → write rules that get `&& WRITER`. activity_logs keeps an open
// createRule because claim markers are written on every staff action.
const WRITER_RULES = {
  sales: ['createRule', 'updateRule', 'deleteRule'],
  sale_items: ['createRule', 'updateRule', 'deleteRule'],
  invoices: ['createRule', 'updateRule', 'deleteRule'],
  invoice_items: ['createRule', 'updateRule', 'deleteRule'],
  invoice_payments: ['createRule', 'updateRule', 'deleteRule'],
  discounts: ['createRule', 'updateRule', 'deleteRule'],
  cash_register_shifts: ['createRule', 'updateRule', 'deleteRule'],
  cash_drawer_operations: ['createRule', 'updateRule', 'deleteRule'],
  delivery_challans: ['createRule', 'updateRule', 'deleteRule'],
  shipments: ['createRule', 'updateRule', 'deleteRule'],
  order_packing: ['createRule', 'updateRule', 'deleteRule'],
  payment_links: ['createRule', 'updateRule', 'deleteRule'],
  stock_movements: ['createRule', 'updateRule', 'deleteRule'],
  product_variants: ['createRule', 'updateRule', 'deleteRule'],
  activity_logs: ['updateRule', 'deleteRule'],
};

// PocketBase rows whose created/updated columns this migration adds.
const NO_AUTODATE = [
  'whatsapp_chats', 'whatsapp_messages', 'payment_links', 'label_print_queue',
  'broadcast_messages', 'whatsapp_opt_outs', 'manufacturing_jobs', 'cheques',
  'whatsapp_campaigns', 'inventory_locations', 'inventory_transfers',
  'catalog_sync_logs', 'shipments', 'cash_registers', 'consent_events',
];

// The number fields that were `required` before 2.9 (restored by the down migration).
const REQUIRED_NUMBERS = {
  loyalty_settings: ['points_per_rupee', 'redemption_value', 'min_redemption_points', 'max_redemption_percent', 'points_validity_days'],
  loyalty_tiers: ['min_points', 'multiplier'],
  products: ['base_price'],
  bank_transactions: ['amount'],
  cash_drawer_operations: ['amount'],
  loyalty_transactions: ['points', 'balance_after'],
  sales: ['subtotal', 'total'],
  sales_orders: ['subtotal', 'total'],
  sale_items: ['quantity', 'unit_price', 'total_price'],
  sales_order_items: ['quantity', 'unit_price', 'total'],
  purchase_order_items: ['quantity_ordered', 'unit_price', 'total_price'],
  grn_items: ['quantity_received'],
  invoice_items: ['quantity', 'unit_price'],
  invoice_payments: ['amount'],
  credit_note_items: ['quantity', 'unit_price'],
  discounts: ['value'],
  expenses: ['amount'],
  stock_movements: ['quantity'],
  delivery_challan_items: ['quantity'],
  number_sequences: ['current_number'],
  payment_links: ['amount'],
  stock_discrepancies: ['quantity'],
  cheques: ['amount'],
};

// store_settings as 1795000000 left it (restored by the down migration).
const SETTINGS_1795000000 = {
  listRule: `@request.auth.id != "" && ${TENANT_MEMBER}`,
  viewRule: `@request.auth.id != "" && ${TENANT_MEMBER}`,
  createRule: `@request.auth.id != "" && ${TENANT_BODY_OWNER} && ((key != "gateway_secrets" && category != "store_config" && category != "gateway_secrets") || ${ADMIN_OR_OWNER})`,
  updateRule: `@request.auth.id != "" && ${TENANT_MEMBER} && @request.body.account_email:isset = false && ((key != "gateway_secrets" && category != "store_config" && category != "gateway_secrets") || ${ADMIN_OR_OWNER})`,
  deleteRule: `@request.auth.id != "" && ${TENANT_MEMBER} && ((key != "gateway_secrets" && category != "store_config" && category != "gateway_secrets") || ${ADMIN_OR_OWNER})`,
};

// Secret rows are Admin-only to read as well as to write.
const NOT_SECRET = (key, category) =>
  `(${key} != "gateway_secrets" && ${key} != "eway_bill" && ${key} != "store_config" && ${category} != "store_config" && ${category} != "gateway_secrets")`;
// whatsapp_binding stays readable by every tenant member (the WhatsApp page
// loads it with the signed-in user's session) but only an Admin may change it.
const NOT_ADMIN_ROW = (key, category) =>
  `${NOT_SECRET(key, category)} && ${key} != "whatsapp_binding"`;

const ADMIN_DELETE_BEFORE =
  '(@request.auth.id != "" && (@request.auth.email = account_email || (@collection.user_roles:auth.user ?= @request.auth.id && @collection.user_roles:auth.role.name ?= "Admin")))';
const USER_ROLES_UPDATE_BEFORE =
  '(@request.auth.id != "" && (account_email = @request.auth.email || account_email = @request.auth.account_email) && @collection.user_roles:auth.user ?= @request.auth.id && @collection.user_roles:auth.role.name ?= "Admin") && @request.body.account_email:isset = false';
// Match customers.updateRule's owner / Admin / Manager / Staff policy. Check
// the saved values, including the tenant of an optional customer relation.
const CONSENT_CREATE_RULE = [
  '@request.auth.id != "" && @request.auth.email != "" && account_email != ""',
  '(account_email = @request.auth.account_email || (@request.auth.account_email = "" && account_email = @request.auth.email))',
  '(@request.auth.email = account_email || (@collection.user_roles:auth.user ?= @request.auth.id && (@collection.user_roles:auth.role.name ?= "Admin" || @collection.user_roles:auth.role.name ?= "Manager" || @collection.user_roles:auth.role.name ?= "Staff")))',
  '(customer = "" || customer.account_email = account_email)',
].join(' && ');
const CONSENT_CREATE_BEFORE =
  '@request.auth.id != "" && (account_email = @request.auth.email || account_email = @request.auth.account_email) && @request.body.account_email:isset = false';

// `String(rule)`: the rule fields are not a JS primitive string inside the
// PocketBase JSVM, so a `typeof === "string"` guard here silently skips them.
const without = (rule, clause) => (rule ? String(rule).split(` && ${clause}`).join('') : rule);

migrate((app) => {
  // 2.1
  for (const name of ['customers', 'invoices', 'sales_orders']) {
    const col = app.findCollectionByNameOrId(name);
    if (!col) continue;
    col.deleteRule = `@request.auth.id != "" && ${TENANT_MEMBER} && ${ADMIN_OR_OWNER}`;
    app.save(col);
  }

  // 2.2
  {
    const col = app.findCollectionByNameOrId('roles');
    if (col) {
      if (!col.createRule.includes('@request.body.is_system = false')) {
        col.createRule = `${col.createRule} && @request.body.is_system = false`;
      }
      if (!col.updateRule.includes('@request.body.is_system:isset = false')) {
        col.updateRule = `${col.updateRule} && @request.body.is_system:isset = false`;
      }
      app.save(col);
    }
  }

  // 2.3 — the app only creates and deletes role links, so updates close entirely.
  {
    const col = app.findCollectionByNameOrId('user_roles');
    if (col) {
      if (!col.createRule.includes(LINK_TARGET)) col.createRule = `${col.createRule} && ${LINK_TARGET}`;
      col.updateRule = null;
      app.save(col);
    }
  }

  // 2.4
  {
    const col = app.findCollectionByNameOrId('store_settings');
    if (col) {
      unmarshal(
        {
          listRule: `@request.auth.id != "" && ${TENANT_MEMBER} && (${NOT_SECRET('key', 'category')} || ${ADMIN_OR_OWNER})`,
          viewRule: `@request.auth.id != "" && ${TENANT_MEMBER} && (${NOT_SECRET('key', 'category')} || ${ADMIN_OR_OWNER})`,
          createRule: `@request.auth.id != "" && ${TENANT_BODY_OWNER} && (${NOT_ADMIN_ROW('@request.body.key', '@request.body.category')} || ${ADMIN_OR_OWNER})`,
          updateRule: `@request.auth.id != "" && ${TENANT_MEMBER} && @request.body.account_email:isset = false && (${NOT_ADMIN_ROW('key', 'category')} || ${ADMIN_OR_OWNER}) && (${NOT_ADMIN_ROW('@request.body.key', '@request.body.category')} || ${ADMIN_OR_OWNER})`,
          deleteRule: `@request.auth.id != "" && ${TENANT_MEMBER} && (${NOT_ADMIN_ROW('key', 'category')} || ${ADMIN_OR_OWNER})`,
        },
        col
      );
      app.save(col);
    }
  }

  // 2.5
  for (const name of NO_AUTODATE) {
    const col = app.findCollectionByNameOrId(name);
    if (!col) continue;
    if (!col.fields.getByName('created')) {
      col.fields.add(new Field({ name: 'created', type: 'autodate', onCreate: true, onUpdate: false }));
    }
    if (!col.fields.getByName('updated')) {
      col.fields.add(new Field({ name: 'updated', type: 'autodate', onCreate: true, onUpdate: true }));
    }
    app.save(col);
  }

  // 2.7
  {
    const col = app.findCollectionByNameOrId('consent_events');
    if (col) {
      col.createRule = CONSENT_CREATE_RULE;
      app.save(col);
    }
  }

  // 2.8 + shipments.shipping_status + catalog_sync_logs "partial" (INV-9)
  {
    const col = app.findCollectionByNameOrId('broadcast_messages');
    const status = col.fields.getByName('status');
    if (!status.values.includes('sending')) status.values.push('sending');
    app.save(col);

    const shipments = app.findCollectionByNameOrId('shipments');
    const shipping = shipments.fields.getByName('shipping_status');
    for (const value of ['created', 'pending', 'out_for_delivery', 'returned']) {
      if (!shipping.values.includes(value)) shipping.values.push(value);
    }
    app.save(shipments);

    const syncLogs = app.findCollectionByNameOrId('catalog_sync_logs');
    const syncStatus = syncLogs.fields.getByName('status');
    if (!syncStatus.values.includes('partial')) syncStatus.values.push('partial');
    app.save(syncLogs);
  }

  // 2.9
  for (const [name, names] of Object.entries(REQUIRED_NUMBERS)) {
    const col = app.findCollectionByNameOrId(name);
    if (!col) continue;
    for (const fieldName of names) {
      const field = col.fields.getByName(fieldName);
      if (field) field.required = false;
    }
    app.save(col);
  }

  // 2.10
  for (const [name, kinds] of Object.entries(WRITER_RULES)) {
    const col = app.findCollectionByNameOrId(name);
    if (!col) continue;
    for (const kind of kinds) {
      // Parenthesised: an appended `&&` would otherwise bind to only the last
      // operand of a rule that has a top-level `||`.
      if (col[kind] && !col[kind].includes(WRITER_MARK)) col[kind] = `(${col[kind]}) && ${WRITER}`;
    }
    app.save(col);
  }

  // 2.11 (+ INV-13: the live reverse-image matcher needs products.image_hash)
  {
    const col = app.findCollectionByNameOrId('products');
    const image = col.fields.getByName('image_data');
    if (image && image.max < 2000000) image.max = 2000000;
    if (!col.fields.getByName('image_hash')) {
      col.fields.add(new Field({ name: 'image_hash', type: 'text', max: 128 }));
    }
    app.save(col);
  }
}, (app) => {
  for (const name of ['customers', 'invoices', 'sales_orders']) {
    const col = app.findCollectionByNameOrId(name);
    if (!col) continue;
    col.deleteRule = ADMIN_DELETE_BEFORE;
    app.save(col);
  }

  {
    const col = app.findCollectionByNameOrId('roles');
    if (col) {
      col.createRule = without(col.createRule, '@request.body.is_system = false');
      col.updateRule = without(col.updateRule, '@request.body.is_system:isset = false');
      app.save(col);
    }
  }

  {
    const col = app.findCollectionByNameOrId('user_roles');
    if (col) {
      col.createRule = without(col.createRule, LINK_TARGET);
      col.updateRule = USER_ROLES_UPDATE_BEFORE;
      app.save(col);
    }
  }

  {
    const col = app.findCollectionByNameOrId('store_settings');
    if (col) {
      unmarshal(SETTINGS_1795000000, col);
      app.save(col);
    }
  }

  for (const name of NO_AUTODATE) {
    const col = app.findCollectionByNameOrId(name);
    if (!col) continue;
    for (const fieldName of ['created', 'updated']) {
      const field = col.fields.getByName(fieldName);
      if (field) col.fields.removeById(field.id);
    }
    app.save(col);
  }

  {
    const col = app.findCollectionByNameOrId('consent_events');
    if (col) {
      col.createRule = CONSENT_CREATE_BEFORE;
      app.save(col);
    }
  }

  {
    const col = app.findCollectionByNameOrId('broadcast_messages');
    const status = col.fields.getByName('status');
    status.values = status.values.filter((value) => value !== 'sending');
    app.save(col);

    const shipments = app.findCollectionByNameOrId('shipments');
    const shipping = shipments.fields.getByName('shipping_status');
    shipping.values = shipping.values.filter(
      (value) => !['created', 'pending', 'out_for_delivery', 'returned'].includes(value)
    );
    app.save(shipments);

    const syncLogs = app.findCollectionByNameOrId('catalog_sync_logs');
    const syncStatus = syncLogs.fields.getByName('status');
    syncStatus.values = syncStatus.values.filter((value) => value !== 'partial');
    app.save(syncLogs);
  }

  for (const [name, names] of Object.entries(REQUIRED_NUMBERS)) {
    const col = app.findCollectionByNameOrId(name);
    if (!col) continue;
    for (const fieldName of names) {
      const field = col.fields.getByName(fieldName);
      if (field) field.required = true;
    }
    app.save(col);
  }

  for (const [name, kinds] of Object.entries(WRITER_RULES)) {
    const col = app.findCollectionByNameOrId(name);
    if (!col) continue;
    for (const kind of kinds) {
      // Undo `(${rule}) && ${WRITER}` from the up migration (the suffix ") && " is 5 characters).
      const rule = col[kind] ? String(col[kind]) : '';
      if (rule.endsWith(`) && ${WRITER}`)) col[kind] = rule.slice(1, -(WRITER.length + 5));
    }
    app.save(col);
  }

  {
    const col = app.findCollectionByNameOrId('products');
    const image = col.fields.getByName('image_data');
    if (image) image.max = 0;
    const hash = col.fields.getByName('image_hash');
    if (hash) col.fields.removeById(hash.id);
    app.save(col);
  }
});
