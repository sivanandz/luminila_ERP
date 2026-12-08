"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { format, startOfMonth, endOfMonth } from "date-fns";
import { ArrowLeft, Download, FileCode2, RefreshCw } from "lucide-react";
import { toast } from "sonner";

import { Header } from "@/components/layout/Header";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
    Table,
    TableBody,
    TableCell,
    TableHead,
    TableHeader,
    TableRow,
} from "@/components/ui/table";
import { formatINR } from "@/lib/gst";
import { exportToCSV } from "@/lib/reports";
import {
    exportTallyXmlBundle,
    getDaybookReport,
    getGstr3bReport,
    getProfitAndLossReport,
    type DaybookRow,
    type Gstr3bSummary,
    type ProfitAndLossStatement,
} from "@/lib/accounting-reports";

export default function AccountingReportsPage() {
    const router = useRouter();
    const [startDate, setStartDate] = useState(() => format(startOfMonth(new Date()), "yyyy-MM-dd"));
    const [endDate, setEndDate] = useState(() => format(endOfMonth(new Date()), "yyyy-MM-dd"));
    const [loading, setLoading] = useState(true);
    const [gstr3b, setGstr3b] = useState<Gstr3bSummary | null>(null);
    const [daybook, setDaybook] = useState<DaybookRow[]>([]);
    const [pnl, setPnl] = useState<ProfitAndLossStatement | null>(null);
    const [exportingXml, setExportingXml] = useState(false);

    const loadAll = useCallback(async () => {
        setLoading(true);
        try {
            const [g3b, db, pl] = await Promise.all([
                getGstr3bReport(startDate, endDate),
                getDaybookReport(startDate, endDate),
                getProfitAndLossReport(startDate, endDate),
            ]);
            setGstr3b(g3b);
            setDaybook(db);
            setPnl(pl);
        } catch (err) {
            console.error(err);
            toast.error("Failed to load accounting reports");
        } finally {
            setLoading(false);
        }
    }, [startDate, endDate]);

    useEffect(() => {
        loadAll();
    }, [loadAll]);

    const downloadXml = (content: string, filename: string) => {
        const blob = new Blob([content], { type: "application/xml;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = filename;
        a.click();
        URL.revokeObjectURL(url);
    };

    const handleTallyExport = async (kind: "vouchers" | "masters") => {
        setExportingXml(true);
        try {
            const bundle = await exportTallyXmlBundle(startDate, endDate);
            if (kind === "vouchers") {
                downloadXml(bundle.vouchersXml, `Tally_Vouchers_${startDate}_to_${endDate}.xml`);
            } else {
                downloadXml(bundle.stockMastersXml, `Tally_Stock_Masters_${startDate}.xml`);
            }
            toast.success("Tally XML downloaded");
        } catch (err) {
            toast.error(err instanceof Error ? err.message : "Failed to generate Tally XML");
        } finally {
            setExportingXml(false);
        }
    };

    return (
        <div className="flex flex-col h-full overflow-hidden">
            <Header title="Accounting, GSTR-3B & Tally" subtitle="Statutory GST returns, Daybook, P&L & TallyPrime XML" />

            <div className="flex-1 overflow-y-auto p-4 sm:p-8 space-y-6">
                <div className="flex flex-wrap items-center justify-between gap-3">
                    <Button variant="ghost" onClick={() => router.push("/reports")}>
                        <ArrowLeft className="w-4 h-4 mr-2" />
                        Back to Reports
                    </Button>
                    <div className="flex flex-wrap items-center gap-2">
                        <Input type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)} className="w-40 bg-card" />
                        <span className="text-xs text-muted-foreground">to</span>
                        <Input type="date" value={endDate} onChange={(e) => setEndDate(e.target.value)} className="w-40 bg-card" />
                        <Button variant="outline" size="sm" onClick={loadAll} disabled={loading}>
                            <RefreshCw className={`w-4 h-4 mr-1.5 ${loading ? "animate-spin" : ""}`} />
                            Refresh
                        </Button>
                    </div>
                </div>

                <Tabs defaultValue="gstr3b" className="space-y-4">
                    <TabsList>
                        <TabsTrigger value="gstr3b">GSTR-3B &amp; 2B ITC</TabsTrigger>
                        <TabsTrigger value="daybook">Daybook ({daybook.length})</TabsTrigger>
                        <TabsTrigger value="pnl">Profit &amp; Loss</TabsTrigger>
                        <TabsTrigger value="tally">Tally XML Export</TabsTrigger>
                    </TabsList>

                    <TabsContent value="gstr3b" className="space-y-4">
                        {gstr3b && (
                            <>
                                <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                                    <Card className="bg-card">
                                        <CardHeader className="pb-2">
                                            <CardTitle className="text-sm">Table 3.1: Outward Supplies</CardTitle>
                                        </CardHeader>
                                        <CardContent className="text-xs space-y-1">
                                            <div className="flex justify-between"><span>Taxable:</span><span className="font-mono">{formatINR(gstr3b.outwardSupplies.taxable)}</span></div>
                                            <div className="flex justify-between"><span>IGST:</span><span className="font-mono">{formatINR(gstr3b.outwardSupplies.igst)}</span></div>
                                            <div className="flex justify-between"><span>CGST + SGST:</span><span className="font-mono">{formatINR(gstr3b.outwardSupplies.cgst + gstr3b.outwardSupplies.sgst)}</span></div>
                                            <div className="flex justify-between font-bold pt-1 border-t"><span>Total Output Tax:</span><span className="font-mono">{formatINR(gstr3b.outwardSupplies.totalTax)}</span></div>
                                        </CardContent>
                                    </Card>
                                    <Card className="bg-card">
                                        <CardHeader className="pb-2">
                                            <CardTitle className="text-sm">Table 4: Eligible ITC (Purchases)</CardTitle>
                                        </CardHeader>
                                        <CardContent className="text-xs space-y-1">
                                            <div className="flex justify-between"><span>Taxable Purchases:</span><span className="font-mono">{formatINR(gstr3b.eligibleItc.taxable)}</span></div>
                                            <div className="flex justify-between"><span>IGST ITC:</span><span className="font-mono">{formatINR(gstr3b.eligibleItc.igst)}</span></div>
                                            <div className="flex justify-between"><span>CGST + SGST ITC:</span><span className="font-mono">{formatINR(gstr3b.eligibleItc.cgst + gstr3b.eligibleItc.sgst)}</span></div>
                                            <div className="flex justify-between font-bold pt-1 border-t text-emerald-400"><span>Total Eligible ITC:</span><span className="font-mono">{formatINR(gstr3b.eligibleItc.totalTax)}</span></div>
                                        </CardContent>
                                    </Card>
                                    <Card className="bg-primary/10 border-primary/30">
                                        <CardHeader className="pb-2">
                                            <CardTitle className="text-sm text-primary">Net GST Payable</CardTitle>
                                        </CardHeader>
                                        <CardContent className="text-xs space-y-1">
                                            <div className="flex justify-between"><span>Net IGST:</span><span className="font-mono">{formatINR(gstr3b.netTaxPayable.igst)}</span></div>
                                            <div className="flex justify-between"><span>Net CGST:</span><span className="font-mono">{formatINR(gstr3b.netTaxPayable.cgst)}</span></div>
                                            <div className="flex justify-between"><span>Net SGST:</span><span className="font-mono">{formatINR(gstr3b.netTaxPayable.sgst)}</span></div>
                                            <div className="flex justify-between font-bold text-sm pt-1 border-t"><span>Total Payable:</span><span className="font-mono">{formatINR(gstr3b.netTaxPayable.total)}</span></div>
                                        </CardContent>
                                    </Card>
                                </div>

                                <Card className="bg-card">
                                    <CardHeader>
                                        <CardTitle className="text-sm">GSTR-2B Vendor-Wise ITC Summary</CardTitle>
                                    </CardHeader>
                                    <CardContent>
                                        {gstr3b.gstr2bVendors.length === 0 ? (
                                            <div className="py-6 text-center text-xs text-muted-foreground">No ITC-eligible purchase bills in this period</div>
                                        ) : (
                                            <Table>
                                                <TableHeader>
                                                    <TableRow>
                                                        <TableHead>Vendor</TableHead>
                                                        <TableHead>GSTIN</TableHead>
                                                        <TableHead className="text-right">Bills</TableHead>
                                                        <TableHead className="text-right">Taxable</TableHead>
                                                        <TableHead className="text-right">Total ITC</TableHead>
                                                    </TableRow>
                                                </TableHeader>
                                                <TableBody>
                                                    {gstr3b.gstr2bVendors.map((v) => (
                                                        <TableRow key={`${v.vendorName}-${v.vendorGstin}`}>
                                                            <TableCell>{v.vendorName}</TableCell>
                                                            <TableCell className="font-mono text-xs">{v.vendorGstin}</TableCell>
                                                            <TableCell className="text-right font-mono">{v.billCount}</TableCell>
                                                            <TableCell className="text-right font-mono">{formatINR(v.taxable)}</TableCell>
                                                            <TableCell className="text-right font-mono text-emerald-400">{formatINR(v.totalItc)}</TableCell>
                                                        </TableRow>
                                                    ))}
                                                </TableBody>
                                            </Table>
                                        )}
                                    </CardContent>
                                </Card>
                            </>
                        )}
                    </TabsContent>

                    <TabsContent value="daybook">
                        <Card className="bg-card">
                            <CardHeader className="flex flex-row items-center justify-between">
                                <CardTitle className="text-sm">Chronological Daybook</CardTitle>
                                <Button size="sm" variant="outline" onClick={() => exportToCSV(daybook, `daybook_${startDate}_${endDate}`)}>
                                    <Download className="w-3.5 h-3.5 mr-1.5" /> Export CSV
                                </Button>
                            </CardHeader>
                            <CardContent>
                                <Table>
                                    <TableHeader>
                                        <TableRow>
                                            <TableHead>Date</TableHead>
                                            <TableHead>Type</TableHead>
                                            <TableHead>Voucher #</TableHead>
                                            <TableHead>Party / Particulars</TableHead>
                                            <TableHead className="text-right">Debit</TableHead>
                                            <TableHead className="text-right">Credit</TableHead>
                                        </TableRow>
                                    </TableHeader>
                                    <TableBody>
                                        {daybook.map((r) => (
                                            <TableRow key={`${r.voucherType}-${r.id}`}>
                                                <TableCell className="text-xs font-mono">{r.date}</TableCell>
                                                <TableCell><Badge variant="outline">{r.voucherType}</Badge></TableCell>
                                                <TableCell className="text-xs font-mono">{r.voucherNumber}</TableCell>
                                                <TableCell className="text-xs">{r.partyName}</TableCell>
                                                <TableCell className="text-right font-mono text-xs">{r.debit > 0 ? formatINR(r.debit) : "-"}</TableCell>
                                                <TableCell className="text-right font-mono text-xs">{r.credit > 0 ? formatINR(r.credit) : "-"}</TableCell>
                                            </TableRow>
                                        ))}
                                    </TableBody>
                                </Table>
                            </CardContent>
                        </Card>
                    </TabsContent>

                    <TabsContent value="pnl">
                        {pnl && (
                            <Card className="bg-card max-w-2xl">
                                <CardHeader>
                                    <CardTitle className="text-base">Profit &amp; Loss Statement</CardTitle>
                                    <CardDescription>{startDate} to {endDate}</CardDescription>
                                </CardHeader>
                                <CardContent className="space-y-3 text-sm">
                                    <div className="flex justify-between"><span>Net Sales (excl. tax &amp; returns)</span><span className="font-mono font-semibold">{formatINR(pnl.netSales)}</span></div>
                                    <div className="flex justify-between text-muted-foreground"><span>Less: Cost of Goods Sold (COGS)</span><span className="font-mono">({formatINR(pnl.cogs)})</span></div>
                                    <div className="flex justify-between font-bold border-t pt-2">
                                        <span>Gross Profit ({pnl.grossMarginPct}%)</span>
                                        <span className="font-mono text-emerald-400">{formatINR(pnl.grossProfit)}</span>
                                    </div>
                                    <div className="pt-2 space-y-1">
                                        <div className="text-xs font-semibold uppercase text-muted-foreground">Operating Expenses</div>
                                        {pnl.expensesByCategory.map((e) => (
                                            <div key={e.category} className="flex justify-between text-xs pl-2">
                                                <span>{e.category}</span>
                                                <span className="font-mono">{formatINR(e.amount)}</span>
                                            </div>
                                        ))}
                                        <div className="flex justify-between text-xs font-medium pt-1">
                                            <span>Total Operating Expenses</span>
                                            <span className="font-mono">({formatINR(pnl.totalOperatingExpenses)})</span>
                                        </div>
                                    </div>
                                    <div className="flex justify-between text-base font-bold border-t pt-3">
                                        <span>Net Profit ({pnl.netMarginPct}%)</span>
                                        <span className={`font-mono ${pnl.netProfit >= 0 ? "text-emerald-400" : "text-red-400"}`}>
                                            {formatINR(pnl.netProfit)}
                                        </span>
                                    </div>
                                </CardContent>
                            </Card>
                        )}
                    </TabsContent>

                    <TabsContent value="tally">
                        <Card className="bg-card max-w-xl">
                            <CardHeader>
                                <CardTitle className="flex items-center gap-2 text-base">
                                    <FileCode2 className="w-5 h-5 text-primary" />
                                    TallyPrime XML Import Export
                                </CardTitle>
                                <CardDescription>
                                    Download Tally-compatible XML envelopes for your CA or TallyPrime Gateway import.
                                </CardDescription>
                            </CardHeader>
                            <CardContent className="flex flex-wrap gap-3">
                                <Button onClick={() => handleTallyExport("vouchers")} disabled={exportingXml}>
                                    <Download className="w-4 h-4 mr-2" />
                                    Export Vouchers XML
                                </Button>
                                <Button variant="outline" onClick={() => handleTallyExport("masters")} disabled={exportingXml}>
                                    <Download className="w-4 h-4 mr-2" />
                                    Export Stock Masters XML
                                </Button>
                            </CardContent>
                        </Card>
                    </TabsContent>
                </Tabs>
            </div>
        </div>
    );
}
