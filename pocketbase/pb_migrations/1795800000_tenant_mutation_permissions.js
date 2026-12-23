/// <reference path="../pb_data/types.d.ts" />

// PocketBase 0.25 can resolve a JSON path in a rule, but cannot test exact
// membership in a nested JSON array. Project each grant as a row so rules can
// match the user, tenant, resource and action together. The view has no public
// API rules and reflects role edits and revocations without a sync step.
const viewName = 'tenant_mutation_permissions';
const viewQuery = `
    SELECT (link.id || ':' || resource.value || ':' || permission.key) AS id,
           link.user AS user_id, link.account_email AS tenant_email,
           resource.value AS resource, permission.value AS action
    FROM user_roles AS link
    JOIN roles AS role ON role.id = link.role
    CROSS JOIN json_each('["products","vendors","purchase_orders"]') AS resource
    CROSS JOIN json_each(
        CASE
            WHEN role.is_system = TRUE AND lower(trim(role.name)) IN ('admin', 'super admin')
                THEN '["create","update","delete"]'
            WHEN json_type(role.permissions, '$.' || resource.value) = 'array'
                THEN json_extract(role.permissions, '$.' || resource.value)
            ELSE '[]'
        END
    ) AS permission
    WHERE link.account_email != ''
      AND (role.is_system = TRUE OR role.account_email = '' OR role.account_email = link.account_email)
      AND permission.type = 'text'
      AND permission.value IN ('create', 'update', 'delete')
`;

const scope = '@collection.tenant_mutation_permissions:grant';
const resources = ['products', 'vendors', 'purchase_orders'];
const actions = ['create', 'update', 'delete'];

function grantSuffix(resource, action) {
    return ` && @request.auth.collectionName = "users" && (` +
        `${scope}.user_id ?= @request.auth.id && ` +
        `(${scope}.tenant_email ?= @request.auth.account_email || ` +
        `(@request.auth.account_email = "" && ${scope}.tenant_email ?= @request.auth.email)) && ` +
        `${scope}.resource ?= "${resource}" && ${scope}.action ?= "${action}")`;
}

migrate((app) => {
    app.save(new Collection({ type: 'view', name: viewName, viewQuery }));

    for (const resource of resources) {
        const collection = app.findCollectionByNameOrId(resource);
        const rules = {};
        for (const action of actions) {
            const key = action + 'Rule';
            const previous = collection[key];
            // Preserve locked rules and compose with any deployed tenant guards.
            if (previous != null) {
                rules[key] = '(' + (String(previous).trim() || '@request.auth.id != ""') + ')' +
                    grantSuffix(resource, action);
            }
        }
        unmarshal(rules, collection);
        app.save(collection);
    }
}, (app) => {
    for (const resource of resources) {
        const collection = app.findCollectionByNameOrId(resource);
        const rules = {};
        for (const action of actions) {
            const key = action + 'Rule';
            const rule = String(collection[key]);
            const suffix = grantSuffix(resource, action);
            if (rule.startsWith('(') && rule.endsWith(')' + suffix)) {
                rules[key] = rule.slice(1, -suffix.length - 1);
            }
        }
        unmarshal(rules, collection);
        app.save(collection);
    }
    app.delete(app.findCollectionByNameOrId(viewName));
});
