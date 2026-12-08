"use client";

import { useEffect, useState } from "react";
import { ClipboardCheck, Loader2 } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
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
import { formatINR } from "@/lib/gst";
import { listVariantsWithProduct } from "@/lib/products";
import { getInventoryLocations, type InventoryLocation } from "@/lib/multi-location";
import {
    computePhysicalStockVariance,
    createAndPostPhysicalStockVoucher,
    type PhysicalStockLineInput,
} from "@/lib/physical-stock";

interface PhysicalStockVoucherModalProps {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    onPosted?: () => void;
}

export function PhysicalStockVoucherModal({ open, onOpenChange, onPosted }: PhysicalStockVoucherModalProps) {
    const [locations, setLocations] = useState<InventoryLocation[]>([]);
    const [locationId, setLocationId] = useState("");
    const [lines, setLines] = useState<PhysicalStockLineInput[]>([]);
    const [csvPaste, setCsvPaste] = useState("");
    const [notes, setNotes] = useState("");
    const [posting, setPosting] = useState(false);

    useEffect(() => {
        if (!open) return;
        Promise.all([
            getInventoryLocations().catch(() => []),
            listVariantsWithProduct({ sort: "product.name" }).catch(() => []),
        ]).then(([locs, vars]) => {
            setLocations(locs);
            const defLoc = locs.find((l) => l.is_default) || locs[0];
            if (defLoc) setLocationId(defLoc.id);
            setLines(
                vars.slice(0, 100).map((v) => {
                    const sku = v.expand?.product?.sku
                        ? v.sku_suffix ? `${v.expand.product.sku}-${v.sku_suffix}` : v.expand.product.sku
                        : v.id;
                    const book = Math.max(0, Number(v.stock_level || 0));
                    return {
                        variantId: v.id,
                        sku,
                        name: v.expand?.product?.name ? `${v.expand.product.name} (${v.variant_name})` : v.variant_name,
                        bookQty: book,
                        countedQty: book,
                        unitCost: Number(v.expand?.product?.cost_price || 0),
                    };
                })
            );
        });
    }, [open]);

    const applyCsvCounts = () => {
        if (!csvPaste.trim()) return;
        const map = new Map<string, number>();
        for (const raw of csvPaste.split(/\r?\n/)) {
            const [sku, cnt] = raw.split(",").map((s) => s.trim());
            if (sku && cnt !== undefined && Number.isFinite(Number(cnt))) {
                map.set(sku.toUpperCase(), Math.max(0, Number(cnt)));
            }
        }
        setLines((prev) =>
            prev.map((l) => {
                const hit = map.get(l.sku.toUpperCase());
                return hit !== undefined ? { ...l, countedQty: hit } : l;
            })
        );
        toast.success(`Applied ${map.size} SKU count(s)`);
    };

    const summary = computePhysicalStockVariance(lines);

    const handlePost = async () => {
        setPosting(true);
        try {
            const voucher = await createAndPostPhysicalStockVoucher({
                voucherDate: new Date().toISOString().split("T")[0],
                locationId: locationId || undefined,
                lines,
                notes,
            });
            toast.success(`Posted Physical Stock Voucher ${voucher.voucher_number}`);
            onOpenChange(false);
            onPosted?.();
        } catch (err) {
            toast.error(err instanceof Error ? err.message : "Failed to post physical stock voucher");
        } finally {
            setPosting(false);
        }
    };

    return (
        <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent className="max-w-3xl max-h-[88vh] overflow-y-auto">
                <DialogHeader>
                    <DialogTitle className="flex items-center gap-2">
                        <ClipboardCheck className="w-4 h-4 text-primary" />
                        Physical Stock Voucher (Bulk Audit)
                    </DialogTitle>
                </DialogHeader>

                <div className="space-y-4">
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <div className="space-y-1">
                            <Label className="text-xs">Godown / Counter</Label>
                            <Select value={locationId} onValueChange={(v) => v && setLocationId(v)}>
                                <SelectTrigger className="h-8 text-xs"><SelectValue placeholder="Select godown" /></SelectTrigger>
                                <SelectContent>
                                    {locations.map((l) => (
                                        <SelectItem key={l.id} value={l.id}>{l.code} — {l.name}</SelectItem>
                                    ))}
                                </SelectContent>
                            </Select>
                        </div>
                        <div className="space-y-1">
                            <Label className="text-xs">Audit Notes</Label>
                            <Input value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Monthly closing count" className="h-8 text-xs" />
                        </div>
                    </div>

                    <div className="space-y-1.5">
                        <Label className="text-xs">Quick CSV Count Paste (optional: `SKU,Count` per line)</Label>
                        <div className="flex gap-2">
                            <Textarea
                                rows={2}
                                value={csvPaste}
                                onChange={(e) => setCsvPaste(e.target.value)}
                                placeholder="LUM-RNG-001,14"
                                className="text-xs font-mono"
                            />
                            <Button type="button" size="sm" variant="outline" onClick={applyCsvCounts}>
                                Apply CSV
                            </Button>
                        </div>
                    </div>

                    <div className="flex flex-wrap gap-2 text-xs">
                        <Badge variant="outline">Shortages: {summary.shortageCount}</Badge>
                        <Badge variant="outline">Surpluses: {summary.surplusCount}</Badge>
                        <Badge variant="outline">Net Units: {summary.totalVarianceUnits}</Badge>
                        <Badge variant="outline" className="text-primary">
                            Financial Variance: {formatINR(summary.totalVarianceValue)}
                        </Badge>
                    </div>

                    <div className="max-h-64 overflow-y-auto border border-border rounded-lg divide-y divide-border">
                        {lines.map((l, idx) => {
                            const diff = l.countedQty - l.bookQty;
                            return (
                                <div key={l.variantId} className="p-2 flex items-center justify-between gap-2 text-xs">
                                    <div className="min-w-0 flex-1">
                                        <span className="font-mono font-semibold mr-2">{l.sku}</span>
                                        <span className="text-muted-foreground truncate">{l.name}</span>
                                    </div>
                                    <div className="flex items-center gap-2 shrink-0">
                                        <span className="text-muted-foreground">Book: {l.bookQty}</span>
                                        <Input
                                            type="number"
                                            min="0"
                                            value={l.countedQty}
                                            onChange={(e) => {
                                                const val = Math.max(0, Number(e.target.value) || 0);
                                                setLines((prev) =>
                                                    prev.map((x, i) => (i === idx ? { ...x, countedQty: val } : x))
                                                );
                                            }}
                                            className="h-7 w-16 text-center font-mono text-xs"
                                        />
                                        <span className={`w-12 text-right font-mono ${diff < 0 ? "text-red-400" : diff > 0 ? "text-emerald-400" : "text-muted-foreground"}`}>
                                            {diff > 0 ? `+${diff}` : diff}
                                        </span>
                                    </div>
                                </div>
                            );
                        })}
                    </div>
                </div>

                <DialogFooter>
                    <Button variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
                    <Button onClick={handlePost} disabled={posting}>
                        {posting ? <Loader2 className="w-4 h-4 animate-spin mr-1" /> : null}
                        Post Stock Voucher
                    </Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
}
