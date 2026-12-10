/**
 * Inventory import ↔ template parity.
 *
 * The Excel template is the contract operators fill in, so the generator and the
 * parser must agree: the four required columns are enforced (Name, Category,
 * Selling Price, Stock), the optional quick-add attributes round-trip, and a
 * missing category is rejected.
 */
import { generateInventoryImportTemplateWorkbook, parseInventoryImportFile } from "../lib/excel-import";

let passed = 0;
let failed = 0;
function check(name: string, condition: boolean) {
    if (condition) { passed++; console.log(`  PASS  ${name}`); }
    else { failed++; console.error(`  FAIL  ${name}`); }
}

async function main() {
    const wb = await generateInventoryImportTemplateWorkbook();
    const sheet = wb.getWorksheet("Products");
    if (!sheet) throw new Error("Template is missing the Products sheet");

    const headers = (sheet.getRow(1).values as unknown[]).map((v) => String(v || ""));
    check("template marks Product Name required", headers.some((h) => h.includes("Product Name *")));
    check("template marks Category required", headers.some((h) => h.includes("Category *")));
    check("template marks Selling Price required", headers.some((h) => h.includes("Selling Price") && h.includes("*")));
    check("template marks Stock required", headers.some((h) => h.includes("Stock Quantity *")));
    check("template carries quick-add optional columns", ["Craft / Style", "Plating", "Occasion", "Base Metal", "Image URL"].every((h) => headers.some((v) => v === h)));

    sheet.addRow({
        name: "Parity Ring",
        category: "Rings",
        base_price: 1200,
        stock: 2,
        craft: "Temple",
        plating: "1 Gram Gold",
        occasion: "Bridal",
        base_metal: "Brass",
        image_url: "https://example.com/parity.jpg",
    });
    sheet.addRow({ name: "No Category Ring", category: "", base_price: 900, stock: 1 });

    const parsed = await parseInventoryImportFile(Buffer.from(await wb.xlsx.writeBuffer()), "parity.xlsx");
    check("valid row parses", parsed.validRows.length === 1);
    check("category-less row is rejected", parsed.invalidRows.length === 1);
    check("rejection names Category", (parsed.invalidRows[0]?.errors || []).some((e) => /Category is required/i.test(e)));

    const row = parsed.validRows[0];
    check("optional craft round-trips", row?.craft === "Temple");
    check("optional plating round-trips", row?.plating === "1 Gram Gold");
    check("optional occasion round-trips", row?.occasion === "Bridal");
    check("optional base metal round-trips", row?.base_metal === "Brass");
    check("optional image URL round-trips", row?.image_url === "https://example.com/parity.jpg");
    check("required selling price round-trips", row?.base_price === 1200);
    check("required stock round-trips", row?.stock === 2);

    console.log(`inventory-import-parity: ${passed} passed, ${failed} failed`);
    if (failed > 0) process.exit(1);
}

main().catch((err) => {
    console.error("inventory-import-parity failed:", err);
    process.exit(1);
});
