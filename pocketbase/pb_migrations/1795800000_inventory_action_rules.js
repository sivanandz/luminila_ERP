/// <reference path="../pb_data/types.d.ts" />

const AUTH = '@request.auth.id != "" && @request.auth.email != ""';
const TENANT = '(account_email = @request.auth.email || account_email = @request.auth.account_email)';
const FREEZE_TENANT = '@request.body.account_email:isset = false';
const BODY_TENANT = '@request.body.account_email = @request.auth.email || @request.body.account_email = @request.auth.account_email';
const OWNER = '@request.auth.email = account_email';
const GRANT = '@collection.inventory_action_grants:grant';
const ACTIONS = ['create', 'update', 'delete'];

// PocketBase uses ?= to match any joined row; = requires all joined rows to match.
const may = (action, scope) =>
    `(@request.auth.email = ${scope} || (${GRANT}.user_id ?= @request.auth.id && ${GRANT}.account_email ?= ${scope} && ${GRANT}.can_${action} ?= 1))`;

// The rules from 1795500000, restored only on an explicit migration rollback.
const OLD_WRITER =
    `(${OWNER} || (@collection.user_roles:auth.user ?= @request.auth.id && (@collection.user_roles:auth.role.name ?= "Admin" || @collection.user_roles:auth.role.name ?= "Manager" || @collection.user_roles:auth.role.name ?= "Staff" || @collection.user_roles:auth.role.is_system ?= false)))`;
const OLD_TENANT = `(@request.auth.email != "" && ${TENANT})`;

migrate((app) => {
    // Each row belongs to one assignment. The rule must match its user, tenant,
    // and action together. Parse the array so a string or unrelated key cannot grant access.
    const actionColumns = ACTIONS.map((action) => `
        CAST(MAX(CASE WHEN (r.is_system = 1 AND lower(trim(r.name)) IN ('admin', 'super admin'))
            OR (permission.type = 'text' AND permission.value = '${action}')
            THEN 1 ELSE 0 END) AS INTEGER) AS can_${action}`);
    app.save(new Collection({
        type: 'view',
        name: 'inventory_action_grants',
        viewQuery: `
            SELECT ur.id, ur.user AS user_id, ur.account_email, ${actionColumns.join(',')}
            FROM user_roles AS ur JOIN roles AS r ON r.id = ur.role
            LEFT JOIN json_each(
                CASE WHEN json_type(r.permissions, '$.inventory') = 'array'
                     THEN json_extract(r.permissions, '$.inventory') ELSE '[]' END
            ) AS permission
            WHERE ur.account_email != ''
              AND (r.is_system = 1 OR r.account_email = '' OR r.account_email = ur.account_email)
            GROUP BY ur.id
        `,
    }));

    const variants = app.findCollectionByNameOrId('product_variants');
    unmarshal({
        createRule: `${AUTH} && @request.body.account_email != "" && (${BODY_TENANT}) && ${may('create', '@request.body.account_email')}`,
        updateRule: `${AUTH} && ${TENANT} && ${FREEZE_TENANT} && ${may('update', 'account_email')}`,
        deleteRule: `${AUTH} && ${TENANT} && ${may('delete', 'account_email')}`,
    }, variants);
    app.save(variants);

    // Deleting a product also deletes its variants through the product relation.
    const products = app.findCollectionByNameOrId('products');
    unmarshal({ deleteRule: `${AUTH} && ${TENANT} && ${may('delete', 'account_email')}` }, products);
    app.save(products);
}, (app) => {
    const variants = app.findCollectionByNameOrId('product_variants');
    unmarshal({
        createRule: `(@request.auth.id != "" && (@request.body.account_email:isset = false || ${BODY_TENANT})) && ${OLD_WRITER}`,
        updateRule: `(@request.auth.id != "" && ${OLD_TENANT} && ${FREEZE_TENANT}) && ${OLD_WRITER}`,
        deleteRule: `(@request.auth.id != "" && ${OLD_TENANT}) && ${OLD_WRITER}`,
    }, variants);
    app.save(variants);

    const products = app.findCollectionByNameOrId('products');
    unmarshal({ deleteRule: `@request.auth.id != "" && ${OLD_TENANT}` }, products);
    app.save(products);
    app.delete(app.findCollectionByNameOrId('inventory_action_grants'));
});
