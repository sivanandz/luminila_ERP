"use client";

import { useCallback, useEffect, useState } from "react";
import { Plus, RotateCcw, Loader2 } from "lucide-react";
import { toast } from "sonner";

import { Header } from "@/components/layout/Header";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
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
import { listVariantsWithProduct } from "@/lib/products";
import { createDebitNote, getDebitNotes, type DebitNote } from "@/lib/purchase-bills";

export default function DebitNotesPage() {
    const [loading, setLoading] = useState(true);
    const [notes, setNotes] = useState<DebitNote[]>([]);
    const [vendors, setVendors] = useState<Vendor[]>([]);
    const [variants, setVariants] = useState<Array<{ id: string; label: string; hsn: string; cost: number }>>([]);

    const [showCreate, setShowCreate] = useState(false);
    const [vendorId, setVendorId] = useState("");
    const [variantId, setVariantId] = useState("");
    const [dnDate, setDnDate] = useState(() => new Date().toISOString().split("T")[0]);
    const [reason, setReason] = useState("Defective / Rejected Stock");
    const [qty, setQty] = useState("1");
    const [rate, setRate] = useState("");
    const [gstRate, setGstRate] = useState("3");
    const [deductStock, setDeductStock] = useState(true);
    const [saving, setSaving] = useState(false);

    const loadAll = useCallback(async () => {
        setLoading(true);
        try {
            const [dnList, vList, varList] = await Promise.all([
                getDebitNotes(),
                getVendors(),
                listVariantsWithProduct({ sort: "product.name" }),
            ]);
            setNotes(dnList);
            setVendors(vList);
            setVariants(
                varList.map((v) => ({
                    id: v.id,
                    label: v.expand?.product?.name ? `${v.expand.product.name} (${v.variant_name})` : v.variant_name,
                    hsn: v.expand?.product?.hsn_code || "7113",
                    cost: Number(v.expand?.product?.cost_price ?? 0),
                }))
            );
        } catch (err) {
            console.error(err);
            toast.error("Failed to load debit notes");
        } finally {
            setLoading(false);
        }
    }, []);

    useEffect(() => {
        loadAll();
    }, [loadAll]);

    const handleCreate = async () => {
        const vendor = vendors.find((v) => v.id === vendorId);
        if (!vendor) {
            toast.error("Select a vendor");
            return;
        }
        const selectedVar = variants.find((v) => v.id === variantId);
        if (!(Number(qty) > 0) || !(Number(rate) > 0)) {
            toast.error("Enter valid quantity and unit rate");
            return;
        }
        setSaving(true);
        try {
            await createDebitNote(
                {
                    vendor: vendor.id,
                    vendor_name: vendor.name,
                    vendor_gstin: vendor.gstin || "",
                    vendor_state_code: vendor.state_code || "",
                    debit_note_date: dnDate,
                    reason,
                    items: [
                        {
                            variant_id: selectedVar?.id,
                            description: selectedVar?.label || reason,
                            hsn_code: selectedVar?.hsn || "7113",
                            quantity: Number(qty),
                            unit: "pcs",
                            unit_price: Number(rate),
                            gst_rate: Number(gstRate) || 0,
                        },
                    ],
                },
                { deductStock: deductStock && Boolean(selectedVar?.id) }
            );
            toast.success("Debit note issued");
            setShowCreate(false);
            setRate("");
            loadAll();
        } catch (err) {
            toast.error(err instanceof Error ? err.message : "Failed to create debit note");
        } finally {
            setSaving(false);
        }
    };

    return (
        <div className="flex flex-col h-full overflow-hidden">
            <Header title="Debit Notes" subtitle="Purchase returns (Rejections Out) & vendor credit adjustments" />

            <div className="flex-1 overflow-y-auto p-4 sm:p-8 space-y-6">
                <div className="flex justify-end">
                    <Button onClick={() => setShowCreate(true)} className="gap-2">
                        <Plus className="w-4 h-4" />
                        New Debit Note
                    </Button>
                </div>

                <Card className="bg-card border-border">
                    <CardContent className="pt-6">
                        {loading ? (
                            <div className="text-center py-10 text-muted-foreground">Loading...</div>
                        ) : notes.length === 0 ? (
                            <div className="text-center py-10 text-muted-foreground">No debit notes issued yet</div>
                        ) : (
                            <Table>
                                <TableHeader>
                                    <TableRow>
                                        <TableHead>Debit Note #</TableHead>
                                        <TableHead>Vendor</TableHead>
                                        <TableHead>Date</TableHead>
                                        <TableHead>Reason</TableHead>
                                        <TableHead>Stock Deducted</TableHead>
                                        <TableHead className="text-right">Total</TableHead>
                                        <TableHead>Status</TableHead>
                                    </TableRow>
                                </TableHeader>
                                <TableBody>
                                    {notes.map((n) => (
                                        <TableRow key={n.id}>
                                            <TableCell className="font-mono font-semibold">{n.debit_note_number}</TableCell>
                                            <TableCell>{n.vendor_name || n.vendor}</TableCell>
                                            <TableCell className="text-xs">{n.debit_note_date?.slice(0, 10)}</TableCell>
                                            <TableCell className="text-xs text-muted-foreground">{n.reason}</TableCell>
                                            <TableCell>
                                                <Badge variant="outline">{n.stock_deducted ? "Yes" : "No"}</Badge>
                                            </TableCell>
                                            <TableCell className="text-right font-mono">{formatINR(n.grand_total)}</TableCell>
                                            <TableCell>
                                                <Badge variant="outline" className="capitalize">{n.status}</Badge>
                                            </TableCell>
                                        </TableRow>
                                    ))}
                                </TableBody>
                            </Table>
                        )}
                    </CardContent>
                </Card>
            </div>

            <Dialog open={showCreate} onOpenChange={setShowCreate}>
                <DialogContent className="max-w-lg">
                    <DialogHeader>
                        <DialogTitle className="flex items-center gap-2">
                            <RotateCcw className="w-4 h-4" />
                            Issue Vendor Debit Note
                        </DialogTitle>
                    </DialogHeader>
                    <div className="space-y-3">
                        <div className="grid grid-cols-2 gap-3">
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
                            <div className="space-y-1">
                                <Label>Date</Label>
                                <Input type="date" value={dnDate} onChange={(e) => setDnDate(e.target.value)} />
                            </div>
                        </div>
                        <div className="space-y-1">
                            <Label>SKU / Variant (for stock reversal)</Label>
                            <Select
                                value={variantId}
                                onValueChange={(val) => {
                                    if (!val) return;
                                    setVariantId(val);
                                    const found = variants.find((v) => v.id === val);
                                    if (found && found.cost > 0) setRate(String(found.cost));
                                }}
                            >
                                <SelectTrigger><SelectValue placeholder="Select SKU (optional)" /></SelectTrigger>
                                <SelectContent>
                                    {variants.map((v) => (
                                        <SelectItem key={v.id} value={v.id}>{v.label}</SelectItem>
                                    ))}
                                </SelectContent>
                            </Select>
                        </div>
                        <div className="space-y-1">
                            <Label>Reason</Label>
                            <Input value={reason} onChange={(e) => setReason(e.target.value)} />
                        </div>
                        <div className="grid grid-cols-3 gap-2">
                            <div className="space-y-1">
                                <Label>Qty</Label>
                                <Input type="number" min="1" value={qty} onChange={(e) => setQty(e.target.value)} />
                            </div>
                            <div className="space-y-1">
                                <Label>Rate (₹)</Label>
                                <Input type="number" min="0" value={rate} onChange={(e) => setRate(e.target.value)} />
                            </div>
                            <div className="space-y-1">
                                <Label>GST %</Label>
                                <Input type="number" min="0" value={gstRate} onChange={(e) => setGstRate(e.target.value)} />
                            </div>
                        </div>
                        <div className="flex items-center gap-2 pt-1">
                            <Checkbox
                                id="deduct-stock"
                                checked={deductStock}
                                onCheckedChange={(c) => setDeductStock(Boolean(c))}
                            />
                            <Label htmlFor="deduct-stock" className="text-xs cursor-pointer">
                                Deduct returned quantity from inventory &amp; default godown
                            </Label>
                        </div>
                    </div>
                    <DialogFooter>
                        <Button variant="outline" onClick={() => setShowCreate(false)}>Cancel</Button>
                        <Button onClick={handleCreate} disabled={saving}>
                            {saving ? <Loader2 className="w-4 h-4 animate-spin mr-1" /> : null}
                            Issue Debit Note
                        </Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>
        </div>
    );
}
