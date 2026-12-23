/// <reference path="../pb_data/types.d.ts" />

// PocketBase 0.25 resolves JSON paths but cannot match individual elements of
// a nested JSON array in a rule. Project permissions from the live role links
// so custom roles work and changes to assignments take effect immediately.
const GRANTS = "sales_order_role_grants";
const SYSTEM_ADMIN = "(r.is_system = 1 AND lower(trim(r.name)) IN ('admin', 'super admin'))";
const grantColumn = (action) => `CAST((${SYSTEM_ADMIN} OR (
  json_type(r.permissions, '$.sales') = 'array'
  AND EXISTS (SELECT 1 FROM json_each(r.permissions, '$.sales')
              WHERE type = 'text' AND value = '${action}')
)) AS INTEGER) AS can_${action}`;

const AUTH = '@request.auth.id != ""';
const ACTIVE = `${AUTH} && @request.auth.is_active = true`;
const TENANT = '(@request.auth.email != "" && (account_email = @request.auth.email || account_email = @request.auth.account_email))';
const PREVIOUS_CREATE = `${AUTH} && (@request.body.account_email:isset = false || @request.body.account_email = @request.auth.email || @request.body.account_email = @request.auth.account_email)`;
const PREVIOUS_UPDATE = `${AUTH} && ${TENANT} && @request.body.account_email:isset = false`;
const PREVIOUS_DELETE = `${AUTH} && ${TENANT}`;
const PREVIOUS_HEADER_DELETE = `${PREVIOUS_DELETE} && (${AUTH} && (@request.auth.email = account_email || (@collection.user_roles:auth.user ?= @request.auth.id && @collection.user_roles:auth.role.name ?= "Admin")))`;

const roleGrant = (action) => {
  const row = `@collection.${GRANTS}:caller`;
  return `(${row}.user_id ?= @request.auth.id && ${row}.tenant ?= account_email && ${row}.can_${action} ?= 1)`;
};
const omitted = (...fields) => fields.map((field) => `@request.body.${field}:isset = false`).join(" && ");
const gatewayFields = omitted("gateway_order_id", "gateway_payment_id");
const manualFields = omitted("cod_settled_at", "cod_reference", "refund_reference");

const COD_CLAIM = '@collection.payment_links:cod';
const COD_SETTLEMENT = `(
  (payment_method:lower = "cash" || payment_method:lower = "cod" || payment_method:lower = "cash_on_delivery")
  && payment_status:lower != "paid" && payment_status:lower != "refunded" && status != "cancelled"
  && @request.body.payment_status = "PAID" && @request.body.status = "delivered"
  && @request.body.cod_settled_at:isset = true && @request.body.cod_settled_at != ""
  && @request.body.cod_reference:isset = true && @request.body.cod_reference != ""
  && ${omitted("refund_reference")}
  && ${COD_CLAIM}.order ?= id && ${COD_CLAIM}.account_email ?= account_email
  && ${COD_CLAIM}.provider ?= "cod" && ${COD_CLAIM}.status ?= "pending"
  && ${COD_CLAIM}.amount ?= total
)`;
const MANUAL_REFUND = `(
  payment_status:lower = "paid" && (status = "draft" || status = "sent" || status = "confirmed" || status = "invoiced")
  && @request.body.payment_status = "REFUNDED" && @request.body.status = "cancelled"
  && @request.body.refund_reference:isset = true && @request.body.refund_reference != ""
  && ${omitted("cod_settled_at", "cod_reference")}
)`;

migrate((app) => {
  const grants = new Collection({ type: "view", name: GRANTS });
  unmarshal({
    viewQuery: `SELECT ur.id, ur.user AS user_id, ur.account_email AS tenant,
      ${grantColumn("create")}, ${grantColumn("update")}, ${grantColumn("delete")}
      FROM user_roles AS ur JOIN roles AS r ON r.id = ur.role
      WHERE ur.account_email != '' AND (r.is_system = 1 OR r.account_email = '' OR r.account_email = ur.account_email)`,
  }, grants);
  app.save(grants);

  const orders = app.findCollectionByNameOrId("sales_orders");
  orders.fields.add(new TextField({ name: "refund_reference" }));
  unmarshal({
    createRule: `${ACTIVE} && ${TENANT} && ${roleGrant("create")}
      && (payment_status = "" || payment_status = "PENDING" || payment_status = "UNPAID")
      && (payment_method = "" || payment_method = "upi") && gateway = ""
      && ${gatewayFields} && ${manualFields}`,
    updateRule: `${ACTIVE} && ${PREVIOUS_UPDATE} && ${roleGrant("update")}
      && ${gatewayFields} && ${omitted("gateway", "payment_method")}
      && ((${omitted("payment_status")} && ${manualFields}
           && (payment_status:lower != "paid" || @request.body.status != "cancelled"))
          || ${COD_SETTLEMENT} || ${MANUAL_REFUND})`,
    deleteRule: `${ACTIVE} && ${PREVIOUS_HEADER_DELETE} && ${roleGrant("delete")}`,
  }, orders);
  app.save(orders);

  const items = app.findCollectionByNameOrId("sales_order_items");
  unmarshal({
    createRule: `${ACTIVE} && ${TENANT} && ${roleGrant("create")} && order.account_email = account_email`,
    updateRule: `${ACTIVE} && ${PREVIOUS_UPDATE} && ${roleGrant("update")} && order.account_email = account_email && ${omitted("order")}`,
    // Removing a line is an edit to the order (e.g. a backorder split).
    deleteRule: `${ACTIVE} && ${PREVIOUS_DELETE} && ${roleGrant("update")} && order.account_email = account_email`,
  }, items);
  app.save(items);
}, (app) => {
  const orders = app.findCollectionByNameOrId("sales_orders");
  const items = app.findCollectionByNameOrId("sales_order_items");
  unmarshal({ createRule: PREVIOUS_CREATE, updateRule: PREVIOUS_UPDATE, deleteRule: PREVIOUS_HEADER_DELETE }, orders);
  orders.fields.removeByName("refund_reference");
  app.save(orders);
  unmarshal({ createRule: PREVIOUS_CREATE, updateRule: PREVIOUS_UPDATE, deleteRule: PREVIOUS_DELETE }, items);
  app.save(items);
  app.delete(app.findCollectionByNameOrId(GRANTS));
});
