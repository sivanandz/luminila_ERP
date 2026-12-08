"use client";

import { useCallback, useEffect, useState } from "react";
import { Plus, Trash2, Tags, Loader2 } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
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
    deletePriceList,
    getPriceLists,
    savePriceList,
    type PriceList,
    type PriceListRule,
    type PriceRuleTargetType,
} from "@/lib/uom-pricing";

export function PriceListsSettings() {
    const [lists, setLists] = useState<PriceList[]>([]);
    const [loading, setLoading] = useState(true);
    const [showModal, setShowModal] = useState(false);
    const [saving, setSaving] = useState(false);

    const [editId, setEditId] = useState<string | undefined>(undefined);
    const [name, setName] = useState("");
    const [levelCode, setLevelCode] = useState("WHOLESALE");
    const [effectiveFrom, setEffectiveFrom] = useState("");
    const [effectiveTo, setEffectiveTo] = useState("");
    const [defaultDiscount, setDefaultDiscount] = useState("10");
    const [isActive, setIsActive] = useState(true);
    const [rules, setRules] = useState<PriceListRule[]>([]);

    const load = useCallback(async () => {
        setLoading(true);
        const data = await getPriceLists();
        setLists(data);
        setLoading(false);
    }, []);

    useEffect(() => {
        load();
    }, [load]);

    const openNew = () => {
        setEditId(undefined);
        setName("");
        setLevelCode("WHOLESALE");
        setEffectiveFrom("");
        setEffectiveTo("");
        setDefaultDiscount("10");
        setIsActive(true);
        setRules([{ target_type: "all", min_qty: 1, discount_percent: 10 }]);
        setShowModal(true);
    };

    const openEdit = (pl: PriceList) => {
        setEditId(pl.id);
        setName(pl.name);
        setLevelCode(pl.level_code);
        setEffectiveFrom(pl.effective_from || "");
        setEffectiveTo(pl.effective_to || "");
        setDefaultDiscount(String(pl.default_discount_percent ?? 0));
        setIsActive(pl.is_active);
        setRules(pl.rules?.length ? pl.rules : []);
        setShowModal(true);
    };

    const handleSave = async () => {
        if (!name.trim() || !levelCode.trim()) {
            toast.error("Name and Level Code are required");
            return;
        }
        setSaving(true);
        try {
            await savePriceList({
                id: editId,
                name: name.trim(),
                level_code: levelCode.trim().toUpperCase(),
                effective_from: effectiveFrom || undefined,
                effective_to: effectiveTo || undefined,
                is_active: isActive,
                default_discount_percent: Number(defaultDiscount) || 0,
                rules,
            });
            toast.success("Price list saved");
            setShowModal(false);
            load();
        } catch (err) {
            toast.error(err instanceof Error ? err.message : "Failed to save price list");
        } finally {
            setSaving(false);
        }
    };

    const handleDelete = async (id?: string) => {
        if (!id) return;
        try {
            await deletePriceList(id);
            toast.success("Price list deleted");
            load();
        } catch (err) {
            toast.error(err instanceof Error ? err.message : "Failed to delete");
        }
    };

    return (
        <Card className="bg-card border-border">
            <CardHeader className="flex flex-row items-center justify-between gap-4">
                <div>
                    <CardTitle className="flex items-center gap-2 text-lg">
                        <Tags className="w-5 h-5 text-primary" />
                        Customer Price Levels &amp; Qty-Slab Price Lists
                    </CardTitle>
                    <CardDescription>
                        Assign a Price Level Code (e.g. WHOLESALE, RESELLER, VIP) to customers to auto-apply effective-dated slab rates in POS &amp; Invoices.
                    </CardDescription>
                </div>
                <Button onClick={openNew} size="sm">
                    <Plus className="w-4 h-4 mr-1.5" />
                    New Price List
                </Button>
            </CardHeader>
            <CardContent className="space-y-3">
                {loading ? (
                    <div className="py-8 text-center text-sm text-muted-foreground">Loading price lists...</div>
                ) : lists.length === 0 ? (
                    <div className="py-8 text-center text-sm text-muted-foreground border border-dashed border-border rounded-lg">
                        No price lists configured yet. Create one to enable automatic customer tier pricing.
                    </div>
                ) : (
                    lists.map((pl) => (
                        <div
                            key={pl.id}
                            className="flex flex-wrap items-center justify-between gap-3 p-3 rounded-lg border border-border bg-muted/20"
                        >
                            <div className="space-y-1">
                                <div className="flex items-center gap-2">
                                    <span className="font-semibold text-sm">{pl.name}</span>
                                    <Badge variant="outline" className="font-mono text-xs">{pl.level_code}</Badge>
                                    <Badge className={pl.is_active ? "bg-emerald-500/20 text-emerald-400" : "bg-muted text-muted-foreground"}>
                                        {pl.is_active ? "Active" : "Inactive"}
                                    </Badge>
                                </div>
                                <div className="text-xs text-muted-foreground">
                                    Default Discount: {pl.default_discount_percent || 0}% • {pl.rules?.length || 0} slab rule(s)
                                    {(pl.effective_from || pl.effective_to) && (
                                        <span> • Valid: {pl.effective_from || "Any"} → {pl.effective_to || "Any"}</span>
                                    )}
                                </div>
                            </div>
                            <div className="flex items-center gap-2">
                                <Button size="sm" variant="outline" onClick={() => openEdit(pl)}>
                                    Edit
                                </Button>
                                <Button size="icon" variant="ghost" className="text-red-400" onClick={() => handleDelete(pl.id)}>
                                    <Trash2 className="w-4 h-4" />
                                </Button>
                            </div>
                        </div>
                    ))
                )}
            </CardContent>

            <Dialog open={showModal} onOpenChange={setShowModal}>
                <DialogContent className="max-w-2xl max-h-[85vh] overflow-y-auto">
                    <DialogHeader>
                        <DialogTitle>{editId ? "Edit Price List" : "New Price List"}</DialogTitle>
                    </DialogHeader>
                    <div className="space-y-4">
                        <div className="grid grid-cols-2 gap-3">
                            <div className="space-y-1">
                                <Label>List Name *</Label>
                                <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Diwali Wholesale 2026" />
                            </div>
                            <div className="space-y-1">
                                <Label>Customer Level Code *</Label>
                                <Input
                                    value={levelCode}
                                    onChange={(e) => setLevelCode(e.target.value.toUpperCase())}
                                    placeholder="WHOLESALE"
                                    className="font-mono uppercase"
                                />
                            </div>
                        </div>
                        <div className="grid grid-cols-3 gap-3">
                            <div className="space-y-1">
                                <Label>Effective From</Label>
                                <Input type="date" value={effectiveFrom} onChange={(e) => setEffectiveFrom(e.target.value)} />
                            </div>
                            <div className="space-y-1">
                                <Label>Effective To</Label>
                                <Input type="date" value={effectiveTo} onChange={(e) => setEffectiveTo(e.target.value)} />
                            </div>
                            <div className="space-y-1">
                                <Label>Default Discount %</Label>
                                <Input type="number" value={defaultDiscount} onChange={(e) => setDefaultDiscount(e.target.value)} />
                            </div>
                        </div>
                        <div className="flex items-center justify-between p-2.5 rounded border border-border">
                            <Label className="text-xs">Active</Label>
                            <Switch checked={isActive} onCheckedChange={setIsActive} />
                        </div>

                        <div className="space-y-2">
                            <div className="flex items-center justify-between">
                                <Label className="text-xs font-semibold uppercase">Quantity Slab Rules</Label>
                                <Button
                                    type="button"
                                    size="sm"
                                    variant="outline"
                                    onClick={() =>
                                        setRules((r) => [...r, { target_type: "all", min_qty: 10, discount_percent: 15 }])
                                    }
                                >
                                    <Plus className="w-3.5 h-3.5 mr-1" /> Add Slab
                                </Button>
                            </div>
                            {rules.map((rule, idx) => (
                                <div key={idx} className="grid grid-cols-5 gap-2 items-center p-2 rounded border border-border bg-muted/20">
                                    <Select
                                        value={rule.target_type}
                                        onValueChange={(val) => {
                                            if (!val) return;
                                            setRules((prev) =>
                                                prev.map((x, i) => (i === idx ? { ...x, target_type: val as PriceRuleTargetType } : x))
                                            );
                                        }}
                                    >
                                        <SelectTrigger className="h-8 text-xs"><SelectValue /></SelectTrigger>
                                        <SelectContent>
                                            <SelectItem value="all">All Items</SelectItem>
                                            <SelectItem value="category">Category ID</SelectItem>
                                            <SelectItem value="product">Product ID</SelectItem>
                                            <SelectItem value="variant">Variant ID</SelectItem>
                                        </SelectContent>
                                    </Select>
                                    <Input
                                        className="h-8 text-xs"
                                        placeholder="Target ID"
                                        disabled={rule.target_type === "all"}
                                        value={rule.target_id || ""}
                                        onChange={(e) =>
                                            setRules((prev) => prev.map((x, i) => (i === idx ? { ...x, target_id: e.target.value } : x)))
                                        }
                                    />
                                    <Input
                                        type="number"
                                        className="h-8 text-xs"
                                        placeholder="Min Qty"
                                        value={rule.min_qty}
                                        onChange={(e) =>
                                            setRules((prev) =>
                                                prev.map((x, i) => (i === idx ? { ...x, min_qty: Number(e.target.value) || 0 } : x))
                                            )
                                        }
                                    />
                                    <Input
                                        type="number"
                                        className="h-8 text-xs"
                                        placeholder="Disc %"
                                        value={rule.discount_percent ?? ""}
                                        onChange={(e) =>
                                            setRules((prev) =>
                                                prev.map((x, i) =>
                                                    i === idx ? { ...x, discount_percent: Number(e.target.value) || 0 } : x
                                                )
                                            )
                                        }
                                    />
                                    <Button
                                        type="button"
                                        size="icon"
                                        variant="ghost"
                                        className="h-8 w-8 text-red-400"
                                        onClick={() => setRules((prev) => prev.filter((_, i) => i !== idx))}
                                    >
                                        <Trash2 className="w-3.5 h-3.5" />
                                    </Button>
                                </div>
                            ))}
                        </div>
                    </div>
                    <DialogFooter>
                        <Button variant="outline" onClick={() => setShowModal(false)}>Cancel</Button>
                        <Button onClick={handleSave} disabled={saving}>
                            {saving ? <Loader2 className="w-4 h-4 animate-spin mr-1" /> : null}
                            Save Price List
                        </Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>
        </Card>
    );
}
