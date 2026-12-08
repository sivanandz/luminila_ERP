"use client";

import { useState } from "react";
import { Printer, MessageCircle, Copy, ExternalLink } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Textarea } from "@/components/ui/textarea";
import {
    Dialog,
    DialogContent,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from "@/components/ui/dialog";
import {
    Table,
    TableBody,
    TableCell,
    TableHead,
    TableHeader,
    TableRow,
} from "@/components/ui/table";
import { formatINR } from "@/lib/gst";
import {
    buildWhatsAppDueReminderMessage,
    generatePartyStatementHtml,
    type PartyLedgerSummary,
} from "@/lib/party-ledger";
import type { StoreSettings } from "@/lib/invoice";

interface PartyFinancialLedgerPanelProps {
    partyName: string;
    partyPhone?: string | null;
    partyGstin?: string | null;
    ledger: PartyLedgerSummary | null;
    loading?: boolean;
    storeSettings?: Partial<StoreSettings> | null;
}

export function PartyFinancialLedgerPanel({
    partyName,
    partyPhone,
    partyGstin,
    ledger,
    loading,
    storeSettings,
}: PartyFinancialLedgerPanelProps) {
    const [showReminder, setShowReminder] = useState(false);
    const [reminderText, setReminderText] = useState("");

    const handlePrintStatement = () => {
        if (!ledger) return;
        const html = generatePartyStatementHtml({
            partyName,
            partyPhone: partyPhone || undefined,
            partyGstin: partyGstin || undefined,
            storeSettings,
            ledger,
        });
        const win = window.open("", "_blank", "width=900,height=700");
        if (!win) {
            toast.error("Pop-up blocked; allow pop-ups to print statement.");
            return;
        }
        win.document.write(html);
        win.document.close();
        win.focus();
        setTimeout(() => win.print(), 300);
    };

    const handleOpenReminder = () => {
        if (!ledger) return;
        const overdueBills = ledger.rows
            .filter((r) => (r.outstandingAmount || 0) > 0)
            .map((r) => ({
                docNumber: r.docNumber,
                outstanding: r.outstandingAmount || 0,
                dueDate: r.dueDate,
            }));
        setReminderText(
            buildWhatsAppDueReminderMessage({
                partyName,
                storeName: storeSettings?.store_name || "Our Store",
                closingBalance: ledger.closingBalance,
                overdueBills,
                upiId: storeSettings?.upi_id,
            })
        );
        setShowReminder(true);
    };

    const handleLaunchWhatsApp = () => {
        const cleanPhone = String(partyPhone || "").replace(/[^0-9]/g, "");
        const withCountry = cleanPhone.length === 10 ? `91${cleanPhone}` : cleanPhone;
        const url = withCountry
            ? `https://wa.me/${withCountry}?text=${encodeURIComponent(reminderText)}`
            : `https://wa.me/?text=${encodeURIComponent(reminderText)}`;
        window.open(url, "_blank", "noopener,noreferrer");
        setShowReminder(false);
    };

    if (loading) {
        return <div className="py-10 text-center text-muted-foreground">Loading financial ledger...</div>;
    }

    if (!ledger) {
        return <div className="py-10 text-center text-muted-foreground">No financial ledger data available.</div>;
    }

    return (
        <div className="space-y-4">
            {/* Summary Strip */}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                <Card className="bg-muted/30">
                    <CardContent className="pt-4 pb-3">
                        <div className="text-xs text-muted-foreground">Opening Balance</div>
                        <div className="text-base font-mono font-semibold">{formatINR(ledger.openingBalance)}</div>
                    </CardContent>
                </Card>
                <Card className="bg-muted/30">
                    <CardContent className="pt-4 pb-3">
                        <div className="text-xs text-muted-foreground">Total Debit</div>
                        <div className="text-base font-mono font-semibold">{formatINR(ledger.totalDebit)}</div>
                    </CardContent>
                </Card>
                <Card className="bg-muted/30">
                    <CardContent className="pt-4 pb-3">
                        <div className="text-xs text-muted-foreground">Total Credit</div>
                        <div className="text-base font-mono font-semibold">{formatINR(ledger.totalCredit)}</div>
                    </CardContent>
                </Card>
                <Card className="bg-primary/10 border-primary/30">
                    <CardContent className="pt-4 pb-3">
                        <div className="text-xs text-muted-foreground">Closing Balance</div>
                        <div className="text-base font-mono font-bold text-primary">
                            {formatINR(ledger.closingBalance)} <span className="text-xs">{ledger.closingSide}</span>
                        </div>
                    </CardContent>
                </Card>
            </div>

            {/* Ageing Buckets & Actions */}
            <div className="flex flex-wrap items-center justify-between gap-3 p-3 rounded-lg border border-border bg-card">
                <div className="flex flex-wrap items-center gap-2 text-xs">
                    <span className="text-muted-foreground font-medium mr-1">Ageing:</span>
                    <Badge variant="outline">Current: {formatINR(ledger.ageing.current)}</Badge>
                    <Badge variant="outline">1–30d: {formatINR(ledger.ageing.days_1_30)}</Badge>
                    <Badge variant="outline">31–60d: {formatINR(ledger.ageing.days_31_60)}</Badge>
                    <Badge variant="outline" className="text-amber-400 border-amber-500/40">
                        61–90d: {formatINR(ledger.ageing.days_61_90)}
                    </Badge>
                    <Badge variant="outline" className="text-red-400 border-red-500/40">
                        90+d: {formatINR(ledger.ageing.days_90_plus)}
                    </Badge>
                </div>
                <div className="flex items-center gap-2">
                    <Button size="sm" variant="outline" onClick={handlePrintStatement}>
                        <Printer className="w-3.5 h-3.5 mr-1.5" />
                        Print / PDF Statement
                    </Button>
                    {ledger.partyType === "customer" && ledger.closingBalance > 0 && ledger.closingSide === "Dr" && (
                        <Button size="sm" onClick={handleOpenReminder}>
                            <MessageCircle className="w-3.5 h-3.5 mr-1.5" />
                            Send Due Reminder
                        </Button>
                    )}
                </div>
            </div>

            {/* Ledger Table */}
            <Card className="bg-card border-border">
                <CardHeader className="pb-2">
                    <CardTitle className="text-sm font-semibold">Statement of Account</CardTitle>
                </CardHeader>
                <CardContent>
                    {ledger.rows.length === 0 ? (
                        <div className="py-8 text-center text-sm text-muted-foreground">No transactions yet</div>
                    ) : (
                        <Table>
                            <TableHeader>
                                <TableRow>
                                    <TableHead>Date</TableHead>
                                    <TableHead>Document</TableHead>
                                    <TableHead>Particulars</TableHead>
                                    <TableHead className="text-right">Debit</TableHead>
                                    <TableHead className="text-right">Credit</TableHead>
                                    <TableHead className="text-right">Balance</TableHead>
                                </TableRow>
                            </TableHeader>
                            <TableBody>
                                {ledger.rows.map((r) => (
                                    <TableRow key={`${r.docType}-${r.id}`}>
                                        <TableCell className="text-xs font-mono">{r.date || "-"}</TableCell>
                                        <TableCell className="text-xs font-mono font-medium">{r.docNumber}</TableCell>
                                        <TableCell className="text-xs">{r.description}</TableCell>
                                        <TableCell className="text-right font-mono text-xs">
                                            {r.debit > 0 ? formatINR(r.debit) : "-"}
                                        </TableCell>
                                        <TableCell className="text-right font-mono text-xs text-emerald-400">
                                            {r.credit > 0 ? formatINR(r.credit) : "-"}
                                        </TableCell>
                                        <TableCell className="text-right font-mono text-xs font-semibold">
                                            {formatINR(r.runningBalance)} {r.balanceSide}
                                        </TableCell>
                                    </TableRow>
                                ))}
                            </TableBody>
                        </Table>
                    )}
                </CardContent>
            </Card>

            {/* Editable WhatsApp Due Reminder Modal */}
            <Dialog open={showReminder} onOpenChange={setShowReminder}>
                <DialogContent className="max-w-lg">
                    <DialogHeader>
                        <DialogTitle>Review &amp; Edit Payment Reminder</DialogTitle>
                    </DialogHeader>
                    <Textarea
                        rows={9}
                        value={reminderText}
                        onChange={(e) => setReminderText(e.target.value)}
                        className="text-xs font-sans"
                    />
                    <DialogFooter className="gap-2">
                        <Button
                            variant="outline"
                            onClick={() => {
                                navigator.clipboard.writeText(reminderText);
                                toast.success("Copied to clipboard");
                            }}
                        >
                            <Copy className="w-3.5 h-3.5 mr-1.5" />
                            Copy
                        </Button>
                        <Button onClick={handleLaunchWhatsApp}>
                            <ExternalLink className="w-3.5 h-3.5 mr-1.5" />
                            Open in WhatsApp
                        </Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>
        </div>
    );
}
