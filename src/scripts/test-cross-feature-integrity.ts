/**
 * Cross-feature integrity suite (PB-gated).
 *
 * Spans the money chain we ship: Excel template → parser → bulk import →
 * product/variant/stock movement → POS sale → invoice → purchase bill → GST
 * consistency, plus customer/vendor writes.
 *
 * Runs ONLY against the disposable local PocketBase when the environment
 * provides PB_SUPERUSER_EMAIL, PB_SUPERUSER_PASSWORD and ACCOUNT_EMAIL (or
 * FIXTURE_EMAIL). Otherwise it prints SKIP and exits 0, so `npm test` never
 * depends on a live database or writes to a real one. The host is fixed to the
 * loopback disposable instance on port 8095 by design.
 */
const PB_BASE = "http://127.0.0.1:8095";
const PREFIX = "SWTEST-" + Date.now().toString(36).toUpperCase();

let passed = 0;
let failed = 0;
const created: Array<{ collection: string; id: string }> = [];
let saleId = "";
let invoiceId = "";
let billId = "";
let shiftIdForRestore = "";
let shiftSnapshot: Record<string, unknown> | null = null;
function check(name: string, ok: boolean, detail = "") {
    if (ok) { passed++; console.log(`  PASS  ${name}`); }
    else { failed++; console.error(`  FAIL  ${name}${detail ? " — " + detail : ""}`); }
}
function track(collection: string, id: string) { if (id) created.push({ collection, id }); }

async function main() {
    const accountEmail = (process.env.ACCOUNT_EMAIL || process.env.FIXTURE_EMAIL || "").trim().toLowerCase();
    const suEmail = process.env.PB_SUPERUSER_EMAIL || "";
    const suPass = process.env.PB_SUPERUSER_PASSWORD || "";

    let reachable = false;
    try {
        const r = await fetch(PB_BASE + "/api/health", { signal: AbortSignal.timeout(3000) });
        reachable = r.ok;
    } catch { /* skipped below */ }
    if (!reachable || !accountEmail || !suEmail || !suPass) {
        console.log("  SKIP  cross-feature integrity: needs the disposable DB (127.0.0.1:8095) plus PB_SUPERUSER_EMAIL/PASSWORD and ACCOUNT_EMAIL");
        console.log("cross-feature-integrity: 0 passed, 0 failed (skipped)");
        return;
    }

    // Point the shared client (and single-account scoping) at the disposable DB
    // BEFORE importing any app module.
    process.env.PB_URL = PB_BASE;
    process.env.NEXT_PUBLIC_POCKETBASE_URL = PB_BASE;
    process.env.NEXT_PUBLIC_ACCOUNT_EMAIL = accountEmail;
    process.env.ACCOUNT_EMAIL = accountEmail;

    /* eslint-disable @typescript-eslint/no-explicit-any */
    const { pb } = await import("../lib/pocketbase") as any;
    const excel = await import("../lib/excel-import") as any;
    const pos = await import("../lib/pos-sales") as any;
    const bills = await import("../lib/purchase-bills") as any;

    await pb.collection("_superusers").authWithPassword(suEmail, suPass);

    try {
        // ---------- 1. Template ↔ parser parity ----------
        const wb = await excel.generateInventoryImportTemplateWorkbook();
        const sheet = wb.getWorksheet("Products");
        const headers: string[] = (sheet.getRow(1).values as unknown[]).map((v) => String(v || ""));
        check("template carries all four required columns",
            ["Product Name *", "Category *", "Stock Quantity *"].every((h) => headers.includes(h)) && headers.some((h) => h.startsWith("Selling Price") && h.endsWith("*")));
        check("template carries quick-add optional columns",
            ["Craft / Style", "Plating", "Occasion", "Base Metal", "Image URL"].every((h) => headers.includes(h)));

        sheet.addRow({
            name: PREFIX + " Imported Ring",
            category: "Rings",
            base_price: 1500,
            cost_price: 1100,
            stock: 3,
            hsn_code: "7113",
            craft: "Temple",
            plating: "1 Gram Gold",
            occasion: "Bridal",
            base_metal: "Brass",
            image_url: "https://example.com/swtest.jpg",
        });
        sheet.addRow({ name: PREFIX + " No Category", category: "", base_price: 900, stock: 1 });
        const parsed = await excel.parseInventoryImportFile(Buffer.from(await wb.xlsx.writeBuffer()), "swtest.xlsx");
        check("parser accepts the filled template row", parsed.validRows.length === 1);
        check("parser rejects a missing category", parsed.invalidRows.length === 1
            && String(parsed.invalidRows[0]?.errors || "").includes("Category is required"));

        // ---------- 2. Bulk import writes product + variant + movement ----------
        const imported = await excel.commitBulkInventoryImport(parsed.validRows);
        check("import commits exactly one product", imported.successCount === 1, JSON.stringify(imported.errors || []));
        const importedSku = imported.importedProducts?.[0]?.sku || "";
        check("import mints a category SKU (RIN-…)", /^RIN-\d{4}$/.test(importedSku), importedSku);

        const product = (await pb.collection("products").getFirstListItem(
            `sku = "${importedSku}" && account_email = "${accountEmail}"`
        )) as any;
        track("products", product.id);
        check("imported product keeps optional attributes", product.craft === "Temple" && product.plating === "1 Gram Gold" && product.base_metal === "Brass");
        const variant = (await pb.collection("product_variants").getFirstListItem(`product = "${product.id}"`)) as any;
        track("product_variants", variant.id);
        check("imported variant starts at stock 3", Number(variant.stock_level) === 3, String(variant.stock_level));
        const inbound = await pb.collection("stock_movements").getList(1, 5, { filter: `variant = "${variant.id}" && movement_type = "restock"` }) as any;
        check("import logs an inbound stock movement", inbound.totalItems >= 1);

        // ---------- 3. POS sale decrements stock and creates an invoice ----------
        const user = (await pb.collection("users").getFirstListItem(`account_email = "${accountEmail}"`)) as any;
        const shift = (await pb.collection("cash_register_shifts").getFirstListItem(`account_email = "${accountEmail}" && status = "open"`)) as any;
        shiftIdForRestore = shift?.id || "";
        shiftSnapshot = shift ? {
            total_cash_sales: shift.total_cash_sales,
            total_card_sales: shift.total_card_sales,
            total_upi_sales: shift.total_upi_sales,
            total_cash_refunds: shift.total_cash_refunds,
            expected_balance: shift.expected_balance,
        } : null;
        check("fixture has a user and an open shift", Boolean(user?.id && shift?.id));

        const saleResult = await pos.createPOSSale({
            channel: "pos",
            items: [{
                id: "swtest-line-1",
                sku: importedSku,
                name: product.name,
                variant: "Default",
                price: 1500,
                quantity: 1,
                gst_rate: 3,
                productId: product.id,
                variantId: variant.id,
            }],
            subtotal: 1500,
            discountPercent: 0,
            discountAmount: 0,
            loyaltyDiscount: 0,
            total: 1500,
            paymentMethod: "cash",
            cashTendered: 1500,
            changeGiven: 0,
            shiftId: shift.id,
            userId: user.id,
            transactionId: PREFIX + "-TXN",
        }) as any;
        track("sales", saleResult.saleId);
        track("invoices", saleResult.invoiceId);
        saleId = saleResult.saleId || "";
        invoiceId = saleResult.invoiceId || "";
        check("POS sale and invoice are created", Boolean(saleResult.saleId && saleResult.invoiceId));

        const afterSale = (await pb.collection("product_variants").getOne(variant.id)) as any;
        check("POS sale decremented variant stock to 2", Number(afterSale.stock_level) === 2, String(afterSale.stock_level));
        const invoice = (await pb.collection("invoices").getOne(saleResult.invoiceId)) as any;
        const invoiceTotal = Number(invoice.grand_total ?? invoice.total ?? 0);
        check("invoice grand total matches the sale (₹1500)", Math.abs(invoiceTotal - 1500) <= 0.01, String(invoiceTotal));
        const taxSum = Number(invoice.cgst_amount || 0) + Number(invoice.sgst_amount || 0) + Number(invoice.igst_amount || 0);
        check("invoice tax is consistent (tax > 0 and taxable + tax ≈ total)",
            taxSum > 0 && Math.abs(Number(invoice.taxable_value || 0) + taxSum - invoiceTotal) <= 0.05,
            JSON.stringify({ taxable_value: invoice.taxable_value, cgst: invoice.cgst_amount, sgst: invoice.sgst_amount, igst: invoice.igst_amount, total_tax: invoice.total_tax, grand_total: invoiceTotal, gst_included: invoice.gst_included, tax_type: invoice.tax_type }));

        // ---------- 4. Purchase bill writes header + line + payable ----------
        const vendor = (await pb.collection("vendors").create({
            account_email: accountEmail,
            name: PREFIX + " Vendor",
            phone: "+910000009999",
        })) as any;
        track("vendors", vendor.id);
        const bill = await bills.createPurchaseBill({
            vendor: vendor.id,
            vendor_name: vendor.name,
            bill_date: new Date().toISOString().slice(0, 10),
            items: [{ description: PREFIX + " Purchase Line", hsn_code: "7113", billed_quantity: 2, unit_price: 1000, gst_rate: 3 }],
        }) as any;
        track("purchase_bills", bill.id);
        billId = bill.id || "";
        check("purchase bill total is taxable + 3% GST (₹2060)", Math.abs(Number(bill.grand_total) - 2060) <= 0.01, String(bill.grand_total));
        const billItems = await pb.collection("purchase_bill_items").getList(1, 10, { filter: `purchase_bill = "${bill.id}"` }) as any;
        check("purchase bill has exactly one line item", billItems.totalItems === 1);

        // ---------- 5. Customer write + tenant scoping ----------
        const customer = (await pb.collection("customers").create({
            account_email: accountEmail,
            name: PREFIX + " Customer",
            phone: "+910000009998",
            customer_type: "retail",
            is_active: true,
        })) as any;
        track("customers", customer.id);
        const customerLookup = await pb.collection("customers").getList(1, 5, { filter: `phone = "+910000009998"` }) as any;
        check("customer write is immediately queryable", customerLookup.totalItems === 1);
    } finally {
        // Dependents first: PocketBase has no cascading deletes, so line items
        // and movements must go before their headers or cleanup leaves orphans.
        const delAll = async (collection: string, filter: string) => {
            try {
                const rows = await pb.collection(collection).getFullList({ filter }) as any[];
                for (const row of rows) { try { await pb.collection(collection).delete(row.id); } catch { /* skip */ } }
            } catch { /* collection absent for this schema */ }
        };
        if (saleId) await delAll("sale_items", `sale = "${saleId}"`);
        if (invoiceId) await delAll("invoice_items", `invoice = "${invoiceId}"`);
        if (billId) await delAll("purchase_bill_items", `purchase_bill = "${billId}"`);
        for (const item of created.filter((c) => c.collection === "product_variants")) {
            await delAll("stock_movements", `variant = "${item.id}"`);
            await delAll("channel_stock", `variant = "${item.id}"`);
        }
        for (const item of [...created].reverse()) {
            try { await pb.collection(item.collection).delete(item.id); } catch { /* already gone */ }
        }
        // Restore the fixture shift totals the sale incremented.
        if (shiftIdForRestore && shiftSnapshot) {
            try { await pb.collection("cash_register_shifts").update(shiftIdForRestore, shiftSnapshot); } catch { /* skip */ }
        }
    }

    // Prove the suite leaves no residue in the shared disposable database.
    const residue: string[] = [];
    for (const coll of ["products", "vendors", "customers", "purchase_bills"]) {
        try {
            const rows = await pb.collection(coll).getList(1, 1, { filter: `name ~ "${PREFIX}"` }) as any;
            if (rows.totalItems > 0) residue.push(`${coll}:${rows.totalItems}`);
        } catch { /* collection absent in this schema */ }
    }
    check("cleanup leaves no test residue", residue.length === 0, residue.join(", "));

    console.log(`cross-feature-integrity: ${passed} passed, ${failed} failed`);
    if (failed > 0) process.exit(1);
}

main().catch((err) => {
    console.error("cross-feature-integrity crashed:", err);
    process.exit(1);
});
