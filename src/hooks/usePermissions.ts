"use client";

import { useState, useEffect, useCallback } from "react";
import { useAuth } from "@/contexts/AuthContext";
import {
    getCurrentUserPermissions,
    isAdmin as checkIsAdmin,
    type Resource,
    type Permission,
} from "@/lib/rbac";

export type { Resource, Permission };

interface UsePermissionsResult {
    permissions: Record<Resource, Permission[]>;
    loading: boolean;
    isAdmin: boolean;
    hasPermission: (resource: Resource, action: Permission) => boolean;
    can: (resource: Resource, action: Permission) => boolean;
    canCreate: (resource: Resource) => boolean;
    canRead: (resource: Resource) => boolean;
    canUpdate: (resource: Resource) => boolean;
    canDelete: (resource: Resource) => boolean;
    canMutateCatalog: (action: "create" | "update" | "delete") => boolean;
    refresh: () => Promise<void>;
}

export function usePermissions(): UsePermissionsResult {
    const { user, isValid } = useAuth();
    const [permissions, setPermissions] = useState<Record<Resource, Permission[]>>(
        {} as Record<Resource, Permission[]>
    );
    const [loading, setLoading] = useState(true);
    const [admin, setAdmin] = useState(false);

    const loadPermissions = useCallback(async () => {
        if (!user || !isValid) {
            setPermissions({} as Record<Resource, Permission[]>);
            setAdmin(false);
            setLoading(false);
            return;
        }

        setLoading(true);
        try {
            const [perms, adminStatus] = await Promise.all([
                getCurrentUserPermissions(),
                checkIsAdmin(user.id),
            ]);
            setPermissions(perms);
            setAdmin(adminStatus);
        } catch (error) {
            // Fail closed (A7): keeping the previous permissions would leave a
            // signed-in user with the last account's rights after a failed load.
            console.error("Error loading permissions:", error);
            setPermissions({} as Record<Resource, Permission[]>);
            setAdmin(false);
        } finally {
            setLoading(false);
        }
    }, [user, isValid]);

    useEffect(() => {
        loadPermissions();
    }, [loadPermissions]);

    const hasPermission = useCallback(
        (resource: Resource, action: Permission): boolean => {
            if (admin) return true; // Admins have all permissions
            const resourcePerms = permissions[resource] || [];
            return resourcePerms.includes(action);
        },
        [permissions, admin]
    );

    const can = hasPermission;
    const canCreate = (resource: Resource) => hasPermission(resource, "create");
    const canRead = (resource: Resource) => hasPermission(resource, "read");
    const canUpdate = (resource: Resource) => hasPermission(resource, "update");
    const canDelete = (resource: Resource) => hasPermission(resource, "delete");

    const identity = user as { email?: string; account_email?: string } | null;
    const ownsCatalog = Boolean(identity?.email && (!identity.account_email || identity.account_email === identity.email));
    const canMutateCatalog = (action: "create" | "update" | "delete") =>
        isValid && (ownsCatalog || (!loading && hasPermission("inventory", action)));

    return {
        permissions,
        loading,
        isAdmin: admin,
        hasPermission,
        can,
        canCreate,
        canRead,
        canUpdate,
        canDelete,
        canMutateCatalog,
        refresh: loadPermissions,
    };
}

// ===========================================
// SPECIFIC RESOURCE HOOKS
// ===========================================

export function useCanManageUsers(): boolean {
    const { can, isAdmin } = usePermissions();
    return isAdmin || can("users", "update");
}

export function useCanAccessReports(): boolean {
    const { can } = usePermissions();
    return can("reports", "read");
}

export function useCanManageSettings(): boolean {
    const { can, isAdmin } = usePermissions();
    return isAdmin || can("settings", "update");
}

export function useCanCreateInvoices(): boolean {
    const { can } = usePermissions();
    return can("invoices", "create");
}

export function useCanManageInventory(): boolean {
    const { can } = usePermissions();
    return can("inventory", "update");
}
