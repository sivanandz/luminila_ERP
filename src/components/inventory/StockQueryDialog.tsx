"use client";

import { useEffect, useState } from "react";
import { Search, Building2, Layers, Barcode, Loader2 } from "lucide-react";

import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import {
    Dialog,
    DialogContent,
    DialogHeader,
    DialogTitle,
} from "@/components/ui/dialog";
import { formatINR } from "@/lib/gst";
import { accountScopeEmail, pb, sanitizeFilter } from "@/lib/pocketbase";
import { listVariantsWithProduct } from "@/lib/products";
import { getProductLocationStockBreakdown, type LocationStock } from "@/lib/multi-location";
import { getBatchesForVariant, getSerialsForVariant, type StockBatch, type StockSerial } from "@/lib/batch-serial";

interface StockQueryDialogProps {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    initialVariantId?: string;
}

interface QueryVariant {
    id: string;
    productId: string;
    sku: string;
    name: string;
    category?: string;
    stock: number;
    basePrice: number;
    costPrice: number;
}

export function StockQueryDialog({ open, onOpenChange, initialVariantId }: StockQueryDialogProps) {
    const [variants, setVariants] = useState<QueryVariant[]>([]);
    const [search, setSearch] = useState("");
    const [selected, setSelected] = useState<QueryVariant | null>(null);
    const [loadingDetail, setLoadingDetail] = useState(false);

    const [godowns, setGodowns] = useState<LocationStock[]>([]);
    const [batches, setBatches] = useState<StockBatch[]>([]);
    const [serials, setSerials] = useState<StockSerial[]>([]);
    const [lastPurchase, setLastPurchase] = useState<{ vendor?: string; rate?: number } | null>(null);

    useEffect(() => {
        if (!open) return;
        listVariantsWithProduct({ sort: "product.name" })
            .then((rows) => {
                const mapped: QueryVariant[] = rows.map((v) => ({
                    id: v.id,
                    productId: v.product,
                    sku: v.expand?.product?.sku
                        ? v.sku_suffix ? `${v.expand.product.sku}-${v.sku_suffix}` : v.expand.product.sku
                        : v.id,
                    name: v.expand?.product?.name ? `${v.expand.product.name} (${v.variant_name})` : v.variant_name,
                    category: v.expand?.product?.category,
                    stock: Number(v.stock_level || 0),
                    basePrice: Number(v.expand?.product?.base_price || 0) + Number(v.price_adjustment || 0),
                    costPrice: Number(v.expand?.product?.cost_price || 0),
                }));
                setVariants(mapped);
                if (initialVariantId) {
                    const hit = mapped.find((m) => m.id === initialVariantId);
                    if (hit) setSelected(hit);
                } else if (mapped.length > 0 && !selected) {
                    setSelected(mapped[0]);
                }
            })
            .catch(() => {});
    }, [open, initialVariantId, selected]);

    useEffect(() => {
        if (!selected) return;
        let cancelled = false;
        setLoadingDetail(true);
        const email = String(accountScopeEmail() || "").trim().toLowerCase();

        Promise.all([
            getProductLocationStockBreakdown(selected.id, selected.stock).catch(() => []),
            getBatchesForVariant(selected.id).catch(() => []),
            getSerialsForVariant(selected.id, "in_stock").catch(() => []),
            email
                ? pb
                    .collection("vendor_products")
                    .getFirstListItem<{ vendor_price?: number; expand?: { vendor?: { name?: string } } }>(
                        `variant = "${sanitizeFilter(selected.id)}" && account_email = "${sanitizeFilter(email)}"`,
                        { expand: "vendor" }
                    )
                    .catch(() => null)
                : Promise.resolve(null),
        ])
            .then(([g, b, s, vp]) => {
                if (cancelled) return;
                setGodowns(g);
                setBatches(b);
                setSerials(s);
                setLastPurchase(vp ? { vendor: vp.expand?.vendor?.name, rate: vp.vendor_price } : null);
            })
            .finally(() => {
                if (!cancelled) setLoadingDetail(false);
            });

        return () => {
            cancelled = true;
        };
    }, [selected]);

    const filtered = variants
        .filter((v) => {
            const q = search.trim().toLowerCase();
            if (!q) return true;
            return v.name.toLowerCase().includes(q) || v.sku.toLowerCase().includes(q);
        })
        .slice(0, 20);

    const substitutes = selected?.category
        ? variants.filter((v) => v.category === selected.category && v.id !== selected.id && v.stock > 0).slice(0, 4)
        : [];

    return (
        <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent className="max-w-4xl max-h-[88vh] overflow-y-auto">
                <DialogHeader>
                    <DialogTitle className="flex items-center gap-2">
                        <Search className="w-4 h-4 text-primary" />
                        360° Stock Query (Alt+Q)
                    </DialogTitle>
                </DialogHeader>

                <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                    {/* Left: SKU Picker */}
                    <div className="space-y-2 border-r border-border pr-3">
                        <Input
                            placeholder="Search SKU or name..."
                            value={search}
                            onChange={(e) => setSearch(e.target.value)}
                            className="h-8 text-xs"
                        />
                        <div className="max-h-96 overflow-y-auto space-y-1">
                            {filtered.map((v) => (
                                <button
                                    key={v.id}
                                    type="button"
                                    onClick={() => setSelected(v)}
                                    className={`w-full text-left p-2 rounded text-xs transition-colors ${
                                        selected?.id === v.id ? "bg-primary/20 border border-primary/40" : "hover:bg-muted/40"
                                    }`}
                                >
                                    <div className="font-mono font-semibold truncate">{v.sku}</div>
                                    <div className="truncate text-muted-foreground">{v.name}</div>
                                    <div className="flex justify-between mt-0.5 text-[10px]">
                                        <span>Stock: {v.stock}</span>
                                        <span>{formatINR(v.basePrice)}</span>
                                    </div>
                                </button>
                            ))}
                        </div>
                    </div>

                    {/* Right: 360° Details */}
                    <div className="md:col-span-2 space-y-4">
                        {!selected ? (
                            <div className="py-12 text-center text-sm text-muted-foreground">Select a SKU to inspect</div>
                        ) : loadingDetail ? (
                            <div className="py-12 flex items-center justify-center gap-2 text-sm text-muted-foreground">
                                <Loader2 className="w-4 h-4 animate-spin" /> Loading stock details...
                            </div>
                        ) : (
                            <>
                                <div className="p-3 rounded-lg border border-border bg-muted/20 flex flex-wrap justify-between gap-3">
                                    <div>
                                        <div className="font-mono text-xs text-primary">{selected.sku}</div>
                                        <div className="font-semibold text-base">{selected.name}</div>
                                    </div>
                                    <div className="flex gap-4 text-xs">
                                        <div>
                                            <span className="text-muted-foreground block">Sell Rate</span>
                                            <strong className="font-mono">{formatINR(selected.basePrice)}</strong>
                                        </div>
                                        <div>
                                            <span className="text-muted-foreground block">Cost / Last Pur</span>
                                            <strong className="font-mono">
                                                {formatINR(lastPurchase?.rate || selected.costPrice)}
                                            </strong>
                                        </div>
                                        <div>
                                            <span className="text-muted-foreground block">Supplier</span>
                                            <strong>{lastPurchase?.vendor || "-"}</strong>
                                        </div>
                                    </div>
                                </div>

                                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                                    <div className="p-3 rounded-lg border border-border space-y-2">
                                        <div className="flex items-center gap-1.5 text-xs font-semibold">
                                            <Building2 className="w-3.5 h-3.5 text-primary" /> Godown Breakdown
                                        </div>
                                        {godowns.map((g) => (
                                            <div key={g.location_id} className="flex justify-between text-xs">
                                                <span>{g.location_name || g.location_code}</span>
                                                <Badge variant="outline" className="font-mono">{g.quantity}</Badge>
                                            </div>
                                        ))}
                                    </div>

                                    <div className="p-3 rounded-lg border border-border space-y-2">
                                        <div className="flex items-center gap-1.5 text-xs font-semibold">
                                            <Layers className="w-3.5 h-3.5 text-amber-400" /> Active Batches ({batches.length})
                                        </div>
                                        {batches.length === 0 ? (
                                            <div className="text-xs text-muted-foreground">No batch lots</div>
                                        ) : (
                                            batches.slice(0, 4).map((b) => (
                                                <div key={b.id} className="flex justify-between text-xs">
                                                    <span className="font-mono">{b.batch_number}</span>
                                                    <span>{b.quantity_remaining} {b.expiry_date ? `(Exp: ${b.expiry_date})` : ""}</span>
                                                </div>
                                            ))
                                        )}
                                    </div>
                                </div>

                                {serials.length > 0 && (
                                    <div className="p-3 rounded-lg border border-border space-y-1.5">
                                        <div className="flex items-center gap-1.5 text-xs font-semibold">
                                            <Barcode className="w-3.5 h-3.5 text-emerald-400" /> In-Stock Serials / HUID ({serials.length})
                                        </div>
                                        <div className="flex flex-wrap gap-1.5">
                                            {serials.slice(0, 12).map((s) => (
                                                <Badge key={s.id} variant="outline" className="font-mono text-[10px]">
                                                    {s.serial_number}{s.huid_code ? ` · ${s.huid_code}` : ""}
                                                </Badge>
                                            ))}
                                        </div>
                                    </div>
                                )}

                                {substitutes.length > 0 && (
                                    <div className="p-3 rounded-lg border border-border space-y-1.5">
                                        <div className="text-xs font-semibold">Same-Category Alternatives</div>
                                        <div className="grid grid-cols-2 gap-2">
                                            {substitutes.map((sub) => (
                                                <button
                                                    key={sub.id}
                                                    type="button"
                                                    onClick={() => setSelected(sub)}
                                                    className="text-left p-2 rounded border border-border/60 hover:bg-muted/30 text-xs"
                                                >
                                                    <div className="font-medium truncate">{sub.name}</div>
                                                    <div className="text-[10px] text-muted-foreground">
                                                        Stk: {sub.stock} · {formatINR(sub.basePrice)}
                                                    </div>
                                                </button>
                                            ))}
                                        </div>
                                    </div>
                                )}
                            </>
                        )}
                    </div>
                </div>
            </DialogContent>
        </Dialog>
    );
}
