"use client";

import { useCallback, useEffect, useState } from "react";
import { FileText, Plus, IndianRupee, Receipt, CheckCircle2, Loader2 } from "lucide-react";
import { toast } from "sonner";

import { Header } from "@/components/layout/Header";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
    Dialog,
    DialogContent,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from "@/components/ui/dialog";
import {
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
} from "@/components/ui/select";
import {
    Table,
    TableBody,
    TableCell,
    TableHead,
    TableHeader,
    TableRow,
} from "@/components/ui/table";
import { formatINR } from "@/lib/gst";
import { getVendors, type Vendor } from "@/lib/vendors";
import {
    createPurchaseBill,
    createPurchaseBillFromGRN,
    getPurchaseBills,
    getUnbilledGRNs,
    recordVendorPayment,
    type PurchaseBill,
    type UnbilledGRNSummary,
} from "@/lib/purchase-bills";

export default function PurchaseBillsPage() {
    const [loading, setLoading] = useState(true);
    const [bills, setBills] = useState<PurchaseBill[]>([]);
    const [unbilledGrns, setUnbilledGrns] = useState<UnbilledGRNSummary[]>([]);
    const [vendors, setVendors] = useState<Vendor[]>([]);
    const [statusFilter, setStatusFilter] = useState<string>("all");

    // Payment modal
    const [payBill, setPayBill] = useState<PurchaseBill | null>(null);
    const [payAmount, setPayAmount] = useState("");
    const [payMethod, setPayMethod] = useState("bank_transfer");
    const [payRef, setPayRef] = useState("");
    const [payDate, setPayDate] = useState(() => new Date().toISOString().split("T")[0]);
    const [paying, setPaying] = useState(false);

    // Create standalone bill modal
    const [showCreate, setShowCreate] = useState(false);
    const [vendorId, setVendorId] = useState("");
    const [supplierInvNo, setSupplierInvNo] = useState("");
    const [billDate, setBillDate] = useState(() => new Date().toISOString().split("T")[0]);
    const [dueDate, setDueDate] = useState("");
    const [lineDesc, setLineDesc] = useState("");
    const [lineHsn, setLineHsn] = useState("7113");
    const [lineQty, setLineQty] = useState("1");
    const [lineRate, setLineRate] = useState("");
    const [lineGst, setLineGst] = useState("3");
    const [creating, setCreating] = useState(false);

    const loadAll = useCallback(async () => {
        setLoading(true);
        try {
            const [b, u, v] = await Promise.all([
                getPurchaseBills(),
                getUnbilledGRNs(),
                getVendors(),
            ]);
            setBills(b);
            setUnbilledGrns(u);
            setVendors(v);
        } catch (err) {
            console.error(err);
            toast.error("Failed to load purchase bills");
        } finally {
            setLoading(false);
        }
    }, []);

    useEffect(() => {
        loadAll();
    }, [loadAll]);

    const filteredBills = bills.filter((b) => statusFilter === "all" || b.status === statusFilter);

    const handleConvertGRN = async (grn: UnbilledGRNSummary) => {
        try {
            const bill = await createPurchaseBillFromGRN(grn.id);
            toast.success(`Created Purchase Bill ${bill.bill_number}`);
            loadAll();
        } catch (err) {
            toast.error(err instanceof Error ? err.message : "Could not create bill from GRN");
        }
    };

    const handleRecordPayment = async () => {
        if (!payBill?.id) return;
        setPaying(true);
        try {
            await recordVendorPayment(payBill.id, {
                amount: Number(payAmount) || 0,
                paymentDate: payDate,
                paymentMethod: payMethod,
                reference: payRef,
            });
            toast.success("Vendor payment recorded");
            setPayBill(null);
            loadAll();
        } catch (err) {
            toast.error(err instanceof Error ? err.message : "Failed to record payment");
        } finally {
            setPaying(false);
        }
    };

    const handleCreateStandalone = async () => {
        const vendor = vendors.find((v) => v.id === vendorId);
        if (!vendor) {
            toast.error("Select a vendor");
            return;
        }
        if (!lineDesc.trim() || !(Number(lineQty) > 0) || !(Number(lineRate) > 0)) {
            toast.error("Enter valid item description, quantity, and rate");
            return;
        }
        setCreating(true);
        try {
            await createPurchaseBill({
                vendor: vendor.id,
                vendor_name: vendor.name,
                vendor_gstin: vendor.gstin || "",
                vendor_state_code: vendor.state_code || "",
                supplier_invoice_no: supplierInvNo,
                bill_date: billDate,
                due_date: dueDate,
                itc_eligible: true,
                items: [
                    {
                        description: lineDesc.trim(),
                        hsn_code: lineHsn.trim() || "7113",
                        billed_quantity: Number(lineQty),
                        unit: "pcs",
                        unit_price: Number(lineRate),
                        gst_rate: Number(lineGst) || 0,
                    },
                ],
            });
            toast.success("Purchase bill created");
            setShowCreate(false);
            setLineDesc("");
            setLineRate("");
            setSupplierInvNo("");
            loadAll();
        } catch (err) {
            toast.error(err instanceof Error ? err.message : "Failed to create purchase bill");
        } finally {
            setCreating(false);
        }
    };

    const totalPayable = bills
        .filter((b) => b.status !== "cancelled")
        .reduce((sum, b) => sum + Math.max(0, (b.grand_total || 0) - (b.paid_amount || 0)), 0);

    return (
        <div className="flex flex-col h-full overflow-hidden">
            <Header title="Purchase Bills" subtitle="Supplier invoices, ITC tracking & GRNs pending bill" />

            <div className="flex-1 overflow-y-auto p-4 sm:p-8 space-y-6">
                <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex items-center gap-3">
                        <Badge variant="outline" className="px-3 py-1 text-xs">
                            Total Payables Due: <strong className="ml-1 text-amber-400">{formatINR(totalPayable)}</strong>
                        </Badge>
                        <Badge variant="outline" className="px-3 py-1 text-xs">
                            Unbilled GRNs: <strong className="ml-1 text-primary">{unbilledGrns.length}</strong>
                        </Badge>
                    </div>
                    <Button onClick={() => setShowCreate(true)} className="gap-2">
                        <Plus className="w-4 h-4" />
                        New Purchase Bill
                    </Button>
                </div>

                <Tabs defaultValue="bills" className="space-y-4">
                    <TabsList>
                        <TabsTrigger value="bills">Purchase Bills ({bills.length})</TabsTrigger>
                        <TabsTrigger value="unbilled">GRNs Pending Bill ({unbilledGrns.length})</TabsTrigger>
                    </TabsList>

                    <TabsContent value="bills" className="space-y-4">
                        <div className="flex items-center gap-2">
                            <Select value={statusFilter} onValueChange={(v) => v && setStatusFilter(v)}>
                                <SelectTrigger className="w-44 bg-card">
                                    <SelectValue placeholder="Filter status" />
                                </SelectTrigger>
                                <SelectContent>
                                    <SelectItem value="all">All Statuses</SelectItem>
                                    <SelectItem value="unpaid">Unpaid</SelectItem>
                                    <SelectItem value="partially_paid">Partially Paid</SelectItem>
                                    <SelectItem value="paid">Paid</SelectItem>
                                </SelectContent>
                            </Select>
                        </div>

                        <Card className="bg-card border-border">
                            <CardContent className="pt-6">
                                {loading ? (
                                    <div className="text-center py-10 text-muted-foreground">Loading...</div>
                                ) : filteredBills.length === 0 ? (
                                    <div className="text-center py-10 text-muted-foreground">No purchase bills recorded</div>
                                ) : (
                                    <Table>
                                        <TableHeader>
                                            <TableRow>
                                                <TableHead>Bill #</TableHead>
                                                <TableHead>Vendor</TableHead>
                                                <TableHead>Supplier Inv</TableHead>
                                                <TableHead>Date</TableHead>
                                                <TableHead className="text-right">Total</TableHead>
                                                <TableHead className="text-right">Balance Due</TableHead>
                                                <TableHead>Status</TableHead>
                                                <TableHead className="text-right">Action</TableHead>
                                            </TableRow>
                                        </TableHeader>
                                        <TableBody>
                                            {filteredBills.map((bill) => {
                                                const due = Math.max(0, (bill.grand_total || 0) - (bill.paid_amount || 0));
                                                return (
                                                    <TableRow key={bill.id}>
                                                        <TableCell className="font-mono font-semibold">{bill.bill_number}</TableCell>
                                                        <TableCell>{bill.vendor_name || bill.vendor}</TableCell>
                                                        <TableCell className="font-mono text-xs text-muted-foreground">
                                                            {bill.supplier_invoice_no || "-"}
                                                        </TableCell>
                                                        <TableCell className="text-xs">{bill.bill_date?.slice(0, 10)}</TableCell>
                                                        <TableCell className="text-right font-mono">{formatINR(bill.grand_total)}</TableCell>
                                                        <TableCell className="text-right font-mono text-amber-400">
                                                            {formatINR(due)}
                                                        </TableCell>
                                                        <TableCell>
                                                            <Badge variant="outline" className="capitalize">
                                                                {bill.status.replace("_", " ")}
                                                            </Badge>
                                                        </TableCell>
                                                        <TableCell className="text-right">
                                                            {due > 0 && bill.status !== "cancelled" ? (
                                                                <Button
                                                                    size="sm"
                                                                    variant="outline"
                                                                    onClick={() => {
                                                                        setPayBill(bill);
                                                                        setPayAmount(due.toFixed(2));
                                                                    }}
                                                                >
                                                                    <IndianRupee className="w-3.5 h-3.5 mr-1" />
                                                                    Pay
                                                                </Button>
                                                            ) : (
                                                                <span className="inline-flex items-center text-xs text-emerald-400">
                                                                    <CheckCircle2 className="w-3.5 h-3.5 mr-1" /> Settled
                                                                </span>
                                                            )}
                                                        </TableCell>
                                                    </TableRow>
                                                );
                                            })}
                                        </TableBody>
                                    </Table>
                                )}
                            </CardContent>
                        </Card>
                    </TabsContent>

                    <TabsContent value="unbilled">
                        <Card className="bg-card border-border">
                            <CardContent className="pt-6">
                                {unbilledGrns.length === 0 ? (
                                    <div className="text-center py-10 text-muted-foreground">
                                        All received GRNs have been billed.
                                    </div>
                                ) : (
                                    <Table>
                                        <TableHeader>
                                            <TableRow>
                                                <TableHead>GRN #</TableHead>
                                                <TableHead>Vendor</TableHead>
                                                <TableHead>Received Date</TableHead>
                                                <TableHead className="text-right">Items</TableHead>
                                                <TableHead className="text-right">Est. Value</TableHead>
                                                <TableHead className="text-right">Action</TableHead>
                                            </TableRow>
                                        </TableHeader>
                                        <TableBody>
                                            {unbilledGrns.map((g) => (
                                                <TableRow key={g.id}>
                                                    <TableCell className="font-mono font-semibold">{g.grn_number}</TableCell>
                                                    <TableCell>{g.vendor_name}</TableCell>
                                                    <TableCell className="text-xs">{g.received_date?.slice(0, 10)}</TableCell>
                                                    <TableCell className="text-right font-mono">{g.item_count}</TableCell>
                                                    <TableCell className="text-right font-mono">{formatINR(g.estimated_total)}</TableCell>
                                                    <TableCell className="text-right">
                                                        <Button size="sm" onClick={() => handleConvertGRN(g)}>
                                                            <Receipt className="w-3.5 h-3.5 mr-1" />
                                                            Create Bill
                                                        </Button>
                                                    </TableCell>
                                                </TableRow>
                                            ))}
                                        </TableBody>
                                    </Table>
                                )}
                            </CardContent>
                        </Card>
                    </TabsContent>
                </Tabs>
            </div>

            {/* Record Vendor Payment Dialog */}
            <Dialog open={Boolean(payBill)} onOpenChange={(o) => !o && setPayBill(null)}>
                <DialogContent>
                    <DialogHeader>
                        <DialogTitle>Record Vendor Payment — {payBill?.bill_number}</DialogTitle>
                    </DialogHeader>
                    <div className="space-y-3">
                        <div className="space-y-1">
                            <Label>Amount (₹)</Label>
                            <Input type="number" value={payAmount} onChange={(e) => setPayAmount(e.target.value)} />
                        </div>
                        <div className="grid grid-cols-2 gap-3">
                            <div className="space-y-1">
                                <Label>Payment Date</Label>
                                <Input type="date" value={payDate} onChange={(e) => setPayDate(e.target.value)} />
                            </div>
                            <div className="space-y-1">
                                <Label>Method</Label>
                                <Select value={payMethod} onValueChange={(v) => v && setPayMethod(v)}>
                                    <SelectTrigger><SelectValue /></SelectTrigger>
                                    <SelectContent>
                                        <SelectItem value="bank_transfer">Bank Transfer / NEFT</SelectItem>
                                        <SelectItem value="upi">UPI</SelectItem>
                                        <SelectItem value="cash">Cash</SelectItem>
                                        <SelectItem value="cheque">Cheque</SelectItem>
                                    </SelectContent>
                                </Select>
                            </div>
                        </div>
                        <div className="space-y-1">
                            <Label>Reference / UTR</Label>
                            <Input value={payRef} onChange={(e) => setPayRef(e.target.value)} placeholder="UTR / Cheque #" />
                        </div>
                    </div>
                    <DialogFooter>
                        <Button variant="outline" onClick={() => setPayBill(null)}>Cancel</Button>
                        <Button onClick={handleRecordPayment} disabled={paying}>
                            {paying ? <Loader2 className="w-4 h-4 animate-spin mr-1" /> : null}
                            Save Payment
                        </Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>

            {/* Create Standalone Purchase Bill Dialog */}
            <Dialog open={showCreate} onOpenChange={setShowCreate}>
                <DialogContent className="max-w-lg">
                    <DialogHeader>
                        <DialogTitle className="flex items-center gap-2">
                            <FileText className="w-4 h-4" />
                            New Purchase Bill
                        </DialogTitle>
                    </DialogHeader>
                    <div className="space-y-3">
                        <div className="space-y-1">
                            <Label>Vendor</Label>
                            <Select value={vendorId} onValueChange={(v) => v && setVendorId(v)}>
                                <SelectTrigger><SelectValue placeholder="Select vendor" /></SelectTrigger>
                                <SelectContent>
                                    {vendors.map((v) => (
                                        <SelectItem key={v.id} value={v.id}>{v.name}</SelectItem>
                                    ))}
                                </SelectContent>
                            </Select>
                        </div>
                        <div className="grid grid-cols-3 gap-2">
                            <div className="space-y-1">
                                <Label>Supplier Inv #</Label>
                                <Input value={supplierInvNo} onChange={(e) => setSupplierInvNo(e.target.value)} />
                            </div>
                            <div className="space-y-1">
                                <Label>Bill Date</Label>
                                <Input type="date" value={billDate} onChange={(e) => setBillDate(e.target.value)} />
                            </div>
                            <div className="space-y-1">
                                <Label>Due Date</Label>
                                <Input type="date" value={dueDate} onChange={(e) => setDueDate(e.target.value)} />
                            </div>
                        </div>
                        <div className="space-y-1">
                            <Label>Item Description</Label>
                            <Input value={lineDesc} onChange={(e) => setLineDesc(e.target.value)} placeholder="e.g. Kundan Necklace Lot" />
                        </div>
                        <div className="grid grid-cols-4 gap-2">
                            <div className="space-y-1">
                                <Label>HSN</Label>
                                <Input value={lineHsn} onChange={(e) => setLineHsn(e.target.value)} />
                            </div>
                            <div className="space-y-1">
                                <Label>Qty</Label>
                                <Input type="number" min="1" value={lineQty} onChange={(e) => setLineQty(e.target.value)} />
                            </div>
                            <div className="space-y-1">
                                <Label>Rate (₹)</Label>
                                <Input type="number" min="0" value={lineRate} onChange={(e) => setLineRate(e.target.value)} />
                            </div>
                            <div className="space-y-1">
                                <Label>GST %</Label>
                                <Input type="number" min="0" value={lineGst} onChange={(e) => setLineGst(e.target.value)} />
                            </div>
                        </div>
                    </div>
                    <DialogFooter>
                        <Button variant="outline" onClick={() => setShowCreate(false)}>Cancel</Button>
                        <Button onClick={handleCreateStandalone} disabled={creating}>
                            {creating ? <Loader2 className="w-4 h-4 animate-spin mr-1" /> : null}
                            Create Bill
                        </Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>
        </div>
    );
}
