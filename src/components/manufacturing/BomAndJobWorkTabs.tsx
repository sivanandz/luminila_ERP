"use client";

import { useCallback, useEffect, useState } from "react";
import { Play, Plus, Trash2, Hammer, Loader2, PackagePlus } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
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
import {
    Table,
    TableBody,
    TableCell,
    TableHead,
    TableHeader,
    TableRow,
} from "@/components/ui/table";
import { formatINR } from "@/lib/gst";
import { listVariantsWithProduct } from "@/lib/products";
import {
    computeBomRunPlan,
    computeKarigarWipSummary,
    deleteBomTemplate,
    executeManufacturingRun,
    getBomTemplates,
    getJobWorkOrders,
    issueJobWorkOrder,
    receiveJobWorkGoods,
    saveBomTemplate,
    type BomComponent,
    type BomTemplate,
    type JobWorkOrder,
} from "@/lib/bom-manufacturing";

interface VariantOpt {
    id: string;
    label: string;
    cost: number;
    stock: number;
}

export function BomTemplatesTab() {
    const [boms, setBoms] = useState<BomTemplate[]>([]);
    const [variants, setVariants] = useState<VariantOpt[]>([]);
    const [loading, setLoading] = useState(true);

    // Create BOM dialog
    const [showCreate, setShowCreate] = useState(false);
    const [name, setName] = useState("");
    const [finVariantId, setFinVariantId] = useState("");
    const [outputQty, setOutputQty] = useState("1");
    const [overheadCost, setOverheadCost] = useState("0");
    const [components, setComponents] = useState<BomComponent[]>([]);
    const [saving, setSaving] = useState(false);

    // Run Production dialog
    const [runBom, setRunBom] = useState<BomTemplate | null>(null);
    const [batches, setBatches] = useState("1");
    const [extraOverhead, setExtraOverhead] = useState("0");
    const [running, setRunning] = useState(false);

    const loadAll = useCallback(async () => {
        setLoading(true);
        const [bList, vList] = await Promise.all([
            getBomTemplates(),
            listVariantsWithProduct({ sort: "product.name" }).catch(() => []),
        ]);
        setBoms(bList);
        setVariants(
            vList.map((v) => ({
                id: v.id,
                label: v.expand?.product?.name ? `${v.expand.product.name} (${v.variant_name})` : v.variant_name,
                cost: Number(v.expand?.product?.cost_price ?? 0),
                stock: Number(v.stock_level ?? 0),
            }))
        );
        setLoading(false);
    }, []);

    useEffect(() => {
        loadAll();
    }, [loadAll]);

    const handleSaveBom = async () => {
        if (!name.trim() || !finVariantId || components.length === 0) {
            toast.error("Name, finished SKU, and at least one component are required");
            return;
        }
        setSaving(true);
        try {
            await saveBomTemplate({
                name: name.trim(),
                finished_variant: finVariantId,
                output_quantity: Math.max(1, Number(outputQty) || 1),
                overhead_cost: Math.max(0, Number(overheadCost) || 0),
                components,
                is_active: true,
            });
            toast.success("BOM recipe saved");
            setShowCreate(false);
            setName("");
            setComponents([]);
            loadAll();
        } catch (err) {
            toast.error(err instanceof Error ? err.message : "Failed to save BOM");
        } finally {
            setSaving(false);
        }
    };

    const handleRunProduction = async () => {
        if (!runBom?.id) return;
        setRunning(true);
        try {
            const res = await executeManufacturingRun({
                bomId: runBom.id,
                batchesToProduce: Math.max(1, Number(batches) || 1),
                extraOverhead: Number(extraOverhead) || 0,
            });
            toast.success(
                `Produced ${res.plan.totalOutputQty} units (${res.referenceId}) @ ${formatINR(res.plan.finishedUnitCost)}/unit`
            );
            setRunBom(null);
            loadAll();
        } catch (err) {
            toast.error(err instanceof Error ? err.message : "Production run failed");
        } finally {
            setRunning(false);
        }
    };

    const previewPlan = runBom ? computeBomRunPlan(runBom, Number(batches) || 1, Number(extraOverhead) || 0) : null;

    return (
        <div className="space-y-4">
            <div className="flex items-center justify-between">
                <div>
                    <h3 className="font-semibold text-base">Reusable Bills of Materials (BOM)</h3>
                    <p className="text-xs text-muted-foreground">
                        Deduct raw components &amp; credit finished SKU stock + FIFO cost layer in one atomic run
                    </p>
                </div>
                <Button
                    size="sm"
                    onClick={() => {
                        setComponents([]);
                        setShowCreate(true);
                    }}
                >
                    <Plus className="w-4 h-4 mr-1.5" />
                    New BOM Recipe
                </Button>
            </div>

            <Card className="bg-card">
                <CardContent className="pt-6">
                    {loading ? (
                        <div className="py-8 text-center text-sm text-muted-foreground">Loading BOMs...</div>
                    ) : boms.length === 0 ? (
                        <div className="py-8 text-center text-sm text-muted-foreground">No BOM recipes yet.</div>
                    ) : (
                        <Table>
                            <TableHeader>
                                <TableRow>
                                    <TableHead>Recipe Name</TableHead>
                                    <TableHead>Finished SKU</TableHead>
                                    <TableHead className="text-right">Output / Batch</TableHead>
                                    <TableHead className="text-right">Components</TableHead>
                                    <TableHead className="text-right">Overhead</TableHead>
                                    <TableHead className="text-right">Actions</TableHead>
                                </TableRow>
                            </TableHeader>
                            <TableBody>
                                {boms.map((b) => {
                                    const fin = variants.find((v) => v.id === b.finished_variant);
                                    return (
                                        <TableRow key={b.id}>
                                            <TableCell className="font-medium">{b.name}</TableCell>
                                            <TableCell className="text-xs">{fin?.label || b.finished_variant}</TableCell>
                                            <TableCell className="text-right font-mono">{b.output_quantity}</TableCell>
                                            <TableCell className="text-right font-mono">{b.components.length}</TableCell>
                                            <TableCell className="text-right font-mono">{formatINR(b.overhead_cost)}</TableCell>
                                            <TableCell className="text-right space-x-2">
                                                <Button
                                                    size="sm"
                                                    onClick={() => {
                                                        setRunBom(b);
                                                        setBatches("1");
                                                        setExtraOverhead("0");
                                                    }}
                                                >
                                                    <Play className="w-3.5 h-3.5 mr-1" /> Run
                                                </Button>
                                                <Button
                                                    size="icon"
                                                    variant="ghost"
                                                    className="text-red-400"
                                                    onClick={async () => {
                                                        if (b.id) {
                                                            await deleteBomTemplate(b.id);
                                                            loadAll();
                                                        }
                                                    }}
                                                >
                                                    <Trash2 className="w-4 h-4" />
                                                </Button>
                                            </TableCell>
                                        </TableRow>
                                    );
                                })}
                            </TableBody>
                        </Table>
                    )}
                </CardContent>
            </Card>

            {/* Create BOM Modal */}
            <Dialog open={showCreate} onOpenChange={setShowCreate}>
                <DialogContent className="max-w-2xl max-h-[85vh] overflow-y-auto">
                    <DialogHeader>
                        <DialogTitle>New BOM Recipe</DialogTitle>
                    </DialogHeader>
                    <div className="space-y-4">
                        <div className="grid grid-cols-2 gap-3">
                            <div className="space-y-1">
                                <Label>Recipe Name *</Label>
                                <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Kundan Bridal Assembly" />
                            </div>
                            <div className="space-y-1">
                                <Label>Finished SKU *</Label>
                                <Select value={finVariantId} onValueChange={(v) => v && setFinVariantId(v)}>
                                    <SelectTrigger><SelectValue placeholder="Select finished variant" /></SelectTrigger>
                                    <SelectContent>
                                        {variants.map((v) => (
                                            <SelectItem key={v.id} value={v.id}>{v.label}</SelectItem>
                                        ))}
                                    </SelectContent>
                                </Select>
                            </div>
                        </div>
                        <div className="grid grid-cols-2 gap-3">
                            <div className="space-y-1">
                                <Label>Output Qty per Batch</Label>
                                <Input type="number" min="1" value={outputQty} onChange={(e) => setOutputQty(e.target.value)} />
                            </div>
                            <div className="space-y-1">
                                <Label>Batch Overhead (₹)</Label>
                                <Input type="number" min="0" value={overheadCost} onChange={(e) => setOverheadCost(e.target.value)} />
                            </div>
                        </div>

                        <div className="space-y-2">
                            <div className="flex items-center justify-between">
                                <Label className="text-xs uppercase font-semibold">Raw Material / Finding Components</Label>
                                <Button
                                    type="button"
                                    size="sm"
                                    variant="outline"
                                    onClick={() =>
                                        setComponents((c) => [
                                            ...c,
                                            { variant_id: "", name: "", quantity_per_batch: 1, unit_cost: 0 },
                                        ])
                                    }
                                >
                                    <Plus className="w-3.5 h-3.5 mr-1" /> Add Component
                                </Button>
                            </div>
                            {components.map((comp, idx) => (
                                <div key={idx} className="grid grid-cols-4 gap-2 items-center">
                                    <Select
                                        value={comp.variant_id}
                                        onValueChange={(val) => {
                                            if (!val) return;
                                            const found = variants.find((v) => v.id === val);
                                            setComponents((prev) =>
                                                prev.map((x, i) =>
                                                    i === idx
                                                        ? {
                                                            ...x,
                                                            variant_id: val,
                                                            name: found?.label || val,
                                                            unit_cost: found?.cost || 0,
                                                        }
                                                        : x
                                                )
                                            );
                                        }}
                                    >
                                        <SelectTrigger className="col-span-2 h-8 text-xs">
                                            <SelectValue placeholder="Component SKU" />
                                        </SelectTrigger>
                                        <SelectContent>
                                            {variants.map((v) => (
                                                <SelectItem key={v.id} value={v.id}>{v.label} (Stk: {v.stock})</SelectItem>
                                            ))}
                                        </SelectContent>
                                    </Select>
                                    <Input
                                        type="number"
                                        min="0.01"
                                        step="0.01"
                                        className="h-8 text-xs"
                                        value={comp.quantity_per_batch}
                                        onChange={(e) =>
                                            setComponents((prev) =>
                                                prev.map((x, i) =>
                                                    i === idx ? { ...x, quantity_per_batch: Number(e.target.value) || 0 } : x
                                                )
                                            )
                                        }
                                        placeholder="Qty"
                                    />
                                    <Button
                                        type="button"
                                        size="icon"
                                        variant="ghost"
                                        className="h-8 w-8 text-red-400"
                                        onClick={() => setComponents((prev) => prev.filter((_, i) => i !== idx))}
                                    >
                                        <Trash2 className="w-3.5 h-3.5" />
                                    </Button>
                                </div>
                            ))}
                        </div>
                    </div>
                    <DialogFooter>
                        <Button variant="outline" onClick={() => setShowCreate(false)}>Cancel</Button>
                        <Button onClick={handleSaveBom} disabled={saving}>
                            {saving ? <Loader2 className="w-4 h-4 animate-spin mr-1" /> : null}
                            Save BOM
                        </Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>

            {/* Run Production Modal */}
            <Dialog open={Boolean(runBom)} onOpenChange={(o) => !o && setRunBom(null)}>
                <DialogContent>
                    <DialogHeader>
                        <DialogTitle>Run Production — {runBom?.name}</DialogTitle>
                    </DialogHeader>
                    <div className="space-y-3">
                        <div className="grid grid-cols-2 gap-3">
                            <div className="space-y-1">
                                <Label>Batches to Produce</Label>
                                <Input type="number" min="1" value={batches} onChange={(e) => setBatches(e.target.value)} />
                            </div>
                            <div className="space-y-1">
                                <Label>Extra Overhead (₹)</Label>
                                <Input type="number" min="0" value={extraOverhead} onChange={(e) => setExtraOverhead(e.target.value)} />
                            </div>
                        </div>
                        {previewPlan && (
                            <div className="p-3 rounded-lg border border-border bg-muted/30 space-y-2 text-xs">
                                <div className="flex justify-between">
                                    <span>Output Quantity:</span>
                                    <strong>{previewPlan.totalOutputQty} pcs</strong>
                                </div>
                                <div className="flex justify-between">
                                    <span>Raw Material Cost:</span>
                                    <span>{formatINR(previewPlan.rawMaterialsCost)}</span>
                                </div>
                                <div className="flex justify-between">
                                    <span>Total Production Cost:</span>
                                    <strong>{formatINR(previewPlan.totalProductionCost)}</strong>
                                </div>
                                <div className="flex justify-between text-primary font-semibold">
                                    <span>Unit Cost (FIFO Layer):</span>
                                    <span>{formatINR(previewPlan.finishedUnitCost)} / unit</span>
                                </div>
                            </div>
                        )}
                    </div>
                    <DialogFooter>
                        <Button variant="outline" onClick={() => setRunBom(null)}>Cancel</Button>
                        <Button onClick={handleRunProduction} disabled={running}>
                            {running ? <Loader2 className="w-4 h-4 animate-spin mr-1" /> : null}
                            Confirm &amp; Post Stock
                        </Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>
        </div>
    );
}

export function JobWorkWipTab() {
    const [orders, setOrders] = useState<JobWorkOrder[]>([]);
    const [variants, setVariants] = useState<VariantOpt[]>([]);
    const [loading, setLoading] = useState(true);

    // Issue modal
    const [showIssue, setShowIssue] = useState(false);
    const [karigarName, setKarigarName] = useState("");
    const [matVariantId, setMatVariantId] = useState("");
    const [matQty, setMatQty] = useState("1");
    const [issuing, setIssuing] = useState(false);

    // Receive modal
    const [receiveOrder, setReceiveOrder] = useState<JobWorkOrder | null>(null);
    const [recVariantId, setRecVariantId] = useState("");
    const [recQty, setRecQty] = useState("1");
    const [jobCharges, setJobCharges] = useState("0");
    const [receiving, setReceiving] = useState(false);

    const loadAll = useCallback(async () => {
        setLoading(true);
        const [oList, vList] = await Promise.all([
            getJobWorkOrders(),
            listVariantsWithProduct({ sort: "product.name" }).catch(() => []),
        ]);
        setOrders(oList);
        setVariants(
            vList.map((v) => ({
                id: v.id,
                label: v.expand?.product?.name ? `${v.expand.product.name} (${v.variant_name})` : v.variant_name,
                cost: Number(v.expand?.product?.cost_price ?? 0),
                stock: Number(v.stock_level ?? 0),
            }))
        );
        setLoading(false);
    }, []);

    useEffect(() => {
        loadAll();
    }, [loadAll]);

    const wipSummary = computeKarigarWipSummary(orders);

    const handleIssue = async () => {
        const v = variants.find((x) => x.id === matVariantId);
        if (!karigarName.trim() || !v || !(Number(matQty) > 0)) {
            toast.error("Karigar name, material SKU, and quantity are required");
            return;
        }
        setIssuing(true);
        try {
            await issueJobWorkOrder({
                karigarName: karigarName.trim(),
                issueDate: new Date().toISOString().split("T")[0],
                materials: [
                    {
                        variant_id: v.id,
                        name: v.label,
                        quantity: Number(matQty),
                        unit_cost: v.cost,
                    },
                ],
            });
            toast.success("Material issued to Karigar");
            setShowIssue(false);
            setKarigarName("");
            loadAll();
        } catch (err) {
            toast.error(err instanceof Error ? err.message : "Failed to issue material");
        } finally {
            setIssuing(false);
        }
    };

    const handleReceive = async () => {
        if (!receiveOrder?.id) return;
        const v = variants.find((x) => x.id === recVariantId);
        if (!v || !(Number(recQty) > 0)) {
            toast.error("Select finished SKU and quantity");
            return;
        }
        setReceiving(true);
        try {
            await receiveJobWorkGoods({
                orderId: receiveOrder.id,
                receivedGoods: [
                    {
                        variant_id: v.id,
                        name: v.label,
                        quantity: Number(recQty),
                        unit_cost: v.cost,
                        received_date: new Date().toISOString().split("T")[0],
                    },
                ],
                jobCharges: Number(jobCharges) || 0,
                markComplete: true,
            });
            toast.success("Finished goods received into inventory");
            setReceiveOrder(null);
            loadAll();
        } catch (err) {
            toast.error(err instanceof Error ? err.message : "Failed to receive job-work goods");
        } finally {
            setReceiving(false);
        }
    };

    return (
        <div className="space-y-4">
            <div className="flex items-center justify-between">
                <div>
                    <h3 className="font-semibold text-base">Principal ↔ Karigar Job-Work WIP</h3>
                    <p className="text-xs text-muted-foreground">Track raw materials issued out and finished pieces received back</p>
                </div>
                <Button size="sm" onClick={() => setShowIssue(true)}>
                    <Hammer className="w-4 h-4 mr-1.5" />
                    Issue Material to Karigar
                </Button>
            </div>

            {wipSummary.length > 0 && (
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    {wipSummary.map((w) => (
                        <Card key={w.karigarName} className="bg-muted/20">
                            <CardHeader className="pb-1 pt-4">
                                <CardTitle className="text-sm">{w.karigarName}</CardTitle>
                                <CardDescription className="text-xs">{w.openOrdersCount} open job(s)</CardDescription>
                            </CardHeader>
                            <CardContent className="pb-4 text-xs flex justify-between">
                                <span>Issued: {w.issuedUnits} pcs</span>
                                <span className="font-mono font-semibold">{formatINR(w.issuedValue)}</span>
                            </CardContent>
                        </Card>
                    ))}
                </div>
            )}

            <Card className="bg-card">
                <CardContent className="pt-6">
                    {loading ? (
                        <div className="py-8 text-center text-sm text-muted-foreground">Loading job-work orders...</div>
                    ) : orders.length === 0 ? (
                        <div className="py-8 text-center text-sm text-muted-foreground">No job-work orders issued yet.</div>
                    ) : (
                        <Table>
                            <TableHeader>
                                <TableRow>
                                    <TableHead>Order #</TableHead>
                                    <TableHead>Karigar</TableHead>
                                    <TableHead>Issue Date</TableHead>
                                    <TableHead className="text-right">Issued Lines</TableHead>
                                    <TableHead className="text-right">Job Charges</TableHead>
                                    <TableHead>Status</TableHead>
                                    <TableHead className="text-right">Action</TableHead>
                                </TableRow>
                            </TableHeader>
                            <TableBody>
                                {orders.map((o) => (
                                    <TableRow key={o.id}>
                                        <TableCell className="font-mono font-semibold">{o.order_number}</TableCell>
                                        <TableCell>{o.karigar_name}</TableCell>
                                        <TableCell className="text-xs">{o.issue_date}</TableCell>
                                        <TableCell className="text-right font-mono">{o.issued_materials.length}</TableCell>
                                        <TableCell className="text-right font-mono">{formatINR(o.job_charges)}</TableCell>
                                        <TableCell>
                                            <Badge variant="outline" className="capitalize">{o.status.replace("_", " ")}</Badge>
                                        </TableCell>
                                        <TableCell className="text-right">
                                            {o.status !== "completed" && o.status !== "cancelled" && (
                                                <Button size="sm" variant="outline" onClick={() => setReceiveOrder(o)}>
                                                    <PackagePlus className="w-3.5 h-3.5 mr-1" /> Receive
                                                </Button>
                                            )}
                                        </TableCell>
                                    </TableRow>
                                ))}
                            </TableBody>
                        </Table>
                    )}
                </CardContent>
            </Card>

            {/* Issue Material Dialog */}
            <Dialog open={showIssue} onOpenChange={setShowIssue}>
                <DialogContent>
                    <DialogHeader><DialogTitle>Issue Material to Karigar</DialogTitle></DialogHeader>
                    <div className="space-y-3">
                        <div className="space-y-1">
                            <Label>Karigar / Artisan Name</Label>
                            <Input value={karigarName} onChange={(e) => setKarigarName(e.target.value)} />
                        </div>
                        <div className="space-y-1">
                            <Label>Material / Raw SKU</Label>
                            <Select value={matVariantId} onValueChange={(v) => v && setMatVariantId(v)}>
                                <SelectTrigger><SelectValue placeholder="Select SKU" /></SelectTrigger>
                                <SelectContent>
                                    {variants.map((v) => (
                                        <SelectItem key={v.id} value={v.id}>{v.label} (Stk: {v.stock})</SelectItem>
                                    ))}
                                </SelectContent>
                            </Select>
                        </div>
                        <div className="space-y-1">
                            <Label>Quantity Issued</Label>
                            <Input type="number" min="1" value={matQty} onChange={(e) => setMatQty(e.target.value)} />
                        </div>
                    </div>
                    <DialogFooter>
                        <Button variant="outline" onClick={() => setShowIssue(false)}>Cancel</Button>
                        <Button onClick={handleIssue} disabled={issuing}>
                            {issuing ? <Loader2 className="w-4 h-4 animate-spin mr-1" /> : null}
                            Issue &amp; Deduct Stock
                        </Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>

            {/* Receive Finished Dialog */}
            <Dialog open={Boolean(receiveOrder)} onOpenChange={(o) => !o && setReceiveOrder(null)}>
                <DialogContent>
                    <DialogHeader><DialogTitle>Receive Finished Goods — {receiveOrder?.order_number}</DialogTitle></DialogHeader>
                    <div className="space-y-3">
                        <div className="space-y-1">
                            <Label>Finished SKU</Label>
                            <Select value={recVariantId} onValueChange={(v) => v && setRecVariantId(v)}>
                                <SelectTrigger><SelectValue placeholder="Select finished SKU" /></SelectTrigger>
                                <SelectContent>
                                    {variants.map((v) => (
                                        <SelectItem key={v.id} value={v.id}>{v.label}</SelectItem>
                                    ))}
                                </SelectContent>
                            </Select>
                        </div>
                        <div className="grid grid-cols-2 gap-3">
                            <div className="space-y-1">
                                <Label>Quantity Received</Label>
                                <Input type="number" min="1" value={recQty} onChange={(e) => setRecQty(e.target.value)} />
                            </div>
                            <div className="space-y-1">
                                <Label>Job Charges (₹)</Label>
                                <Input type="number" min="0" value={jobCharges} onChange={(e) => setJobCharges(e.target.value)} />
                            </div>
                        </div>
                    </div>
                    <DialogFooter>
                        <Button variant="outline" onClick={() => setReceiveOrder(null)}>Cancel</Button>
                        <Button onClick={handleReceive} disabled={receiving}>
                            {receiving ? <Loader2 className="w-4 h-4 animate-spin mr-1" /> : null}
                            Receive &amp; Add Stock
                        </Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>
        </div>
    );
}
