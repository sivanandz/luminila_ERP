/// <reference path="../pb_data/types.d.ts" />

/**
 * ERP Parity Phase 2 (P1) Migration
 *
 * Adds collections:
 *   - bom_templates (Reusable Bill of Materials recipes)
 *   - job_work_orders (Principal <-> Karigar WIP material issue & finished receipt)
 *   - stock_batches (Lot / plating batch & expiry tracking)
 *   - stock_serials (Per-unit Serial / Tag-ID / HUID tracking)
 *   - stock_cost_layers (FIFO / LIFO inventory cost layers)
 *   - physical_stock_vouchers (Bulk warehouse/godown physical stock reconciliation)
 *
 * Extends existing collections idempotently:
 *   - products: track_batches, track_serials, valuation_method
 *   - vendor_products: min_order_qty
 *   - stock_movements: unit_cost, batch_number, serial_numbers
 */

const TENANT_MEMBER =
  '(@request.auth.email != "" && (account_email = @request.auth.email || account_email = @request.auth.account_email))';
const TENANT_BODY_OWNER =
  '(@request.body.account_email:isset = false || @request.body.account_email = @request.auth.email || @request.body.account_email = @request.auth.account_email)';
const WRITER =
  '(@request.auth.email = account_email || (@collection.user_roles:auth.user ?= @request.auth.id && (@collection.user_roles:auth.role.name ?= "Admin" || @collection.user_roles:auth.role.name ?= "Manager" || @collection.user_roles:auth.role.name ?= "Staff" || @collection.user_roles:auth.role.is_system ?= false)))';

const RULES = {
  listRule: `@request.auth.id != "" && ${TENANT_MEMBER}`,
  viewRule: `@request.auth.id != "" && ${TENANT_MEMBER}`,
  createRule: `@request.auth.id != "" && ${TENANT_BODY_OWNER} && ${WRITER}`,
  updateRule: `@request.auth.id != "" && ${TENANT_MEMBER} && @request.body.account_email:isset = false && ${WRITER}`,
  deleteRule: `@request.auth.id != "" && ${TENANT_MEMBER} && ${WRITER}`,
};

const AUTODATE_FIELDS = [
  { name: "created", type: "autodate", onCreate: true, onUpdate: false },
  { name: "updated", type: "autodate", onCreate: true, onUpdate: true },
];

function findCollectionOrNull(app, name) {
  try {
    return app.findCollectionByNameOrId(name);
  } catch {
    return null;
  }
}

function ensureCollection(app, def) {
  const existing = findCollectionOrNull(app, def.name);
  if (existing) return existing;
  const col = new Collection({
    type: "base",
    ...RULES,
    ...def,
    fields: [...def.fields, ...AUTODATE_FIELDS],
  });
  app.save(col);
  return col;
}

function addFieldIfMissing(col, fieldDef) {
  if (col.fields.getByName(fieldDef.name)) return false;
  switch (fieldDef.type) {
    case "text":
      col.fields.add(new TextField(fieldDef));
      return true;
    case "number":
      col.fields.add(new NumberField(fieldDef));
      return true;
    case "bool":
      col.fields.add(new BoolField(fieldDef));
      return true;
    case "select":
      col.fields.add(new SelectField(fieldDef));
      return true;
    case "json":
      col.fields.add(new JSONField(fieldDef));
      return true;
    default:
      return false;
  }
}

const NEW_COLLECTIONS = [
  {
    name: "bom_templates",
    fields: [
      { name: "account_email", type: "text", max: 255 },
      { name: "name", type: "text", required: true, max: 160 },
      { name: "finished_product", type: "text", max: 60 },
      { name: "finished_variant", type: "text", required: true, max: 60 },
      { name: "output_quantity", type: "number" },
      { name: "components", type: "json", maxSize: 2000000 },
      { name: "overhead_cost", type: "number" },
      { name: "is_active", type: "bool" },
      { name: "notes", type: "text", max: 2000 },
    ],
    indexes: [
      "CREATE INDEX idx_bom_templates_variant ON bom_templates (account_email, finished_variant)",
    ],
  },
  {
    name: "job_work_orders",
    fields: [
      { name: "account_email", type: "text", max: 255 },
      { name: "order_number", type: "text", required: true, max: 80 },
      { name: "karigar_name", type: "text", required: true, max: 160 },
      { name: "vendor", type: "text", max: 60 },
      { name: "issue_date", type: "text", max: 40 },
      { name: "expected_return_date", type: "text", max: 40 },
      { name: "status", type: "select", maxSelect: 1, values: ["issued", "partial_received", "completed", "cancelled"], required: true },
      { name: "issued_materials", type: "json", maxSize: 2000000 },
      { name: "received_goods", type: "json", maxSize: 2000000 },
      { name: "job_charges", type: "number" },
      { name: "notes", type: "text", max: 2000 },
    ],
    indexes: [
      "CREATE INDEX idx_job_work_orders_status ON job_work_orders (account_email, status)",
    ],
  },
  {
    name: "stock_batches",
    fields: [
      { name: "account_email", type: "text", max: 255 },
      { name: "variant", type: "text", required: true, max: 60 },
      { name: "product", type: "text", max: 60 },
      { name: "location", type: "text", max: 60 },
      { name: "batch_number", type: "text", required: true, max: 80 },
      { name: "mfg_date", type: "text", max: 40 },
      { name: "expiry_date", type: "text", max: 40 },
      { name: "plating_lot", type: "text", max: 80 },
      { name: "unit_cost", type: "number" },
      { name: "quantity_initial", type: "number" },
      { name: "quantity_remaining", type: "number" },
      { name: "source_ref", type: "text", max: 120 },
      { name: "is_active", type: "bool" },
    ],
    indexes: [
      "CREATE INDEX idx_stock_batches_variant ON stock_batches (account_email, variant)",
      "CREATE INDEX idx_stock_batches_number ON stock_batches (account_email, batch_number)",
    ],
  },
  {
    name: "stock_serials",
    fields: [
      { name: "account_email", type: "text", max: 255 },
      { name: "variant", type: "text", required: true, max: 60 },
      { name: "product", type: "text", max: 60 },
      { name: "location", type: "text", max: 60 },
      { name: "serial_number", type: "text", required: true, max: 100 },
      { name: "huid_code", type: "text", max: 40 },
      { name: "status", type: "select", maxSelect: 1, values: ["in_stock", "sold", "transferred", "returned", "damaged"], required: true },
      { name: "purchase_ref", type: "text", max: 120 },
      { name: "sale_ref", type: "text", max: 120 },
      { name: "unit_cost", type: "number" },
      { name: "notes", type: "text", max: 1000 },
    ],
    indexes: [
      "CREATE INDEX idx_stock_serials_number ON stock_serials (account_email, serial_number)",
    ],
  },
  {
    name: "stock_cost_layers",
    fields: [
      { name: "account_email", type: "text", max: 255 },
      { name: "variant", type: "text", required: true, max: 60 },
      { name: "product", type: "text", max: 60 },
      { name: "receipt_date", type: "text", max: 40 },
      { name: "source_type", type: "text", max: 40 },
      { name: "source_ref", type: "text", max: 120 },
      { name: "quantity_in", type: "number" },
      { name: "quantity_remaining", type: "number" },
      { name: "unit_cost", type: "number" },
    ],
    indexes: [
      "CREATE INDEX idx_stock_cost_layers_variant ON stock_cost_layers (account_email, variant)",
    ],
  },
  {
    name: "physical_stock_vouchers",
    fields: [
      { name: "account_email", type: "text", max: 255 },
      { name: "voucher_number", type: "text", required: true, max: 80 },
      { name: "voucher_date", type: "text", max: 40 },
      { name: "location_id", type: "text", max: 60 },
      { name: "status", type: "select", maxSelect: 1, values: ["draft", "posted", "cancelled"], required: true },
      { name: "lines", type: "json", maxSize: 2000000 },
      { name: "total_variance_units", type: "number" },
      { name: "total_variance_value", type: "number" },
      { name: "notes", type: "text", max: 2000 },
      { name: "posted_by", type: "text", max: 200 },
    ],
    indexes: [
      "CREATE INDEX idx_physical_stock_vouchers_date ON physical_stock_vouchers (account_email, voucher_date)",
    ],
  },
];

const FIELD_EXTENSIONS = {
  products: [
    { name: "track_batches", type: "bool" },
    { name: "track_serials", type: "bool" },
    { name: "valuation_method", type: "select", maxSelect: 1, values: ["weighted_avg", "fifo", "lifo", "last_purchase", "standard"] },
  ],
  vendor_products: [
    { name: "min_order_qty", type: "number" },
  ],
  stock_movements: [
    { name: "unit_cost", type: "number" },
    { name: "batch_number", type: "text", max: 80 },
    { name: "serial_numbers", type: "json", maxSize: 500000 },
  ],
};

migrate((app) => {
  for (const def of NEW_COLLECTIONS) {
    ensureCollection(app, def);
  }

  for (const [colName, fields] of Object.entries(FIELD_EXTENSIONS)) {
    const col = findCollectionOrNull(app, colName);
    if (!col) continue;
    let changed = false;
    for (const f of fields) {
      if (addFieldIfMissing(col, f)) changed = true;
    }
    if (changed) app.save(col);
  }
}, (app) => {
  for (const [colName, fields] of Object.entries(FIELD_EXTENSIONS)) {
    const col = findCollectionOrNull(app, colName);
    if (!col) continue;
    let changed = false;
    for (const f of fields) {
      if (col.fields.getByName(f.name)) {
        col.fields.removeByName(f.name);
        changed = true;
      }
    }
    if (changed) app.save(col);
  }

  const dropOrder = [
    "physical_stock_vouchers",
    "stock_cost_layers",
    "stock_serials",
    "stock_batches",
    "job_work_orders",
    "bom_templates",
  ];
  for (const name of dropOrder) {
    const col = findCollectionOrNull(app, name);
    if (col) app.delete(col);
  }
});
