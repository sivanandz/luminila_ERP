"use client";

import { useState, useEffect } from "react";
import { format } from "date-fns";
import {
    Activity,
    Search,

    RefreshCw,
    Package,
    Receipt,
    ShoppingCart,
    Users,
    FileText,
    Settings,
    LogIn,
    Download,
    Printer,
    Edit,
    Trash2,
    Plus,
    AlertTriangle,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";

import { Header } from "@/components/layout/Header";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card, CardContent } from "@/components/ui/card";
import {
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
} from "@/components/ui/select";
import { Badge } from "@/components/ui/badge";
import { ProtectedRoute } from "@/components/auth/ProtectedRoute";
import { toast } from "sonner";

import {
    getActivityLogs,
    getActivityStats,
    type ActivityLog,
    type ActivityAction,
    type EntityType,
} from "@/lib/activity";

const actionIcons: Record<ActivityAction, LucideIcon> = {
    create: Plus,
    update: Edit,
    delete: Trash2,
    login: LogIn,
    logout: LogIn,
    export: Download,
    print: Printer,
    status_change: RefreshCw,
    payment: Receipt,
    sync: RefreshCw,
};

const actionColors: Record<ActivityAction, string> = {
    create: "bg-green-500/20 text-green-400",
    update: "bg-blue-500/20 text-blue-400",
    delete: "bg-red-500/20 text-red-400",
    login: "bg-purple-500/20 text-purple-400",
    logout: "bg-gray-500/20 text-gray-400",
    export: "bg-yellow-500/20 text-yellow-400",
    print: "bg-primary/20 text-primary",
    status_change: "bg-orange-500/20 text-orange-400",
    payment: "bg-green-500/20 text-green-400",
    sync: "bg-cyan-500/20 text-cyan-400",
};

const entityIcons: Record<EntityType, LucideIcon> = {
    product: Package,
    invoice: FileText,
    sale: ShoppingCart,
    order: ShoppingCart,
    customer: Users,
    vendor: Users,
    purchase_order: FileText,
    grn: Package,
    user: Users,
    settings: Settings,
};

export default function ActivityPage() {
    const [logs, setLogs] = useState<ActivityLog[]>([]);
    const [loading, setLoading] = useState(true);
    // B-19: distinguish "no entries" from "could not read the audit trail".
    const [loadError, setLoadError] = useState<string | null>(null);
    const [stats, setStats] = useState<Awaited<ReturnType<typeof getActivityStats>> | null>(null);
    const [search, setSearch] = useState("");
    const [actionFilter, setActionFilter] = useState<string>("all");
    const [entityFilter, setEntityFilter] = useState<string>("all");

    const loadData = async () => {
        setLoading(true);
        try {
            const [logsData, statsData] = await Promise.all([
                getActivityLogs({
                    action: actionFilter !== "all" ? actionFilter as ActivityAction : undefined,
                    entity_type: entityFilter !== "all" ? entityFilter as EntityType : undefined,
                    search: search || undefined,
                }, 100),
                getActivityStats(),
            ]);
            if (!logsData.ok || !statsData.ok) {
                const reason = logsData.error || statsData.error || 'Audit log unavailable';
                setLoadError(reason);
                setLogs([]);
                setStats(null);
                toast.error("Could not load the activity log.");
            } else {
                setLoadError(null);
                setLogs(logsData.logs);
                setStats(statsData);
            }
        } catch (error) {
            console.error("Failed to load activity log:", error);
            setLoadError(error instanceof Error ? error.message : String(error));
            toast.error("Could not load the activity log.");
        } finally {
            setLoading(false);
        }
    };

    useEffect(() => {
        loadData();
        // eslint-disable-next-line react-hooks/exhaustive-deps -- loadData is recreated every render and reads the latest `search`, so adding it would refetch on every render; the effect intentionally refetches only when the filters change
    }, [actionFilter, entityFilter]);

    const handleSearch = () => {
        loadData();
    };

    return (
        <ProtectedRoute resource="activity" action="read">
        <div className="flex flex-col h-full overflow-hidden">
            <Header title="Activity Log" subtitle="System audit trail" />

            <div className="flex-1 overflow-y-auto p-3 sm:p-4 md:p-8 scroll-smooth">
                {/* Stats */}
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 md:gap-4 mb-6">
                    <Card className="bg-card border-border">
                        <CardContent className="pt-6 flex items-center gap-4">
                            <div className="p-3 rounded-lg bg-primary/10">
                                <Activity className="w-6 h-6 text-primary" />
                            </div>
                            <div>
                                <p className="text-sm text-muted-foreground">Today</p>
                                <p className="text-2xl font-semibold">{stats?.todayCount || 0}</p>
                            </div>
                        </CardContent>
                    </Card>
                    <Card className="bg-card border-border">
                        <CardContent className="pt-6 flex items-center gap-4">
                            <div className="p-3 rounded-lg bg-blue-500/10">
                                <Activity className="w-6 h-6 text-blue-400" />
                            </div>
                            <div>
                                <p className="text-sm text-muted-foreground">This Week</p>
                                <p className="text-2xl font-semibold">{stats?.weekCount || 0}</p>
                            </div>
                        </CardContent>
                    </Card>
                    <Card className="bg-card border-border">
                        <CardContent className="pt-6 flex items-center gap-4">
                            <div className="p-3 rounded-lg bg-green-500/10">
                                <Plus className="w-6 h-6 text-green-400" />
                            </div>
                            <div>
                                <p className="text-sm text-muted-foreground">Creates (7d)</p>
                                <p className="text-2xl font-semibold">
                                    {stats?.byAction?.create || 0}
                                </p>
                            </div>
                        </CardContent>
                    </Card>
                </div>

                {/* Filters */}
                <div className="mb-6 flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center sm:gap-4">
                    <div className="relative w-full sm:max-w-sm sm:flex-1">
                        <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
                        <Input
                            placeholder="Search activity..."
                            value={search}
                            onChange={(e) => setSearch(e.target.value)}
                            onKeyDown={(e) => e.key === 'Enter' && handleSearch()}
                            className="pl-10 bg-card"
                        />
                    </div>

                    <Select value={actionFilter} onValueChange={(v) => v && setActionFilter(v)}>
                        <SelectTrigger className="w-full bg-card sm:w-40">
                            <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                            <SelectItem value="all">All Actions</SelectItem>
                            <SelectItem value="create">Create</SelectItem>
                            <SelectItem value="update">Update</SelectItem>
                            <SelectItem value="delete">Delete</SelectItem>
                            <SelectItem value="export">Export</SelectItem>
                            <SelectItem value="print">Print</SelectItem>
                        </SelectContent>
                    </Select>

                    <Select value={entityFilter} onValueChange={(v) => v && setEntityFilter(v)}>
                        <SelectTrigger className="w-full bg-card sm:w-40">
                            <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                            <SelectItem value="all">All Entities</SelectItem>
                            <SelectItem value="product">Products</SelectItem>
                            <SelectItem value="invoice">Invoices</SelectItem>
                            <SelectItem value="sale">Sales</SelectItem>
                            <SelectItem value="customer">Customers</SelectItem>
                            <SelectItem value="purchase_order">Purchase Orders</SelectItem>
                        </SelectContent>
                    </Select>

                    <Button variant="outline" onClick={loadData} className="h-9 w-full sm:h-8 sm:w-auto">
                        <RefreshCw className={`w-4 h-4 mr-2 ${loading ? 'animate-spin' : ''}`} />
                        Refresh
                    </Button>
                </div>

                {/* Activity Feed */}
                <Card className="bg-card border-border">
                    <CardContent className="pt-6">
                        {loading ? (
                            <div className="text-center py-12 text-muted-foreground">Loading...</div>
                        ) : loadError ? (
                            <div className="text-center py-12" role="alert">
                                <AlertTriangle className="w-12 h-12 text-destructive mx-auto mb-3" />
                                <p className="font-medium text-foreground">Audit log unavailable</p>
                                <p className="text-sm text-muted-foreground mt-1">{loadError}</p>
                            </div>
                        ) : logs.length === 0 ? (
                            <div className="text-center py-12">
                                <Activity className="w-12 h-12 text-muted-foreground mx-auto mb-3" />
                                <p className="text-muted-foreground">No activity logs found</p>
                            </div>
                        ) : (
                            <div className="space-y-4">
                                {logs.map((log) => {
                                    const ActionIcon = actionIcons[log.action] || Activity;
                                    const EntityIcon = entityIcons[log.entity_type] || FileText;
                                    const colorClass = actionColors[log.action] || "bg-gray-500/20 text-gray-400";

                                    return (
                                        <div
                                            key={log.id}
                                            className="flex items-start gap-4 p-4 rounded-lg bg-muted/10 hover:bg-muted/20 transition-colors"
                                        >
                                            <div className={`p-2 rounded-lg ${colorClass.split(' ')[0]}`}>
                                                <ActionIcon className={`w-4 h-4 ${colorClass.split(' ')[1]}`} />
                                            </div>

                                            <div className="flex-1 min-w-0">
                                                <div className="mb-1 flex flex-wrap items-center gap-2">
                                                    <Badge variant="outline" className="text-xs capitalize">
                                                        {log.action.replace('_', ' ')}
                                                    </Badge>
                                                    <Badge variant="outline" className="text-xs capitalize">
                                                        <EntityIcon className="w-3 h-3 mr-1" />
                                                        {log.entity_type.replace('_', ' ')}
                                                    </Badge>
                                                </div>
                                                <p className="text-sm break-words">{log.description}</p>
                                                {/* B-18: a user with no display name still has a user_id; show it rather than leaving the action unattributed. */}
                                                {(log.user_name || log.user_id) && (
                                                    <p className="text-xs text-muted-foreground mt-1">
                                                        by {log.user_name || log.user_id}
                                                    </p>
                                                )}
                                            </div>

                                            <div className="text-xs text-muted-foreground whitespace-nowrap">
                                                {format(new Date(log.created_at), "dd MMM, HH:mm")}
                                            </div>
                                        </div>
                                    );
                                })}
                            </div>
                        )}
                    </CardContent>
                </Card>
            </div>
        </div>
        </ProtectedRoute>
    );
}


