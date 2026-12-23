/// <reference path="../pb_data/types.d.ts" />

// Match the customer update policy from 1793003404_customers_rbac_repair.js.
// Keep the existing tenant rules and leave reads available to tenant members.
const LOYALTY_CUSTOMER_WRITER =
  '(@request.auth.id != "" && (@request.auth.email = account_email || (@collection.user_roles:auth.user ?= @request.auth.id && (@collection.user_roles:auth.role.name ?= "Admin" || @collection.user_roles:auth.role.name ?= "Manager" || @collection.user_roles:auth.role.name ?= "Staff"))))';
const LOYALTY_WRITER_SUFFIX = `) && ${LOYALTY_CUSTOMER_WRITER}`;

function updateLoyaltyWriteRules(app, rollback) {
  for (const name of ['loyalty_accounts', 'loyalty_transactions']) {
    const collection = app.findCollectionByNameOrId(name);
    const changes = {};
    for (const key of ['createRule', 'updateRule', 'deleteRule']) {
      const rawRule = collection[key];
      if (rawRule == null) continue; // Already restricted to superusers.
      const rule = String(rawRule);
      if (rollback) {
        if (rule === LOYALTY_CUSTOMER_WRITER) changes[key] = '';
        else if (rule.startsWith('(') && rule.endsWith(LOYALTY_WRITER_SUFFIX)) {
          changes[key] = rule.slice(1, -LOYALTY_WRITER_SUFFIX.length);
        }
      } else if (rule !== LOYALTY_CUSTOMER_WRITER && !rule.endsWith(LOYALTY_WRITER_SUFFIX)) {
        changes[key] = rule ? `(${rule}) && ${LOYALTY_CUSTOMER_WRITER}` : LOYALTY_CUSTOMER_WRITER;
      }
    }
    unmarshal(changes, collection);
    app.save(collection);
  }
}

migrate(
  (app) => updateLoyaltyWriteRules(app, false),
  (app) => updateLoyaltyWriteRules(app, true),
);
