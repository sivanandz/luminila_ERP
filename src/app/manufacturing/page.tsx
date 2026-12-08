"use client";

import { useEffect, useMemo, useState } from "react";
import { AlertTriangle, CheckCircle, Hammer, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";

import { Header } from "@/components/layout/Header";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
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
import { usePermissions } from "@/hooks/usePermissions";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { BomTemplatesTab, JobWorkWipTab } from "@/components/manufacturing/BomAndJobWorkTabs";
import {
    computeKarigarJobCost,
    deleteKarigarJob,
    listKarigarJobs,
    saveKarigarJob,
    setKarigarJobStatus,
    type KarigarJobInput,
    type KarigarJobRecord,
} from "@/lib/manufacturing-jobs";

const PURITIES = ["24K", "22K", "18K", "916", "750"];

function toNumber(value: string): number {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
}

export default function ManufacturingPage() {
    // PG-19: the delete button is UI only; the handler is the boundary.
    const { hasPermission, isAdmin } = usePermissions();
    const canDeleteJobs = () => isAdmin || hasPermission("inventory", "delete");
    const [jobs, setJobs] = useState<KarigarJobRecord[]>([]);
    const [loading, setLoading] = useState(true);
    const [saving, setSaving] = useState(false);

    const [karigarName, setKarigarName] = useState("");
    const [productName, setProductName] = useState("");
    const [metalGrams, setMetalGrams] = useState("");
    const [purityKarat, setPurityKarat] = useState("22K");
    const [ratePerGram, setRatePerGram] = useState("");
    const [finishedNetGrams, setFinishedNetGrams] = useState("");
    const [scrapGrams, setScrapGrams] = useState("");
    const [labour, setLabour] = useState("");
    const [hallmarking, setHallmarking] = useState("");
    const [finishing, setFinishing] = useState("");
    const [logistics, setLogistics] = useState("");
    const [certification, setCertification] = useState("");
    const [tolerancePercent, setTolerancePercent] = useState("1");
    const [notes, setNotes] = useState("");

    const input: KarigarJobInput = useMemo(() => ({
        karigarName,
        productName,
        metalGrams: toNumber(metalGrams),
        purityKarat,
        ratePerGram: toNumber(ratePerGram),
        finishedNetGrams: toNumber(finishedNetGrams),
        scrapGrams: toNumber(scrapGrams),
        labour: toNumber(labour),
        hallmarking: toNumber(hallmarking),
        finishing: toNumber(finishing),
        logistics: toNumber(logistics),
        certification: toNumber(certification),
        tolerancePercent: toNumber(tolerancePercent) || 1,
        notes,
    }), [
        karigarName, productName, metalGrams, purityKarat, ratePerGram,
        finishedNetGrams, scrapGrams, labour, hallmarking, finishing,
        logistics, certification, tolerancePercent, notes,
    ]);

    const cost = useMemo(() => computeKarigarJobCost(input), [input]);
    const canSave = karigarName.trim().length > 0 && productName.trim().length > 0 && input.metalGrams > 0;

    const load = async () => {
        try {
            setLoading(true);
            setJobs(await listKarigarJobs());
        } catch (error) {
            console.error(error);
            toast.error("Could not load karigar jobs");
        } finally {
            setLoading(false);
        }
    };

    useEffect(() => {
        load();
    }, []);

    const resetForm = () => {
        setKarigarName("");
        setProductName("");
        setMetalGrams("");
        setRatePerGram("");
        setFinishedNetGrams("");
        setScrapGrams("");
        setLabour("");
        setHallmarking("");
        setFinishing("");
        setLogistics("");
        setCertification("");
        setNotes("");
    };

    const handleSave = async () => {
        if (!canSave) {
            toast.error("Karigar, piece and metal issued are required");
            return;
        }
        try {
            setSaving(true);
            setJobs(await saveKarigarJob(input));
            toast.success("Job card saved");
            resetForm();
        } catch (error) {
            console.error(error);
            toast.error(error instanceof Error ? error.message : "Could not save the job");
        } finally {
            setSaving(false);
        }
    };

    const handleStatus = async (job: KarigarJobRecord) => {
        try {
            const next = job.status === "completed" ? "in_progress" : "completed";
            setJobs(await setKarigarJobStatus(job.id, next));
        } catch (error) {
            console.error(error);
            toast.error("Could not update the job");
        }
    };

    const handleDelete = async (job: KarigarJobRecord) => {
        if (!canDeleteJobs()) {
            toast.error("You do not have permission to delete karigar jobs.");
            return;
        }
        if (!confirm(`Delete job ${job.jobNumber}?`)) return;
        try {
            setJobs(await deleteKarigarJob(job.id));
            toast.success("Job deleted");
        } catch (error) {
            console.error(error);
            toast.error("Could not delete the job");
        }
    };

    const reconciliation = cost.reconciliation;

    return (
        <div className="flex flex-col h-full overflow-hidden">
            <Header title="Karigar & Manufacturing" subtitle="BOM assembly, job-work WIP, metal loss & costing" />

            <div className="flex-1 overflow-y-auto p-3 sm:p-4 md:p-6 space-y-6">
                <Tabs defaultValue="costing" className="space-y-4">
                    <TabsList>
                        <TabsTrigger value="costing">Karigar Costing</TabsTrigger>
                        <TabsTrigger value="bom">BOM &amp; Production Runs</TabsTrigger>
                        <TabsTrigger value="jobwork">Job-Work WIP Ledger</TabsTrigger>
                    </TabsList>

                    <TabsContent value="costing" className="space-y-6">
                <div className="grid grid-cols-1 xl:grid-cols-3 gap-6">
                    <Card className="xl:col-span-2 bg-card">
                        <CardHeader>
                            <CardTitle className="flex items-center gap-2 text-base">
                                <Plus className="w-4 h-4" /> New job card
                            </CardTitle>
                        </CardHeader>
                        <CardContent className="space-y-4">
                            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                                <div className="space-y-1">
                                    <Label>Karigar / Artisan</Label>
                                    <Input value={karigarName} onChange={(e) => setKarigarName(e.target.value)} maxLength={100} placeholder="Ramesh Soni" />
                                </div>
                                <div className="space-y-1">
                                    <Label>Piece description</Label>
                                    <Input value={productName} onChange={(e) => setProductName(e.target.value)} maxLength={150} placeholder="Gold ring, 2 stone" />
                                </div>
                            </div>

                            <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-4">
                                <div className="space-y-1">
                                    <Label>Metal issued (g)</Label>
                                    <Input type="number" min="0" step="0.001" value={metalGrams} onChange={(e) => setMetalGrams(e.target.value)} />
                                </div>
                                <div className="space-y-1">
                                    <Label>Purity</Label>
                                    <Select value={purityKarat} onValueChange={(value) => setPurityKarat(value ?? "22K")}>
                                        <SelectTrigger><SelectValue /></SelectTrigger>
                                        <SelectContent>
                                            {PURITIES.map((purity) => (
                                                <SelectItem key={purity} value={purity}>{purity}</SelectItem>
                                            ))}
                                        </SelectContent>
                                    </Select>
                                </div>
                                <div className="space-y-1">
                                    <Label>Rate per gram</Label>
                                    <Input type="number" min="0" step="0.01" value={ratePerGram} onChange={(e) => setRatePerGram(e.target.value)} />
                                </div>
                                <div className="space-y-1">
                                    <Label>Finished net (g)</Label>
                                    <Input type="number" min="0" step="0.001" value={finishedNetGrams} onChange={(e) => setFinishedNetGrams(e.target.value)} />
                                </div>
                            </div>

                            <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-4">
                                <div className="space-y-1">
                                    <Label>Scrap recovered (g)</Label>
                                    <Input type="number" min="0" step="0.001" value={scrapGrams} onChange={(e) => setScrapGrams(e.target.value)} />
                                </div>
                                <div className="space-y-1">
                                    <Label>Labour (ac1)</Label>
                                    <Input type="number" min="0" step="0.01" value={labour} onChange={(e) => setLabour(e.target.value)} />
                                </div>
                                <div className="space-y-1">
                                    <Label>Hallmarking (ac2)</Label>
                                    <Input type="number" min="0" step="0.01" value={hallmarking} onChange={(e) => setHallmarking(e.target.value)} />
                                </div>
                                <div className="space-y-1">
                                    <Label>Finishing (ac3)</Label>
                                    <Input type="number" min="0" step="0.01" value={finishing} onChange={(e) => setFinishing(e.target.value)} />
                                </div>
                            </div>

                            <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-4">
                                <div className="space-y-1">
                                    <Label>Logistics (ac4)</Label>
                                    <Input type="number" min="0" step="0.01" value={logistics} onChange={(e) => setLogistics(e.target.value)} />
                                </div>
                                <div className="space-y-1">
                                    <Label>Certification (ac5)</Label>
                                    <Input type="number" min="0" step="0.01" value={certification} onChange={(e) => setCertification(e.target.value)} />
                                </div>
                                <div className="space-y-1">
                                    <Label>Loss tolerance %</Label>
                                    <Input type="number" min="0" step="0.1" value={tolerancePercent} onChange={(e) => setTolerancePercent(e.target.value)} />
                                </div>
                                <div className="space-y-1">
                                    <Label>Notes</Label>
                                    <Input value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={250} placeholder="Optional" />
                                </div>
                            </div>

                            <div className="flex justify-end gap-2 pt-2">
                                <Button variant="outline" onClick={resetForm}>Clear</Button>
                                <Button onClick={handleSave} disabled={!canSave || saving}>
                                    <Hammer className="w-4 h-4 mr-2" />
                                    {saving ? "Saving..." : "Save job card"}
                                </Button>
                            </div>
                        </CardContent>
                    </Card>

                    <Card className="bg-card h-fit">
                        <CardHeader>
                            <CardTitle className="text-base">Costing</CardTitle>
                        </CardHeader>
                        <CardContent className="space-y-3 text-sm">
                            <div className="flex justify-between gap-2">
                                <span className="text-muted-foreground">Metal cost</span>
                                <span className="font-mono tabular-nums">{formatINR(cost.rawMaterialCost)}</span>
                            </div>
                            <div className="flex justify-between gap-2">
                                <span className="text-muted-foreground">Making &amp; other charges</span>
                                <span className="font-mono tabular-nums">{formatINR(cost.additionalCosts)}</span>
                            </div>
                            <div className="flex justify-between gap-2">
                                <span className="text-muted-foreground">Scrap credit</span>
                                <span className="font-mono tabular-nums text-emerald-500">-{formatINR(cost.scrapCredit)}</span>
                            </div>
                            <div className="flex justify-between gap-2 border-t pt-3 text-base font-semibold">
                                <span>Net cost</span>
                                <span className="font-mono tabular-nums">{formatINR(cost.netProductionCost)}</span>
                            </div>
                            <div className="flex justify-between gap-2 text-xs">
                                <span className="text-muted-foreground">Per finished gram</span>
                                <span className="font-mono tabular-nums">{formatINR(cost.perGramCost)}</span>
                            </div>

                            <div className="rounded-lg border p-3 mt-2 space-y-1">
                                <div className="flex items-center justify-between gap-2">
                                    <span className="text-xs text-muted-foreground">Melting loss</span>
                                    <span className="font-mono tabular-nums text-xs">{reconciliation.meltingLossPercent}%</span>
                                </div>
                                <div className="flex items-center justify-between gap-2">
                                    <span className="text-xs text-muted-foreground">Allowed</span>
                                    <span className="font-mono tabular-nums text-xs">{reconciliation.allowedLossGrams.toFixed(3)}g</span>
                                </div>
                                <div className="flex items-center justify-between gap-2">
                                    <span className="text-xs text-muted-foreground">Actual</span>
                                    <span className="font-mono tabular-nums text-xs">{reconciliation.unrecoveredMeltingLossGrams.toFixed(3)}g</span>
                                </div>
                                {reconciliation.meltingLossPercent < 0 || reconciliation.unrecoveredMeltingLossGrams < 0 ? (
                                    <Badge className="bg-amber-600/20 text-amber-400 border-amber-600/40 whitespace-normal text-left">
                                        <AlertTriangle className="w-3 h-3 mr-1 shrink-0" /> Negative loss — check finished + scrap vs issued weights
                                    </Badge>
                                ) : reconciliation.isWithinTolerance ? (
                                    <Badge className="bg-emerald-600/20 text-emerald-400 border-emerald-600/40">
                                        <CheckCircle className="w-3 h-3 mr-1" /> Within tolerance
                                    </Badge>
                                ) : (
                                    <Badge className="bg-red-600/20 text-red-400 border-red-600/40">
                                        <AlertTriangle className="w-3 h-3 mr-1" /> Excess {reconciliation.varianceGrams.toFixed(3)}g
                                    </Badge>
                                )}
                            </div>
                        </CardContent>
                    </Card>
                </div>

                <Card className="bg-card">
                    <CardHeader>
                        <CardTitle className="text-base">Job cards</CardTitle>
                    </CardHeader>
                    <CardContent>
                        {loading ? (
                            <p className="text-sm text-muted-foreground">Loading...</p>
                        ) : jobs.length === 0 ? (
                            <p className="text-sm text-muted-foreground">No job cards yet.</p>
                        ) : (
                            <div className="overflow-x-auto">
                            <Table>
                                <TableHeader>
                                    <TableRow>
                                        <TableHead>Job</TableHead>
                                        <TableHead>Karigar</TableHead>
                                        <TableHead>Piece</TableHead>
                                        <TableHead className="text-right">Metal (g)</TableHead>
                                        <TableHead className="text-right">Net cost</TableHead>
                                        <TableHead className="text-right">Loss %</TableHead>
                                        <TableHead>Status</TableHead>
                                        <TableHead className="text-right">Actions</TableHead>
                                    </TableRow>
                                </TableHeader>
                                <TableBody>
                                    {jobs.map((job) => (
                                        <TableRow key={job.id}>
                                            <TableCell className="font-mono text-xs whitespace-nowrap">{job.jobNumber}</TableCell>
                                            <TableCell className="max-w-[160px] truncate">{job.karigarName}</TableCell>
                                            <TableCell className="max-w-[180px] truncate">{job.productName}</TableCell>
                                            <TableCell className="text-right font-mono tabular-nums">{job.metalGrams}</TableCell>
                                            <TableCell className="text-right font-mono tabular-nums whitespace-nowrap">{formatINR(job.cost.netProductionCost)}</TableCell>
                                            <TableCell className={`text-right font-mono tabular-nums ${job.cost.reconciliation.meltingLossPercent < 0 ? "text-amber-400" : ""}`}>
                                                {job.cost.reconciliation.meltingLossPercent}%
                                            </TableCell>
                                            <TableCell>
                                                <Badge variant={job.status === "completed" ? "default" : "secondary"}>
                                                    {job.status === "completed" ? "Completed" : "In progress"}
                                                </Badge>
                                            </TableCell>
                                            <TableCell className="text-right">
                                                <div className="flex justify-end gap-1 whitespace-nowrap">
                                                    <Button variant="ghost" size="sm" onClick={() => handleStatus(job)}>
                                                        {job.status === "completed" ? "Reopen" : "Complete"}
                                                    </Button>
                                                    <Button variant="ghost" size="sm" onClick={() => handleDelete(job)}>
                                                        <Trash2 className="w-4 h-4" />
                                                    </Button>
                                                </div>
                                            </TableCell>
                                        </TableRow>
                                    ))}
                                </TableBody>
                            </Table>
                            </div>
                        )}
                    </CardContent>
                </Card>
                    </TabsContent>

                    <TabsContent value="bom">
                        <BomTemplatesTab />
                    </TabsContent>

                    <TabsContent value="jobwork">
                        <JobWorkWipTab />
                    </TabsContent>
                </Tabs>
            </div>
        </div>
    );
}
