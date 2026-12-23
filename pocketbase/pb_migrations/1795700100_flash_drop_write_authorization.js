/// <reference path="../pb_data/types.d.ts" />

const AUTH_EMAIL = '@request.auth.email';
const AUTH_TENANT = '@request.auth.account_email';
const AUTHENTICATED = '@request.auth.id != "" && @request.auth.email != ""';
const ROLE_LINK = '@collection.user_roles:flash_writer';

// Admin and Manager have product pricing authority in the seeded roles.
// Bind the role, user and tenant checks to the same assignment.
function campaignWriter(tenant, allowManager) {
  const owner = `(${tenant} = ${AUTH_EMAIL} && (${AUTH_TENANT} = "" || ${AUTH_TENANT} = ${AUTH_EMAIL}))`;
  const role = allowManager
    ? `(${ROLE_LINK}.role.name ?= "Admin" || ${ROLE_LINK}.role.name ?= "Manager")`
    : `${ROLE_LINK}.role.name ?= "Admin"`;
  return `${AUTHENTICATED} && (${owner} || (${tenant} = ${AUTH_TENANT} && ${ROLE_LINK}.user ?= @request.auth.id && ${ROLE_LINK}.account_email ?= ${AUTH_TENANT} && ${ROLE_LINK}.role.is_system ?= true && ${role}))`;
}

migrate((app) => {
  const drops = app.findCollectionByNameOrId('flash_drops');
  unmarshal({
    createRule: campaignWriter('@request.body.account_email', true),
    updateRule: `${campaignWriter('account_email', true)} && @request.body.account_email:isset = false`,
    // Campaign deletion cascades to reservations, so use the same authority
    // as destructive actions on core sales records: tenant owner or Admin.
    deleteRule: campaignWriter('account_email', false),
  }, drops);
  app.save(drops);

  const reservations = app.findCollectionByNameOrId('flash_drop_reservations');
  // Checkout and payment settlement already use a tenant superuser client.
  unmarshal({ createRule: null, updateRule: null, deleteRule: null }, reservations);
  app.save(reservations);
}, () => {
  // Do not restore tenant-only writes to checkout pricing or the hold ledger.
});
