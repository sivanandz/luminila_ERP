"use client";

import type { ReactNode } from "react";
import { ProtectedRoute } from "@/components/auth/ProtectedRoute";

// FIN-2: every report page requires the reports:read capability.
export default function ReportsLayout({ children }: { children: ReactNode }) {
    return <ProtectedRoute resource="reports" action="read">{children}</ProtectedRoute>;
}
