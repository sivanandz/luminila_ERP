"use client";

import { useCallback, useEffect, useState } from "react";
import { Layers, Barcode, Plus, Loader2 } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Textarea } from "@/components/ui/textarea";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
    Dialog,
    DialogContent,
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
import { listVariantsWithProduct } from "@/lib/products";
import {
    createStockBatch,
    getBatchesForVariant,
    getSerialsForVariant,
    registerStockSerials,
    type StockBatch,
    type StockSerial,
} from "@/lib/batch-serial";

interface BatchSerialManagerModalProps {
    open: boolean;
    onOpenChange: (open: boolean) => void;
}

export function BatchSerialManagerModal({ open, onOpenChange }: BatchSerialManagerModalProps) {
    const [variants, setVariants] = useState<Array<{ id: string; label: string; productId: string }>>([]);
    const [variantId, setVariantId] = useState("");
    const [batches, setBatches] = useState<StockBatch[]>([]);
    const [serials, setSerials] = useState<StockSerial[]>([]);
    const [loading, setLoading] = useState(false);

    // New batch
    const [batchNumber, setBatchNumber] = useState("");
    const [platingLot, setPlatingLot] = useState("");
    const [expiryDate, setExpiryDate] = useState("");
    const [batchQty, setBatchQty] = useState("10");

    // Bulk serials
    const [serialLines, setSerialLines] = useState("");

    useEffect(() => {
        if (!open) return;
        listVariantsWithProduct({ sort: "product.name" })
            .then((rows) => {
                const list = rows.map((v) => ({
                    id: v.id,
                    productId: v.product,
                    label: v.expand?.product?.name ? `${v.expand.product.name} (${v.variant_name})` : v.variant_name,
                }));
                setVariants(list);
                if (list.length > 0 && !variantId) setVariantId(list[0].id);
            })
            .catch(() => {});
    }, [open, variantId]);

    const loadVariantData = useCallback(async () => {
        if (!variantId) return;
        setLoading(true);
        const [b, s] = await Promise.all([
            getBatchesForVariant(variantId),
            getSerialsForVariant(variantId),
        ]);
        setBatches(b);
        setSerials(s);
        setLoading(false);
    }, [variantId]);

    useEffect(() => {
        if (open && variantId) loadVariantData();
    }, [open, variantId, loadVariantData]);

    const handleAddBatch = async () => {
        if (!variantId || !batchNumber.trim()) {
            toast.error("Select SKU and enter a batch/lot number");
            return;
        }
        const v = variants.find((x) => x.id === variantId);
        const qty = Math.max(0, Number(batchQty) || 0);
        try {
            await createStockBatch({
                variant: variantId,
                product: v?.productId,
                batch_number: batchNumber.trim(),
                plating_lot: platingLot.trim(),
                expiry_date: expiryDate,
                quantity_initial: qty,
                quantity_remaining: qty,
                is_active: true,
            });
            toast.success("Batch lot added");
            setBatchNumber("");
            setPlatingLot("");
            loadVariantData();
        } catch (err) {
            toast.error(err instanceof Error ? err.message : "Failed to add batch");
        }
    };

    const handleAddSerials = async () => {
        if (!variantId || !serialLines.trim()) {
            toast.error("Enter one serial/HUID per line (e.g. SN001,HUID12)");
            return;
        }
        const v = variants.find((x) => x.id === variantId);
        const parsed = serialLines
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter(Boolean)
            .map((line) => {
                const [sn, huid] = line.split(",").map((x) => x.trim());
                return { serial_number: sn, huid_code: huid };
            });
        try {
            await registerStockSerials({
                variant: variantId,
                product: v?.productId,
                serialNumbers: parsed,
            });
            toast.success(`Registered ${parsed.length} serial(s)`);
            setSerialLines("");
            loadVariantData();
        } catch (err) {
            toast.error(err instanceof Error ? err.message : "Failed to register serials");
        }
    };

    return (
        <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent className="max-w-2xl max-h-[85vh] overflow-y-auto">
                <DialogHeader>
                    <DialogTitle>Lot / Plating-Batch &amp; Serial / HUID Manager</DialogTitle>
                </DialogHeader>

                <div className="space-y-4">
                    <div className="space-y-1">
                        <Label className="text-xs">Select SKU / Variant</Label>
                        <Select value={variantId} onValueChange={(v) => v && setVariantId(v)}>
                            <SelectTrigger><SelectValue placeholder="Choose variant" /></SelectTrigger>
                            <SelectContent>
                                {variants.map((v) => (
                                    <SelectItem key={v.id} value={v.id}>{v.label}</SelectItem>
                                ))}
                            </SelectContent>
                        </Select>
                    </div>

                    {loading ? (
                        <div className="py-6 flex justify-center"><Loader2 className="w-5 h-5 animate-spin" /></div>
                    ) : (
                        <Tabs defaultValue="batches" className="space-y-3">
                            <TabsList>
                                <TabsTrigger value="batches" className="gap-1.5">
                                    <Layers className="w-3.5 h-3.5" /> Batches ({batches.length})
                                </TabsTrigger>
                                <TabsTrigger value="serials" className="gap-1.5">
                                    <Barcode className="w-3.5 h-3.5" /> Serials / HUID ({serials.length})
                                </TabsTrigger>
                            </TabsList>

                            <TabsContent value="batches" className="space-y-3">
                                <div className="grid grid-cols-4 gap-2">
                                    <Input placeholder="Batch #" value={batchNumber} onChange={(e) => setBatchNumber(e.target.value)} className="h-8 text-xs" />
                                    <Input placeholder="Plating Lot" value={platingLot} onChange={(e) => setPlatingLot(e.target.value)} className="h-8 text-xs" />
                                    <Input type="date" value={expiryDate} onChange={(e) => setExpiryDate(e.target.value)} className="h-8 text-xs" />
                                    <div className="flex gap-1">
                                        <Input type="number" min="1" value={batchQty} onChange={(e) => setBatchQty(e.target.value)} className="h-8 text-xs" />
                                        <Button size="sm" className="h-8" onClick={handleAddBatch}><Plus className="w-3.5 h-3.5" /></Button>
                                    </div>
                                </div>
                                <div className="space-y-1.5 max-h-56 overflow-y-auto">
                                    {batches.map((b) => (
                                        <div key={b.id} className="flex items-center justify-between p-2 rounded border border-border text-xs">
                                            <div>
                                                <span className="font-mono font-semibold">{b.batch_number}</span>
                                                {b.plating_lot && <span className="text-muted-foreground ml-2">Lot: {b.plating_lot}</span>}
                                            </div>
                                            <div className="flex items-center gap-2">
                                                {b.expiry_date && <span className="text-muted-foreground">Exp: {b.expiry_date}</span>}
                                                <Badge variant="outline">{b.quantity_remaining} / {b.quantity_initial}</Badge>
                                            </div>
                                        </div>
                                    ))}
                                </div>
                            </TabsContent>

                            <TabsContent value="serials" className="space-y-3">
                                <div className="space-y-2">
                                    <Textarea
                                        rows={3}
                                        value={serialLines}
                                        onChange={(e) => setSerialLines(e.target.value)}
                                        placeholder="One per line: SERIAL001,HUID6X"
                                        className="text-xs font-mono"
                                    />
                                    <Button size="sm" onClick={handleAddSerials}>
                                        <Plus className="w-3.5 h-3.5 mr-1" /> Register Serials
                                    </Button>
                                </div>
                                <div className="flex flex-wrap gap-1.5 max-h-56 overflow-y-auto">
                                    {serials.map((s) => (
                                        <Badge
                                            key={s.id}
                                            variant="outline"
                                            className={`font-mono text-xs ${
                                                s.status === "in_stock" ? "border-emerald-500/40 text-emerald-400" : "text-muted-foreground"
                                            }`}
                                        >
                                            {s.serial_number}{s.huid_code ? ` (${s.huid_code})` : ""} · {s.status}
                                        </Badge>
                                    ))}
                                </div>
                            </TabsContent>
                        </Tabs>
                    )}
                </div>
            </DialogContent>
        </Dialog>
    );
}
