/// <reference path="../pb_data/types.d.ts" />

// Apply the consent rule from 1795500000 to databases that already ran it.
// Match customers.updateRule's owner / Admin / Manager / Staff policy. Check
// the saved values, including the tenant of an optional customer relation.
const CONSENT_CREATE_RULE = [
  '@request.auth.id != "" && @request.auth.email != "" && account_email != ""',
  '(account_email = @request.auth.account_email || (@request.auth.account_email = "" && account_email = @request.auth.email))',
  '(@request.auth.email = account_email || (@collection.user_roles:auth.user ?= @request.auth.id && (@collection.user_roles:auth.role.name ?= "Admin" || @collection.user_roles:auth.role.name ?= "Manager" || @collection.user_roles:auth.role.name ?= "Staff")))',
  '(customer = "" || customer.account_email = account_email)',
].join(' && ');

migrate((app) => {
  const col = app.findCollectionByNameOrId('consent_events');
  col.createRule = CONSENT_CREATE_RULE;
  app.save(col);
}, (app) => {
  const col = app.findCollectionByNameOrId('consent_events');
  col.createRule = '@request.auth.id != "" && (@request.body.account_email:isset = false || @request.body.account_email = @request.auth.email || @request.body.account_email = @request.auth.account_email)';
  app.save(col);
});
