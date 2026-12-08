# Billing & Inventory Findings, Gaps & Roadmap (Ponytail Ultra)

Benchmarked against **MyBillHub**, **TallyPrime**, and **KhataOS** from branch `feat/erp-parity-p0-p1`.

---

## 1. Snapshot

Luminila leads MyBillHub and KhataOS on **operational inventory, order-to-cash, POS, pricing, and manufacturing** (P0 + P1 shipped and verified on `feat/erp-parity-p0-p1`: `npm run typecheck` exit 0, 49/49 test suites passing, 69/69 static pages built). Remaining gaps are concentrated in **statutory Indian GST billing automation** (where KhataOS and TallyPrime are stronger) plus a few niche inventory workflows.

---

## 2. Already Shipped (Do Not Rebuild)

- **Multi-Godown & Procurement**: Nested godowns, `location_stocks`, multi-godown GRN splits, Purchase Bills (GRN -> Bill, unbilled GRNs, vendor payments), Debit Notes with stock reversal.
- **Party Ledgers & Collections**: Dynamic customer/vendor financial ledgers, bill-wise ageing (`0-30 / 31-60 / 61-90 / 90+`), printable PDF statements, WhatsApp due reminders, persisted `upi_id` QR on invoice templates.
- **Order-to-Cash Pipeline**: Quotations/Estimates -> Proforma (`PI/`) -> Sales Order -> Delivery Challan -> Tax Invoice 1-tap conversions + Unbilled Challans filter.
- **Pricing & UoM**: Compound/Alternate UoM, Actual vs. Billed Qty (Free/Scheme qty), Customer Price Levels, effective-dated Qty-Slab Price Lists, Channel Pricing Rules.
- **Manufacturing & Valuation**: Reusable BOM templates, atomic stock-linked Manufacturing Runs, Principal <-> Karigar Job-Work WIP Ledger, FIFO/LIFO/Last-Purchase/Standard stock valuation, `stock_cost_layers`, Landed Cost allocation.
- **Compliance & Accounting Reports**: GSTR-1, GSTR-3B & internal GSTR-2B summary, Daybook, Profit & Loss, TallyPrime XML Export (Vouchers & Stock Masters).
- **Inventory Control & Retail POS**: Opt-in Lot/Plating-Batch (FEFO) & Serial/HUID tracking, Bulk Physical Stock Voucher & Tray Cycle Count, upgraded Reorder Formula (`Closing + Pending PO - Pending SO`, MOQ, Lead Time), 360° Stock Query (`Alt+Q`), POS counter, barcode scanning/labels, virtual bundles, scan-verified Packing Station, GMROI/Turnover/Dead-Stock analytics.

---

## 3. Remaining Gaps (Billing & Inventory Only)

| Gap | Benchmark Source | Current Luminila State | Business Impact |
|---|---|---|---|
| **GSTR-2B Portal JSON Upload & Auto-Reconcile** | KhataOS, TallyPrime | Internal `purchase_bills` ITC summary only; no GSTN JSON upload or invoice matching | High — prevents missed/mismatched supplier ITC at filing |
| **RCM Self-Invoices (`SI/FY/n`, Rule 47A), Blocked Credit s.17(5) & Rule 37 (180-day ITC Reversal)** | KhataOS, TallyPrime | `is_reverse_charge` boolean on invoices only; no self-invoice series, s.17(5) tag, or 180-day unpaid alert | High — required for CA-ready GSTR-3B (`3.1(d)`, `4(A)(3)`, `4(B)(1)`, `4(B)(2)`) |
| **India E-Invoice INV-01 v1.1 JSON + IRN/QR Storage** | KhataOS, TallyPrime, MyBillHub | E-Way Bill JSON & UPI QR exist; no INV-01 JSON or IRN/signed QR fields | High if turnover >= ₹5 Cr; zero impact below threshold |
| **Party-Specific Last Rate Memory** | KhataOS, TallyPrime | Price Lists & Qty Slabs resolve rates; no auto-recall of last rate billed/paid to that party | Medium — speeds up repeat B2B billing and purchase entry |
| **Multi-Bill `Against Ref` / `Advance` / `On Account` Settlement** | KhataOS, TallyPrime | Payments link to a single invoice/bill ID | Medium — needed only when B2B parties remit lump sums across multiple bills |
| **Standalone Stock Journal (Consume -> Produce/Repack) + Decimal Qty** | KhataOS, TallyPrime | Formal BOM manufacturing + transfers exist; quantities are integer-oriented outside weight fields | Medium — needed only for ad-hoc repacking or fractional UoM (`kg`/`g`/`m`) |
| **Tally XML Import** | KhataOS | TallyPrime XML Export only | Low-Medium — only matters when onboarding Tally merchants |
| **Native Bulk Period PDF Export & Live Invoice Designer** | KhataOS, MyBillHub | Browser `window.print()` with fixed template options | Low — browser print-to-PDF works for normal volume |
| **GSTR-9 Annual Return Prep** | KhataOS, TallyPrime | GSTR-1, GSTR-3B, internal GSTR-2B only | Low — annual CA task covered by monthly returns + Tally XML export |
| **Immutable Hash-Chained Audit Log & Cancel-Without-Delete** | KhataOS, TallyPrime | `cancelled` status exists on invoices; no cryptographic/append-only audit enforcement | Low — enforceable via PocketBase rules without hash chains |

---

## 4. Recommended Path Forward (Ponytail Ultra)

### Wave 1 — Build Next (Highest ROI, Smallest Diff, Zero New Dependencies)

1. **GSTR-2B Portal JSON Auto-Reconcile**: Add a client-side GSTN GSTR-2B/2A JSON parser (`b2b`, `b2ba`, `cdnr`, `cdnra`) and normalized invoice-number matcher (`INV/001` = `inv-1`, ₹1 tolerance) against `purchase_bills` inside `src/lib/accounting-reports.ts` and `src/app/reports/accounting/page.tsx`.
2. **RCM Self-Invoice (`SI/FY/n`), Blocked Credit s.17(5) & Rule 37 (180-Day Unpaid Alert)**: Add lightweight RCM / Blocked ITC flags on `purchase_bills` and surface `3.1(d)`, `4(A)(3)`, `4(B)(1)`, `4(B)(2)`, and >180-day unpaid vendor bills directly in the existing GSTR-3B tab.
3. **Party Last-Rate Memory**: Add a small read helper querying the last unit rate for `(party, product)` when adding lines in invoice and purchase bill creation — zero schema change.

### Wave 2 — Build Only When Triggered (Explicit Gate Criteria)

- **India E-Invoice INV-01 JSON + IRN/QR**: *Gate* = B2B turnover approaches ₹5 Cr. Start with offline INV-01 v1.1 JSON export; skip live IRP API connector until required.
- **Multi-Bill `Against Ref` Settlement**: *Gate* = B2B accounts regularly send lump-sum payments spanning multiple open invoices/bills.
- **Standalone Stock Journal + Decimal Qty**: *Gate* = Selling/producing fractional-unit items (`g`/`ct`/`m`) or frequent ad-hoc repacking outside BOMs.
- **Tally XML Import**: *Gate* = Onboarding existing Tally merchants migrating historical masters and opening stock.

### Skip / Push Back (YAGNI — Do Not Build)

- **Live Visual Invoice Designer**: Existing templates in `src/components/invoices/InvoiceTemplateRenderer.tsx` + settings cover 95% of needs; a drag-and-drop designer adds high maintenance for low return.
- **GSTR-9 Annual Return Screen**: Filed once a year by CAs; accurate GSTR-1/3B/2B plus Tally XML export already covers it.
- **Native Server/Headless PDF Engine**: Browser print-to-PDF already works; revisit only if monthly bulk CA PDF bundling becomes a recurring bottleneck.
- **Cryptographic Hash-Chained Audit Trail & Full Double-Entry Rewrite**: Over-engineered for PocketBase; enforce non-deletable posted invoices (`cancelled` status only) and rely on Tally XML export for statutory books.

---

## 5. Quick Implementation Map (Wave 1 Only)

| Wave 1 Item | Primary Logic File | UI / Entry File(s) |
|---|---|---|
| **GSTR-2B JSON Auto-Reconcile** | `src/lib/accounting-reports.ts` | `src/app/reports/accounting/page.tsx` |
| **RCM Self-Invoice, s.17(5) & Rule 37** | `src/lib/accounting-reports.ts`, `src/lib/purchase-bills.ts` | `src/app/purchase/bills/page.tsx`, `src/app/reports/accounting/page.tsx` |
| **Party Last-Rate Memory** | `src/lib/uom-pricing.ts` (or local query helper) | `src/app/invoices/create/page.tsx`, `src/app/purchase/bills/page.tsx` |
