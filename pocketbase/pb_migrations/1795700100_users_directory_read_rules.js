/// <reference path="../pb_data/types.d.ts" />

const DIRECTORY_READERS = "user_directory_readers";
const TENANT =
  '((@request.auth.account_email != "" && account_email = @request.auth.account_email)' +
  ' || (@request.auth.account_email = "" && account_email = @request.auth.email))';
const READ_RULE =
  `@request.auth.id != "" && (id = @request.auth.id || (${TENANT} && @collection.${DIRECTORY_READERS}.id ?= @request.auth.id))`;

migrate((app) => {
  // PocketBase 0.25 rules can extract JSON paths but cannot check membership
  // in a nested JSON array. Keep the grant derived from the current role rows.
  app.save(new Collection({
    name: DIRECTORY_READERS,
    type: "view",
    listRule: null,
    viewRule: null,
    viewQuery: `
      SELECT u.id
      FROM users AS u
      WHERE EXISTS (
        SELECT 1
        FROM user_roles AS ur
        JOIN roles AS r ON r.id = ur.role
        WHERE ur.user = u.id
          AND ur.account_email = COALESCE(NULLIF(u.account_email, ''), u.email)
          AND (r.is_system = TRUE OR r.account_email = '' OR r.account_email = ur.account_email)
          AND (
            (r.is_system = TRUE AND LOWER(TRIM(r.name)) IN ('admin', 'super admin'))
            OR EXISTS (
              SELECT 1
              FROM json_each(CASE WHEN json_type(r.permissions, '$.users') = 'array'
                THEN json_extract(r.permissions, '$.users') ELSE '[]' END) AS permission
              WHERE permission.type = 'text' AND permission.value = 'read'
            )
          )
      )
    `,
  }));

  const users = app.findCollectionByNameOrId("users");
  users.listRule = READ_RULE;
  users.viewRule = READ_RULE;
  return app.save(users);
}, (app) => {
  // Keep directory reads closed on rollback. Self reads still work.
  const users = app.findCollectionByNameOrId("users");
  users.listRule = '@request.auth.id != "" && id = @request.auth.id';
  users.viewRule = users.listRule;
  app.save(users);
  return app.delete(app.findCollectionByNameOrId(DIRECTORY_READERS));
});
