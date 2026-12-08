/// <reference path="../pb_data/types.d.ts" />

/**
 * ERP Parity Phase 1 (P0) Migration
 *
 * Adds collections:
 *   - location_stocks (PocketBase-backed per-godown variant balances)
 *   - purchase_bills, purchase_bill_items, vendor_payments (Supplier bills + ITC + payments)
 *   - debit_notes, debit_note_items (Purchase returns / vendor debit notes)
 *   - price_lists (Effective-dated customer price-level qty-slab rules)
 *
 * Extends existing collections idempotently:
 *   - inventory_locations: parent_location_id
 *   - customers: opening_balance, price_level
 *   - vendors: opening_balance, state_code
 *   - products: base_unit, alternate_unit, unit_conversion_factor
 *   - sales_orders: order_type += 'proforma', converted_from_id, converted_to_challan_id, converted_to_invoice_id
 *   - delivery_challans: billed_status
 *   - invoice_items, sale_items, sales_order_items: actual_quantity, billed_quantity, unit_factor, unit
 *   - grn_items: location_id, location_splits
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
    name: "location_stocks",
    fields: [
      { name: "account_email", type: "text", max: 255 },
      { name: "location", type: "text", required: true, max: 60 },
      { name: "variant", type: "text", required: true, max: 60 },
      { name: "product", type: "text", max: 60 },
      { name: "quantity", type: "number" },
      { name: "reserved_quantity", type: "number" },
      { name: "min_threshold", type: "number" },
    ],
    indexes: [
      "CREATE UNIQUE INDEX idx_location_stocks_loc_var ON location_stocks (account_email, location, variant)",
      "CREATE INDEX idx_location_stocks_variant ON location_stocks (account_email, variant)",
    ],
  },
  {
    name: "purchase_bills",
    fields: [
      { name: "account_email", type: "text", max: 255 },
      { name: "bill_number", type: "text", required: true, max: 80 },
      { name: "supplier_invoice_no", type: "text", max: 80 },
      { name: "bill_date", type: "text", max: 40 },
      { name: "due_date", type: "text", max: 40 },
      { name: "vendor", type: "text", required: true, max: 60 },
      { name: "vendor_name", type: "text", max: 200 },
      { name: "vendor_gstin", type: "text", max: 20 },
      { name: "vendor_state_code", type: "text", max: 10 },
      { name: "po_id", type: "text", max: 60 },
      { name: "grn_id", type: "text", max: 60 },
      { name: "status", type: "select", maxSelect: 1, values: ["unpaid", "partially_paid", "paid", "cancelled"], required: true },
      { name: "taxable_value", type: "number" },
      { name: "cgst_amount", type: "number" },
      { name: "sgst_amount", type: "number" },
      { name: "igst_amount", type: "number" },
      { name: "cess_amount", type: "number" },
      { name: "total_tax", type: "number" },
      { name: "round_off", type: "number" },
      { name: "grand_total", type: "number" },
      { name: "paid_amount", type: "number" },
      { name: "itc_eligible", type: "bool" },
      { name: "notes", type: "text", max: 2000 },
    ],
    indexes: [
      "CREATE INDEX idx_purchase_bills_vendor ON purchase_bills (account_email, vendor)",
      "CREATE INDEX idx_purchase_bills_grn ON purchase_bills (account_email, grn_id)",
    ],
  },
  {
    name: "purchase_bill_items",
    fields: [
      { name: "account_email", type: "text", max: 255 },
      { name: "purchase_bill", type: "text", required: true, max: 60 },
      { name: "variant", type: "text", max: 60 },
      { name: "po_item", type: "text", max: 60 },
      { name: "grn_item", type: "text", max: 60 },
      { name: "description", type: "text", max: 300 },
      { name: "hsn_code", type: "text", max: 20 },
      { name: "actual_quantity", type: "number" },
      { name: "billed_quantity", type: "number" },
      { name: "unit", type: "text", max: 20 },
      { name: "unit_factor", type: "number" },
      { name: "unit_price", type: "number" },
      { name: "gst_rate", type: "number" },
      { name: "taxable_amount", type: "number" },
      { name: "cgst_amount", type: "number" },
      { name: "sgst_amount", type: "number" },
      { name: "igst_amount", type: "number" },
      { name: "total_amount", type: "number" },
    ],
    indexes: [
      "CREATE INDEX idx_purchase_bill_items_bill ON purchase_bill_items (account_email, purchase_bill)",
    ],
  },
  {
    name: "vendor_payments",
    fields: [
      { name: "account_email", type: "text", max: 255 },
      { name: "vendor", type: "text", required: true, max: 60 },
      { name: "purchase_bill", type: "text", max: 60 },
      { name: "payment_date", type: "text", max: 40 },
      { name: "amount", type: "number" },
      { name: "payment_method", type: "text", max: 40 },
      { name: "reference", type: "text", max: 120 },
      { name: "notes", type: "text", max: 1000 },
      { name: "recorded_by", type: "text", max: 200 },
    ],
    indexes: [
      "CREATE INDEX idx_vendor_payments_vendor ON vendor_payments (account_email, vendor)",
      "CREATE INDEX idx_vendor_payments_bill ON vendor_payments (account_email, purchase_bill)",
    ],
  },
  {
    name: "debit_notes",
    fields: [
      { name: "account_email", type: "text", max: 255 },
      { name: "debit_note_number", type: "text", required: true, max: 80 },
      { name: "debit_note_date", type: "text", max: 40 },
      { name: "vendor", type: "text", required: true, max: 60 },
      { name: "vendor_name", type: "text", max: 200 },
      { name: "vendor_gstin", type: "text", max: 20 },
      { name: "vendor_state_code", type: "text", max: 10 },
      { name: "original_bill_id", type: "text", max: 60 },
      { name: "original_grn_id", type: "text", max: 60 },
      { name: "reason", type: "text", max: 500 },
      { name: "status", type: "select", maxSelect: 1, values: ["draft", "issued", "settled", "cancelled"], required: true },
      { name: "taxable_value", type: "number" },
      { name: "cgst_amount", type: "number" },
      { name: "sgst_amount", type: "number" },
      { name: "igst_amount", type: "number" },
      { name: "total_tax", type: "number" },
      { name: "grand_total", type: "number" },
      { name: "stock_deducted", type: "bool" },
      { name: "notes", type: "text", max: 2000 },
    ],
    indexes: [
      "CREATE INDEX idx_debit_notes_vendor ON debit_notes (account_email, vendor)",
    ],
  },
  {
    name: "debit_note_items",
    fields: [
      { name: "account_email", type: "text", max: 255 },
      { name: "debit_note", type: "text", required: true, max: 60 },
      { name: "variant", type: "text", max: 60 },
      { name: "description", type: "text", max: 300 },
      { name: "hsn_code", type: "text", max: 20 },
      { name: "quantity", type: "number" },
      { name: "unit", type: "text", max: 20 },
      { name: "unit_price", type: "number" },
      { name: "gst_rate", type: "number" },
      { name: "taxable_amount", type: "number" },
      { name: "cgst_amount", type: "number" },
      { name: "sgst_amount", type: "number" },
      { name: "igst_amount", type: "number" },
      { name: "total_amount", type: "number" },
    ],
    indexes: [
      "CREATE INDEX idx_debit_note_items_dn ON debit_note_items (account_email, debit_note)",
    ],
  },
  {
    name: "price_lists",
    fields: [
      { name: "account_email", type: "text", max: 255 },
      { name: "name", type: "text", required: true, max: 120 },
      { name: "level_code", type: "text", required: true, max: 60 },
      { name: "description", type: "text", max: 500 },
      { name: "effective_from", type: "text", max: 40 },
      { name: "effective_to", type: "text", max: 40 },
      { name: "is_active", type: "bool" },
      { name: "default_discount_percent", type: "number" },
      { name: "rules", type: "json", maxSize: 2000000 },
    ],
    indexes: [
      "CREATE INDEX idx_price_lists_level ON price_lists (account_email, level_code)",
    ],
  },
];

const FIELD_EXTENSIONS = {
  inventory_locations: [
    { name: "parent_location_id", type: "text", max: 60 },
  ],
  customers: [
    { name: "opening_balance", type: "number" },
    { name: "price_level", type: "text", max: 60 },
  ],
  vendors: [
    { name: "opening_balance", type: "number" },
    { name: "state_code", type: "text", max: 10 },
  ],
  products: [
    { name: "base_unit", type: "text", max: 20 },
    { name: "alternate_unit", type: "text", max: 20 },
    { name: "unit_conversion_factor", type: "number" },
  ],
  sales_orders: [
    { name: "converted_from_id", type: "text", max: 60 },
    { name: "converted_to_challan_id", type: "text", max: 60 },
    { name: "converted_to_invoice_id", type: "text", max: 60 },
  ],
  delivery_challans: [
    { name: "billed_status", type: "select", maxSelect: 1, values: ["unbilled", "billed", "not_applicable"] },
  ],
  invoice_items: [
    { name: "actual_quantity", type: "number" },
    { name: "billed_quantity", type: "number" },
    { name: "unit_factor", type: "number" },
    { name: "unit", type: "text", max: 20 },
  ],
  sale_items: [
    { name: "actual_quantity", type: "number" },
    { name: "billed_quantity", type: "number" },
    { name: "unit_factor", type: "number" },
    { name: "unit", type: "text", max: 20 },
  ],
  sales_order_items: [
    { name: "actual_quantity", type: "number" },
    { name: "billed_quantity", type: "number" },
    { name: "unit_factor", type: "number" },
    { name: "unit", type: "text", max: 20 },
  ],
  grn_items: [
    { name: "location_id", type: "text", max: 60 },
    { name: "location_splits", type: "json", maxSize: 100000 },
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
    if (colName === "sales_orders") {
      const orderTypeField = col.fields.getByName("order_type");
      if (orderTypeField && orderTypeField.values && !orderTypeField.values.includes("proforma")) {
        orderTypeField.values = orderTypeField.values.concat(["proforma"]);
        changed = true;
      }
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
    if (colName === "sales_orders") {
      const orderTypeField = col.fields.getByName("order_type");
      if (orderTypeField && orderTypeField.values) {
        orderTypeField.values = orderTypeField.values.filter((v) => v !== "proforma");
        changed = true;
      }
    }
    if (changed) app.save(col);
  }

  const dropOrder = [
    "price_lists",
    "debit_note_items",
    "debit_notes",
    "vendor_payments",
    "purchase_bill_items",
    "purchase_bills",
    "location_stocks",
  ];
  for (const name of dropOrder) {
    const col = findCollectionOrNull(app, name);
    if (col) app.delete(col);
  }
});
