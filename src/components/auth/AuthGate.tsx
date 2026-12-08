"use client";

import { useEffect } from "react";
import { usePathname, useRouter } from "next/navigation";
import { useAuth } from "@/contexts/AuthContext";
import { isPublicAppPath } from "@/lib/public-surfaces";
import { pb } from "@/lib/pocketbase";
import { isWhatsAppConfigured } from "@/lib/whatsapp";

/**
 * Route-level authentication gate.
 *
 * The shell used to render every page to every visitor and only show a sign-in
 * card on two of them. This redirects an unauthenticated visitor to the login
 * screen and keeps the public routes reachable: the storefront checkout and
 * tracking pages (hosted on a public host) and first-run setup.
 */
export function AuthGate({ children }: { children: React.ReactNode }) {
    const { isValid, isLoading } = useAuth();
    const pathname = usePathname();
    const router = useRouter();

    const isPublic = isPublicAppPath(pathname);
    const mustRedirect = !isLoading && !isValid && !isPublic;

    // SEC-1: the dev server has no desktop shell to inject the sidecar token,
    // and rendering it into unauthenticated pages exposed it to any visitor.
    // A signed-in operator fetches it from an authenticated route instead.
    useEffect(() => {
        if (!isValid || process.env.NODE_ENV === "production") return;
        if (isWhatsAppConfigured()) return;
        const token = pb.authStore.token;
        void fetch("/api/whatsapp/sidecar-token", {
            headers: token ? { Authorization: `Bearer ${token}` } : {},
            cache: "no-store",
        })
            .then((res) => (res.ok ? res.json() : null))
            .then((data: { token?: string } | null) => {
                if (data?.token && typeof window !== "undefined") {
                    window.__WPPCONNECT_SECRET__ = data.token;
                }
            })
            .catch(() => {
                /* WhatsApp simply stays unconfigured this session */
            });
    }, [isValid]);

    useEffect(() => {
        if (!mustRedirect) return;
        const next = pathname && pathname !== "/" ? `?next=${encodeURIComponent(pathname)}` : "";
        router.replace(`/login${next}`);
    }, [mustRedirect, pathname, router]);

    if (isLoading && !isPublic) {
        return (
            <div className="flex h-full w-full flex-1 items-center justify-center bg-background text-sm text-moonstone">
                Loading session...
            </div>
        );
    }

    if (mustRedirect) {
        return (
            <div className="flex h-full w-full flex-1 items-center justify-center bg-background text-sm text-moonstone">
                Redirecting to sign in...
            </div>
        );
    }

    return <>{children}</>;
}
