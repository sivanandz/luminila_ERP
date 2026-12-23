/// <reference path="../pb_data/types.d.ts" />

// Extend 1795500000 on existing databases. The legacy keys are still read
// regardless of category, so all of their rows need the same write boundary
// as store_config. Keep list/view rules and existing data intact.
const MEMBER =
  '(@request.auth.email != "" && (account_email = @request.auth.email || account_email = @request.auth.account_email))';
const BODY_OWNER =
  '(@request.body.account_email:isset = false || @request.body.account_email = @request.auth.email || @request.body.account_email = @request.auth.account_email)';
const ADMIN_OR_OWNER =
  '(@request.auth.id != "" && (@request.auth.email = account_email || (@collection.user_roles:auth.user ?= @request.auth.id && @collection.user_roles:auth.role.name ?= "Admin")))';

// Keep in sync with the flat invoice fields and aliases in src/lib/invoice.ts,
// and the tax aliases in src/lib/channel-orders.ts.
const FINANCIAL_KEYS = [
  'store_name', 'store_gstin', 'store_address', 'store_city', 'store_state',
  'store_state_code', 'store_pincode', 'store_phone', 'store_email', 'store_pan',
  'bank_name', 'bank_account_no', 'bank_ifsc', 'bank_branch', 'upi_id',
  'invoice_prefix', 'invoice_terms', 'invoice_footer', 'store_logo', 'default_print_mode',
  'is_gst_registered', 'isGstRegistered', 'storeName', 'address', 'city', 'state', 'pincode',
  'phone', 'email', 'gstin', 'stateCode', 'pan', 'whatsappPhone', 'companyLogo',
];

function writeRules(protectFinancial) {
  const ordinary = (key, category, patch = false) => {
    const keys = ['gateway_secrets', 'eway_bill', 'store_config', 'whatsapp_binding'].map(
      (value) => `${key} != "${value}"`
    );
    if (protectFinancial) {
      // PocketBase LIKE accepts explicit SQL wildcards. Escape both underscores.
      keys.push(String.raw`${key} !~ "store\_settings\_%"`);
      keys.push(...FINANCIAL_KEYS.map((value) => `${key} != "${value}"`));
    }
    const categories = [`${category} != "store_config"`, `${category} != "gateway_secrets"`];
    if (patch) {
      // An omitted key is NULL, and PocketBase's NOT LIKE on NULL does not match.
      return `((${key}:isset = false || (${keys.join(' && ')})) && (${category}:isset = false || (${categories.join(' && ')})))`;
    }
    return `(${[...keys, ...categories].join(' && ')})`;
  };
  const current = ordinary('key', 'category');
  const submitted = ordinary('@request.body.key', '@request.body.category', protectFinancial);
  const signedIn = '@request.auth.id != ""';
  // Create rules can check the proposed record; update rules see the old row
  // and must also check the submitted key/category before permitting a re-key.
  const createAccess = protectFinancial
    ? `(${current} || (${MEMBER} && ${ADMIN_OR_OWNER}))`
    : `(${submitted} || ${ADMIN_OR_OWNER})`;
  return {
    createRule: `${signedIn} && ${BODY_OWNER} && ${createAccess}`,
    updateRule: `${signedIn} && ${MEMBER} && @request.body.account_email:isset = false && (${current} || ${ADMIN_OR_OWNER}) && (${submitted} || ${ADMIN_OR_OWNER})`,
    deleteRule: `${signedIn} && ${MEMBER} && (${current} || ${ADMIN_OR_OWNER})`,
  };
}

function saveRules(app, protectFinancial) {
  const collection = app.findCollectionByNameOrId('store_settings');
  unmarshal(writeRules(protectFinancial), collection);
  app.save(collection);
}

migrate((app) => saveRules(app, true), (app) => saveRules(app, false));
