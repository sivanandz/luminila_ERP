/**
 * The built-in roles every store starts from. `single-account-bootstrap.ts`
 * seeds them; the setup wizard that used the rest of this module was retired.
 */

export const DEFAULT_SETUP_ROLES = [
    {
        name: "Admin",
        description: "Full access to all features and administration",
        is_system: true,
        permissions: {
            products: ["create", "read", "update", "delete", "print", "export"],
            inventory: ["create", "read", "update", "delete", "print", "export"],
            sales: ["create", "read", "update", "delete", "print", "export"],
            invoices: ["create", "read", "update", "delete", "print", "export"],
            customers: ["create", "read", "update", "delete", "print", "export"],
            vendors: ["create", "read", "update", "delete", "print", "export"],
            purchase_orders: ["create", "read", "update", "delete", "print", "export"],
            reports: ["read", "export"],
            settings: ["read", "update"],
            users: ["create", "read", "update", "delete"],
            activity: ["read"],
        },
    },
    {
        name: "Manager",
        description: "Manage store operations and view analytics",
        is_system: true,
        permissions: {
            products: ["create", "read", "update", "print", "export"],
            inventory: ["create", "read", "update", "print", "export"],
            sales: ["create", "read", "update", "print", "export"],
            invoices: ["create", "read", "update", "print", "export"],
            customers: ["create", "read", "update", "print", "export"],
            vendors: ["create", "read", "update", "print", "export"],
            purchase_orders: ["create", "read", "update", "print", "export"],
            reports: ["read", "export"],
            settings: ["read"],
            users: ["read"],
            activity: ["read"],
        },
    },
    {
        name: "Staff",
        description: "Point of sale and daily inventory updates",
        is_system: true,
        permissions: {
            products: ["read"],
            inventory: ["read", "update"],
            sales: ["create", "read", "print"],
            invoices: ["create", "read", "print"],
            customers: ["create", "read", "update"],
            vendors: ["read"],
            purchase_orders: ["read"],
            reports: [],
            settings: [],
            users: [],
            activity: ["read"],
        },
    },
    {
        name: "Viewer",
        description: "Read-only access for audits and reviews",
        is_system: true,
        permissions: {
            products: ["read"],
            inventory: ["read"],
            sales: ["read"],
            invoices: ["read"],
            customers: ["read"],
            vendors: ["read"],
            purchase_orders: ["read"],
            reports: ["read"],
            settings: [],
            users: [],
            activity: ["read"],
        },
    },
];
