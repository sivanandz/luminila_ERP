# Fresh Full-Codebase Debug Audit — 2026-11-23

**Method:** `debug-like-expert` (fresh source + live migrated SQLite `_collections` schema + test execution; zero reliance on prior reports) in `/ponytail ultra` mode (verified root causes only, crisp fixes, dead-code/bloat callouts).
**Coverage:** All 8 feature slices (100% of ERP, PocketBase migrations, Storefront, WPPConnect sidecar, AI harness, Tauri shell, scripts).

---

## 0. Baseline Checks (Executed Live)

| Check | Result |
|---|---|
| `npm run typecheck` (ERP) | ✅ pass (0 errors) |
| `npx tsc --noEmit` (Storefront) | ✅ pass (0 errors) |
| `npm run lint` | ✅ pass (0 errors) |
| `node --check wppconnect-sidecar/server.js` | ✅ pass |
| `npm test` (29 wired suites) | ✅ pass (live-PB tests skipped: PB returned 501) |
| `npm run test:ai` (`test-ai-harness.ts`) | ❌ **fails** at L243: expects `Bearer sk-test-secret-12345`, fixture L59 is `test-provider-key` |
| `test-ai-harness-integration.ts` | ❌ **fails**: `net-guard.ts` blocks `127.0.0.1` loopback test server (see AI-5) |
| `test-ai-harness-review.ts` | ❌ **6/68 fail**: stale PB mocks (`getOne`/`getList`), changed error regex, missing `AI_SECRET_KEY` |
| `test-jewelry-engine.ts` (unwired) | ❌ **fails** at L90: making charges moved to **net** weight (`ENG-7`), test still expects gross (`6525`) |
| Fresh `pocketbase.exe migrate up` (132 migrations) | ✅ applies cleanly; final SQLite `_collections` dumped & diffed against every query in `src/` |

> **Test gap:** 17 standalone `src/scripts/test-*.ts` files are not in `npm test` (which hid the `test-jewelry-engine.ts` regression).

---

## 1. Systemic Cross-Cutting Root Causes (Fix Once, Heal Dozens of Bugs)

### SYS-1 [CRITICAL] `account_email` Sent in `.update()` Payloads Breaks 13 Services Under PB Tenant Hardening
`1793003100_tenant_update_guards_and_otp_seal.js` froze `account_email` on update (`@request.body.account_email:isset = false`), causing PocketBase to return **404** whenever a non-superuser `.update()` body contains `account_email`:
- **Backup restore aborts on 1st existing row:** `src/lib/backup.ts:345,370`
- **Offline queue recovered updates dead-letter:** `src/lib/offline-queue.ts:200-206`
- **Cheques & Karigar jobs fail after 1st record:** `src/lib/cheque-register.ts:121-124`, `src/lib/manufacturing-jobs.ts:193-196`
- **Loyalty settings updates fail:** `src/lib/loyalty.ts:166,174-176`
- **WhatsApp bind/unbind silently fail in PB:** `src/lib/whatsapp-binding.ts:124-128,171-175`
- **Sales channels, SKU taxonomy, Quick Add memory, Inventory locations fail:** `src/lib/channel-pricing.ts:191-195`, `src/lib/sku-generator.ts:519-523`, `src/lib/quick-add-memory.ts:243-250`, `src/lib/multi-location.ts:273-274`
- **Legacy settings & vendor updates & analytics snapshots fail:** `src/lib/settings.ts:264-300`, `src/lib/vendors.ts:155`, `src/lib/analytics-v2/snapshots.ts:182`
- **Minimal Fix:** Strip `account_email` from every `.update()` payload across all 13 files (or strip it for non-superuser `PATCH` in `pb.beforeSend` in `src/lib/pocketbase.ts:250`).

### SYS-2 [CRITICAL] PocketBase Schema & Rule Defects (Verified in Migrated SQLite `_collections`)
1. **Cross-tenant Admin DELETE bypass (`1793003200_rbac_data_plane_delete_guards.js:11-22`):** `customers.deleteRule`, `invoices.deleteRule`, and `sales_orders.deleteRule` omit `TENANT_MEMBER` on the Admin `||` branch. **Any Tenant B Admin can delete any Tenant A customer, invoice, or sales order.**
2. **Global `is_system=true` Admin role minting (`roles` rules):** `roles.createRule` omits `@request.body.is_system = false` and allows `@request.body.account_email:isset = false`; `roles.updateRule` checks existing `is_system = false` instead of `@request.body.is_system:isset = false`. All PB Admin rules check `role.name ?= "Admin"` without `role.is_system ?= true` or tenant scoping on `user_roles:auth.account_email`.
3. **`user_roles.createRule` lacks target `user`/`role` tenant checks:** Tenant A Admin can attach roles to Tenant B user IDs or assign Tenant B custom roles (`src/lib/rbac.ts:389-412` also omits checks).
4. **Secret rows readable/writable by Viewers/Staff in `store_settings` (`1795000000_gateway_secrets_rbac.js`):**
   - `listRule`/`viewRule` expose `gateway_secrets` and `eway_bill` to every tenant member (plaintext when `TENANT_REGISTRY_KEY` unset).
   - `NOT_PRIVILEGED` omits `key != "eway_bill"`, `key != "whatsapp_binding"`, and `key != "store_config"`; `updateRule` checks existing row fields instead of `@request.body.key`/`@request.body.category`, letting any Viewer hijack privileged keys via create-then-PATCH.
5. **15 collections lack `created`/`updated` autodate columns:** `broadcast_messages, cash_registers, catalog_sync_logs, cheques, consent_events, inventory_locations, inventory_transfers, label_print_queue, manufacturing_jobs, payment_links, shipments, whatsapp_campaigns, whatsapp_chats, whatsapp_messages, whatsapp_opt_outs`. Breaks `payment-reconciliation.ts:369`, `whatsapp-broadcast.ts:494`, `campaign-attribution.ts:104`, `multi-location.ts:461`, `whatsapp-crm.ts:1059` (all 400).
6. **9 collections have global (non-tenant) UNIQUE indexes:** `invoices (invoice_number)`, `sales_orders (order_number)`, `delivery_challans`, `credit_notes`, `purchase_orders`, `expenses`, `whatsapp_opt_outs (phone)`, `whatsapp_chats (chat_id)`, `whatsapp_messages (message_id)`. Multi-tenant sequence counters (`sequence-generator.ts:77`) and cross-tenant customer STOP opt-outs collide permanently (`createWithUniqueRetry:270` also retries the exact same colliding number).
7. **`consent_events.createRule` is mathematically unsatisfiable:** Requires BOTH `account_email = @request.auth.email` AND `@request.body.account_email:isset = false` -> **100% 403** for all non-superusers (`consent-ledger.ts:68-80`).
8. **`broadcast_messages.status` enum missing `"sending"`:** Only allows `["queued","sent","failed","skipped"]`; `claimQueuedMessage` (`whatsapp-broadcast.ts:432`) ALWAYS 400s -> **100% of broadcast queue messages are silently skipped.**
9. **`required: true` on numeric money fields rejects `₹0`:** `sales.total/subtotal`, `sales_orders.total` reject 100%-discounted/loyalty-paid ₹0 orders with 400.
10. **Viewer write bypass on transactional collections:** `sales, sale_items, invoices, invoice_items, invoice_payments, discounts, cash_register_shifts, cash_drawer_operations, delivery_challans, shipments, order_packing, payment_links, stock_movements, product_variants, activity_logs` only check tenant membership, not role capabilities (a Viewer token can edit stock, create 100% coupons, or delete audit logs/shifts directly via PB REST).
11. **`products.image_data` has `max: 0` (PB default 5,000 chars):** Compressed WebP photos (30k–150k chars) fail PB validation.
12. **Non-existent `expand` relations:** `invoice.ts:1254` (`sales` expand `variant`), `pos-sales.ts:504` (`cash_register_shifts` expand `customer`), `rbac.ts:330` & `whatsapp-binding.ts:308` (`users` expand `role`), `orders.ts:523` (`sales_orders` expand `product`), `customers.ts:286` (`sale_items(sale)` instead of `sale_items_via_sale`).

### SYS-3 [HIGH] ISO `'T'` vs PocketBase Space `' '` Date Filter Bug Across 10+ Call Sites
PocketBase stores `date`/`autodate` strings with a space (`YYYY-MM-DD HH:MM:SS.SSSZ`, `0x20 < 'T' 0x54`). Passing raw `.toISOString()` breaks every same-day boundary query:
- **Flash Drop holds expire in 0s / oversell:** `src/app/api/storefront/flash-drop/route.ts:218-276`, `src/lib/whatsapp-flash-drops.ts:218` (`expires_at <= nowIso` is TRUE immediately on same UTC day; `liveHoldCount` returns 0!).
- **WhatsApp 150/day anti-ban quota bypassed & future broadcasts fire early:** `src/lib/whatsapp-broadcast.ts:245,494,507`.
- **Today's POS summary & shift miss same-day sales (IST 05:30–24:00):** `src/lib/pos-sales.ts:543`, `src/lib/register.ts:627`.
- **Activity, CRM, Customers & AI rolling windows drop boundary day:** `src/lib/activity.ts:266,270`, `src/lib/customers.ts:448`, `src/lib/crm-lifecycle-triggers.ts:181,274,354`, `src/lib/ai/tools/pb-util.ts:54`.
- **Minimal Fix:** Route every PB date bound through `pbBound()` (`src/lib/analytics-v2/range.ts`).

### SYS-4 [CRITICAL] Rate Limiter Completely Disabled by Default (`Math.random()` Key)
`src/lib/rate-limit.ts:159` returns a random key per request whenever `TRUST_PROXY_HEADERS` / `TRUSTED_PROXY_HOPS` are unset (default). **Every rate limiter (`send-otp`, `tracking/st-courier`, `system/tenant-db`, `flash-drop`, `storefront/order`) is a no-op.** Also blindly trusts spoofable `cf-connecting-ip` when proxy mode is on, and `verify-otp` has no rate limit at all.

---

## 2. Auth, Tenancy, Secrets, Backup & Settings (Slice 1)

- **SEC-1 [CRITICAL] `WPPCONNECT_SECRET` injected into every unauthenticated page** — `src/app/layout.tsx:37-40,72-74`: Renders `window.__WPPCONNECT_SECRET__` on `/login`, `/checkout`, `/tracking`. Paired with `scripts/tunnel.js` (`--all`), any internet visitor can hijack WhatsApp. *Fix:* Proxy sidecar calls server-side or fetch token from an authenticated API only.
- **SEC-2 [CRITICAL] `next.config.ts` CSP blocks Razorpay Checkout on `/checkout/whatsapp`** — `next.config.ts:76-88` vs `src/app/checkout/whatsapp/page.tsx:84`: `script-src 'self' 'unsafe-inline'` blocks `https://checkout.razorpay.com/v1/checkout.js` and `frame-src` falls back to `'self'`, breaking online WhatsApp Express Checkout in browsers. *Fix:* Allow `https://checkout.razorpay.com` in `script-src` and `https://api.razorpay.com` / `https://checkout.razorpay.com` in `frame-src`.
- **SEC-3 [HIGH] Unredacted nested JSON secrets in Database Snapshot export** — `src/lib/database-snapshot.ts:64-81`: `redactSettingsRow` skips non-string fields (`typeof value !== 'string'`), exporting `store_settings.value` JSON objects (gateway secrets, E-Way credentials) in plaintext. *Fix:* Recurse into nested objects/arrays when redacting.
- **SEC-4 [HIGH] `/api/settings/secrets` POST broken in multi-account mode & stores plaintext without key** — `src/app/api/settings/secrets/route.ts:28-32,131`: `POST` passes `hintEmail = undefined` to `authenticateOperator` (401 for non-primary tenants), and silently saves plaintext secrets if `TENANT_REGISTRY_KEY` is unset. *Fix:* Pass `body.accountEmail` hint and fail closed (503) without key (matching `eway/route.ts:176`).
- **SEC-5 [HIGH] `resetPocketBaseClientState` never clears `PB_CUSTOM_URL_<tenant>` on logout** — `src/lib/pocketbase.ts:405-408`: Removes `TENANT_HINT_KEY` on L405 *before* `tenantScopedUrlKey()` reads it on L406. *Fix:* Compute `scopedKey` before removing `TENANT_HINT_KEY`.
- **SEC-6 [HIGH] `api-auth.ts` RBAC & single-mode/superuser mismatches** — `src/lib/api-auth.ts:100-110,157,182`: (a) `roleGrantsCapability` skips `is_system` & tenant checks on `"Admin"` role (custom role escalation); (b) `authenticateOperator` never checks `isSingleAccountMode()` (mismatched scope when `users.account_email` empty); (c) rejects `_superusers` with 403 when `hintEmail !== superuser.email`.
- **SEC-7 [HIGH] `resolveTenantDatabase()` spawns duplicate PB processes on same SQLite `data.db`** — `src/lib/tenant-db-manager.ts:565-608`: Disk-adopted tenants aren't persisted when `activate: false`, allocating new ports on every request (SQLite corruption/lock). Also L502 writes stale `registry` instead of `latestRegistry`, and `isPortOccupied()` (L200) misses non-HTTP TCP listeners.
- **SEC-8 [HIGH] `setUserRoles()` self-lockout & no last-admin guard** — `src/lib/rbac.ts:274-314`: Deletes all `user_roles` before creating new ones; Admin editing own roles strips own Admin permission mid-operation (403 lockout). *Fix:* Create added roles first, then delete removed roles; enforce last-active-admin guard.
- **SEC-9 [HIGH] `activity_logs` editable/deletable, `logExport()` always 400s, diffs dropped** — `src/lib/activity.ts:178-228`: `entity_id` is required in PB (`logExport` sends `""` -> 400); `old_values`/`new_values` columns don't exist (silently dropped); PB rules allow any user to edit/delete audit logs.
- **SEC-10 [HIGH] SVG XSS in `LogoUpload.tsx` + 1MB data URL in `localStorage`** — `src/components/settings/LogoUpload.tsx:24-42`: Accepts `image/svg+xml` up to 1MB raw (~1.33MB base64). *Fix:* Raster-only allowlist (`png/jpeg/webp`) + size cap.
- **SEC-11 [HIGH] `SettingsPage` Category `<SelectItem value="">` breaks clearing parent (throws in Radix)** — `src/app/settings/page.tsx:1884-1899`. Also fires privileged fetches before permission check, always POSTs `{}` to `/api/settings/secrets` (L431), uses `user.email` instead of `accountScopeEmail()` for WhatsApp push (L371), and exports snapshots via 2MB-limited `data:` URI (L152).
- **SEC-12 [MEDIUM] `AuthContext` logs out offline users on reload & races `login()`** — `src/contexts/AuthContext.tsx:86-113,135-173`: L107 clears auth on `ClientResponseError` with `status === 0` (offline); `onChange` fires before `is_active` check.
- **SEC-13 [MEDIUM] `/activity` missing `<ProtectedRoute>`** — `src/app/activity/page.tsx:87`.
- **SEC-14 [MEDIUM] `backup.ts` omits 15+ newer collections** — `src/lib/backup.ts:63-96`: Backs up `credit_notes` without `credit_note_items`, `purchase_orders` without `goods_received_notes`/`grn_items`, and omits `order_packing`, `manufacturing_jobs`, `cheques`, `inventory_locations`, `shipments`, `store_settings`, etc.
- **SEC-15 [MEDIUM] `/api/system/tenant-db` enumerates registered tenant emails/ports** — `src/app/api/system/tenant-db/route.ts:90-96` (+ L164-198 is unreachable dead code).
- **SEC-16 [MEDIUM] `SalesChannelsSettings.tsx` drops `discountPreset`** — `src/components/settings/SalesChannelsSettings.tsx:63,100,131,155`.

---

## 3. Inventory, Products, SKUs, Bundles, Cycle Count, Labels & Catalog (Slice 2)

- **INV-1 [CRITICAL] Stored XSS via inline SVG + open redirect in `/api/catalog/image`** — `src/app/api/catalog/image/route.ts:53-72`, `src/lib/quick-product.ts:137`: Preserves `image/svg+xml` and serves it inline on the app origin without sandbox CSP; redirects to any `http*` `image_url`. *Fix:* Raster MIME allowlist + `CSP: default-src 'none'; sandbox` + `nosniff`.
- **INV-2 [HIGH] Stock Transfers 100% broken in PocketBase** — `src/lib/multi-location.ts:459-469,533-565`: Sends client-generated `id: "trf_..."` (violates PB 15-char `^[a-z0-9]+$` ID rule -> 400) and lists with `sort: "-created"` (missing autodate -> 400, silently falls back to localStorage).
- **INV-3 [HIGH] "Download Excel Template" always returns 401** — `src/app/inventory/page.tsx:1464`, `src/components/inventory/BulkInventoryImportModal.tsx:150-152`, `src/app/api/inventory/template/route.ts:18`: Uses `window.location.assign`/`window.open` without Bearer token against an authenticated route. *Fix:* `fetch` with Bearer header -> Blob download.
- **INV-4 [HIGH] Staff accounts see empty inventory & fail Meta Catalog batch** — `src/lib/products.ts:131-133`, `src/app/api/catalog/batch/route.ts:52-54,104-108`: Uses `model.email` instead of `accountScopeEmail()` / `record.account_email || record.email`.
- **INV-5 [HIGH] Tenant email PII leak & CSV formula injection in `/api/catalog/feed`** — `src/app/api/catalog/feed/route.ts:145-148,160-199`: Exposes raw `account_email` in public `image_link` (instead of `buildCatalogTenantToken`) and doesn't neutralize `=+-@` formula prefixes.
- **INV-6 [HIGH] Multi-variant edit overwrites concurrent POS stock sales (lost-update race)** — `src/app/inventory/page.tsx:800-833`: Writes absolute `stock_level` instead of atomic `updateStock(ev.id, delta)`, and emits a spurious warning toast due to missing `else`.
- **INV-7 [HIGH] Meta Catalog batch `DELETE` filters `is_active = true`** — `src/app/api/catalog/batch/route.ts:128-142,168`: Deactivated products return 0 rows and stay live on Meta/WhatsApp Catalog.
- **INV-8 [MEDIUM] Cycle Count misplaced items silently skipped + multi-variant stock corruption** — `src/components/inventory/TrayCycleCountModal.tsx:84,144,390`, `src/lib/cycle-count.ts:294`: Default `"move_to_tray"` is UI-only (`undefined` in payload -> 0 items moved); applies whole-product variance to variant 0.
- **INV-9 [MEDIUM] `catalog_sync_logs.status` rejects `"partial"` (400)** — `src/lib/catalog-sync.ts:171` vs `schema_dump.json:2540`: Partial syncs fail PB validation and get overwritten as `"failed"`.
- **INV-10 [MEDIUM] Location filter compares `location.name` vs stored `location.code`** — `src/app/inventory/page.tsx:1153,1340-1345`.
- **INV-11 [MEDIUM] Quick Add series SKU uses stale preview sequence (duplicate SKU race)** — `src/components/inventory/QuickAddProductDialog.tsx:279-291,481-485`.
- **INV-12 [MEDIUM] Multi-location stock is `localStorage`-only, unscoped `deleteInventoryLocation` & `activity_logs`** — `src/lib/multi-location.ts:207-213,426-440`.
- **INV-13 [MEDIUM] Reverse image matcher dead (`products.image_hash` missing from PB schema)** — `src/lib/image-matcher.ts:117,155`.
- **INV-14 [MEDIUM] Bundle composer mutates state in place, ignores `product_id` stock fallback, allows self-inclusion, doesn't sum duplicate components** — `src/components/inventory/BundleComposerSection.tsx:43-64,162`, `src/lib/bundles.ts:49-59`.
- **INV-15 [MEDIUM] Unscoped `quick-add-memory` fallback, unsanitized PB filters, & `item-cost.ts` misses `po` relation** — `src/lib/quick-add-memory.ts:237,291`, `src/lib/products.ts:241,271`, `src/lib/stock-ledger.ts:75`, `src/lib/excel-import.ts:337,365`, `src/lib/item-cost.ts:98,114`.

---

## 4. POS, Cash Register, Orders, Packing, Shipments, Challans & Gateways (Slice 3)

- **POS-1 [CRITICAL] Path traversal & arbitrary gateway account read in `/api/pos/payment`** — `src/app/api/pos/payment/route.ts:68-116`, `src/lib/razorpay.ts:422`, `src/lib/phonepe.ts:318`: Raw `paymentLinkId` (`../payments`) and `transactionId` concatenated into gateway URLs; tenant check fails open (Razorpay) or is absent (PhonePe).
- **POS-2 [CRITICAL] Stored XSS in POS Z-Report printing (admin JWT theft)** — `src/app/pos/page.tsx:664-697`, `src/lib/mobile-printer.ts:43-94`: Unescaped `store_name` and `variance_notes` written into unsandboxed same-origin iframe.
- **POS-3 [CRITICAL] Razorpay `payment.captured` webhook fails to resolve gateway orders & mis-maps 4xx to 503** — `src/lib/razorpay-webhook-handler.ts:573-589,538,687`, `src/app/api/webhooks/razorpay/route.ts:5-21`: Queries unauthenticated module-global `pb` before `createTenantClient` -> returns 409 permanently while customer is charged.
- **POS-4 [CRITICAL] Razorpay settlement confirms/invoices/awards loyalty on expired flash-drop holds & double-awards on retry** — `src/lib/razorpay-webhook-handler.ts:99,182-482`, `src/lib/loyalty.ts:423-477`: Mutates order before checking hold expiry; `earnPoints` lacks `reference_id` idempotency; `STOCK_REVIEW_MARKER` is never cleared.
- **POS-5 [CRITICAL] Payment-link polling reconciler 100% broken** — `src/lib/payment-reconciliation.ts:288-291,367-371`: `sort: '-created'` fails 400 (`payment_links` has no `created`), and `settleLinkedOrder` omits `client: pb`, creating an unauthenticated browser client.
- **POS-6 [CRITICAL] Server webhook invoice stamps `account_email: "default"` & uses global `pb` for stock** — `src/lib/invoice.ts:302,339,576,599,663`, `src/lib/orders.ts:482-498`.
- **POS-7 [HIGH] POS imports wrong `getStoreSettings` (camelCase vs snake_case)** — `src/app/pos/page.tsx:99,675,1274`: Blank store details on receipts/Z-reports and **inter-state IGST is always `false`**.
- **POS-8 [HIGH] POS GST `0 ?? hsn` shows ₹0 GST while invoice charges 3%/18% + HSN mismatch** — `src/app/pos/page.tsx:1263-1271`, `src/lib/invoice.ts:1291-1311`.
- **POS-9 [HIGH] `openShift` omits `expected_balance` (Z-report short by opening float)** — `src/lib/register.ts:100-115`.
- **POS-10 [HIGH] POS multi-location double-deduction on variant's first sale** — `src/lib/pos-sales.ts:323-357`, `src/lib/multi-location.ts:390-426`.
- **POS-11 [HIGH] POS checkout idempotency & loyalty races** — `src/app/pos/page.tsx:1094-1111,1291,1308-1321,1658-1706`: `clearCart()` doesn't reset `checkoutTxnIdRef` (next customer's sale deduped away); retried sale double-redeems/earns points; async `loyaltyDiscount` race; wrong `pointsToEarn` base.
- **POS-12 [HIGH] Order lifecycle bugs (`convertEstimateToOrder`, `splitOrderForBackorder`, `cancelSalesOrder`, `settleCodOrder`)** — `src/lib/orders.ts:258,438,983,1055,1157-1391`, `src/lib/shipments.ts:18,47,359-455`, `src/app/orders/detail/page.tsx:181,613,724`:
  - `convertEstimateToOrder` double-deducts already-confirmed orders.
  - `splitOrderForBackorder` drops payment/tax/source metadata & header coupons, has no rollback.
  - `cancelSalesOrder` claws back loyalty at 1× when earned at up to 2× (infinite loyalty farming), never reverses coupons, skips shipment guard on `confirmed` orders.
  - `settleCodOrder` regresses `invoiced` -> `delivered` & leaves invoice unpaid; `shipments.shipping_status` rejects `'returned'`/`'pending'` (400); UI prints `"PREPAID — DO NOT COLLECT CASH"` on `cash_on_delivery` labels.
- **POS-13 [HIGH] Packing, Manifest & ST Courier bugs** — `src/lib/packing.ts:163-178,223-229`, `src/components/packing/RapidManifestPanel.tsx:46-155`, `src/lib/logistics-engine.ts:150-188`, `src/components/orders/BarcodeScanDispatchModal.tsx:182,265-288`:
  - Virtual bundles have `variant_id: ''` (unscannable); duplicate variant lines block line 2.
  - `RapidManifestPanel` dispatches unpacked orders, sends relative WhatsApp tracking URL, drops `codAmount`.
  - Browser calls `stcourier.com` directly (blocked by CORS); `BarcodeScanDispatchModal` sends duplicate WhatsApp alerts; `/api/tracking/st-courier` caches failed lookups as HTTP 200.
- **POS-14 [HIGH] Delivery Challan EWB always throws, consignee select corrupts multi-qty totals, `delivered_at` column missing** — `src/app/challan/detail/page.tsx:96-109`, `src/app/challan/create/page.tsx:156,173,692`, `src/lib/challan.ts:212-309,494,540-600`.
- **POS-15 [HIGH] Discount bypasses** — `src/lib/discounts.ts:333-443,477,505`: `category`/`product` scopes unenforced; walk-ins bypass `customer_type`; `max_uses` ignored; `% > 100` allowed.
- **POS-16 [MEDIUM] Miscellaneous POS/Order/Packing issues** — `settlementLocks` memory leak (`razorpay-webhook-handler.ts:61-71`); wrong `seller_state_code: '27'` fallback (`orders.ts:701`); PhonePe regenerating `orderId` & discarded `transactionId` (`pos/page.tsx:1746,3050`); dead POS WhatsApp receipt widget (`pos/page.tsx:1703,2916`); SKU-based cart merge (`pos/page.tsx:984`); dispatch queue capped at 30 (`orders.ts:865`); rapid packing scans race (`packing/page.tsx:319`) & WhatsApp sent before DB commit (`packing/page.tsx:498`).

---

## 5. Invoicing, GST / GSTR-1 / E-Way Bill, Returns & Purchases (Slice 4)

- **INV-GST-1 [CRITICAL] E-Way Bill "Test Connection" leaks decrypted secrets to browser & sends Base64 to NIC** — `src/lib/eway-bill-settings.ts:118-180`, `src/app/api/settings/eway/route.ts:115-128`, `src/lib/eway-bill.ts:268-272`: Calls `GET /api/settings/eway?reveal=1` from browser and POSTs Base64 credentials directly to NIC (fails CORS, violates RSA spec). *Fix:* Remove `reveal=1`; run NIC test server-side with RSA.
- **INV-GST-2 [CRITICAL] Cross-tenant filter precedence bug, filter injection & bare-ID mutations in Purchases/Vendors/Returns** — `src/lib/purchase.ts:729-983,1075,1122,1174,1243-1250,1273,1317-1321`, `src/lib/vendors.ts:190-211`, `src/lib/returns.ts:976-986`:
  - `variant="v1" || variant="v2" && account_email="t"` missing outer parens -> cross-tenant PO/GRN leak.
  - `purchase.ts:1122` `categories` lookup has raw filter injection & no tenant clause.
  - `createGRN`, `linkPOItemToVariant`, `quickCreateInventoryProductForPOItem`, `addVendorProduct` mutate/link bare IDs without verifying tenant ownership; `returns.ts:976` omits tenant filter.
- **INV-GST-3 [HIGH] GSTR-1 statutory compliance failures** — `src/lib/gstr1-report.ts:206-235,322-333`, `src/lib/gstr1-engine.ts:296,333-338,560-582,601-614`: Files soft-deleted (`is_deleted`) invoices and unapproved `'pending'` credit notes; puts unregistered B2CS credit notes in `cdnur` (rejected by GSTN v3.0.4); merges debit notes into Table 13 `doc_num: 4` (Credit Note); fabricates `inum: 'INV-ORIG'`.
- **INV-GST-4 [HIGH] E-Way Bill broken on BOTH NIC API & Offline JSON download** — `src/lib/eway-bill.ts:22,268,430,481,546,596`, `src/app/invoices/detail/page.tsx:269-283`, `src/lib/gst.ts:489-495,537-572`: Unimplemented RSA throws; doubled `/ewayapi/ewayapi/` path; dialog's `ewbToPincode` never passed to `generateEWayBillJSON` -> always throws; omits `totInvValue`/`transactionType`.
- **INV-GST-5 [HIGH] Manual credit notes in `/invoices/create` inflate Revenue & Balance Due** — `src/app/invoices/page.tsx:201-204`, `src/app/invoices/create/page.tsx:485-523`: Sums positive `grand_total` of `invoice_type: 'credit_note'` into revenue/AR and has no original invoice ref fields.
- **INV-GST-6 [HIGH] `processRefund` double-payout race & `processExchange` missing concurrency lock/qty validation** — `src/lib/returns.ts:780-803,890,1253-1360,1418-1545`, `src/app/returns/detail/page.tsx:129,777,833`:
  - Blank refund ref uses deterministic `REFUND-${num}` on both concurrent terminals -> double cash payout & loyalty clawback.
  - `processExchange` has no atomic claim (same credit note can be BOTH refunded and exchanged), accepts negative qty (mints stock!), ignores `parseQcDeduction`, and UI hardcodes 3% preview GST.
  - `CASH_REFUND_OUTSIDE_SHIFT` audit logs omit `account_email` (invisible).
- **INV-GST-7 [HIGH] `createGRN` receives against `cancelled` POs, non-atomic over-receipt cap, blanket PO `0 >= 0`, & `inward_cost` read drift** — `src/lib/purchase.ts:526,655,752-760,836-856,962,1481-1568`.
- **INV-GST-8 [HIGH] Invoice trash/delete leaks stock & orphans payments; `markInvoicePaid` skips ledger; cancelled invoices show Pay/QR UI** — `src/lib/invoice.ts:1180-1224`, `src/app/invoices/detail/page.tsx:457,489`.
- **INV-GST-9 [MEDIUM] Manual invoices bill 0% GST for default `gst_rate=0` + `calculateInvoiceTotals` drops cess** — `src/app/invoices/create/page.tsx:240-242`, `src/lib/invoice.ts:542,1453-1458`.
- **INV-GST-10 [MEDIUM] `InvoiceTemplateRenderer` & `InvoicePrint` bugs** — Drops IGST on retail lines (`L686`), hardcodes HSN `7113` (`L412`) & `3%`/`1.5%` labels, shows already-deducted discount below tax, crashes on invalid dates across 10+ `format(new Date(...))` sites, leaks merchant VPA/amount to `api.qrserver.com` (`invoices/detail/page.tsx:468`), strips legitimate `"main street"`/`"commercial complex"` addresses.
- **INV-GST-11 [MEDIUM] PO create negative inputs, Vendor clear-field impossible (`|| undefined`), `wasStockDeducted` swallows errors, `exchanged` missing from returns filter** — `purchase.ts:325`, `vendors/detail/page.tsx:218`, `returns.ts:396`, `returns/page.tsx:168`.

---

## 6. Dashboard, Analytics v2, Reports, Banking, Cheques, Expenses, Manufacturing & CRM (Slice 5)

- **FIN-1 [CRITICAL] `whatsapp_campaigns` schema completely mismatches `campaign-attribution.ts` (100% broken)** — `schema_dump.json:14776-14894`, `src/lib/campaign-attribution.ts:102-105,163-164,198-200,303-306`: Sorts by missing `created` (400); omits required `name`; sends invalid select `status: "active"`; updates non-existent attribution columns.
- **FIN-2 [CRITICAL] Missing `<ProtectedRoute>` / RBAC guards on 12 financial & CRM routes** — `/reports` (all 5 pages), `/banking` (2 pages), `/cheques`, `/expenses` (2 pages), `/manufacturing`, `/customers/detail` (also allows unguarded manual loyalty point minting).
- **FIN-3 [HIGH] `canActOnCustomerRecord` fails OPEN on empty scope / unowned record** — `src/lib/customer-lookup.ts:314-321`.
- **FIN-4 [HIGH] `redeemPoints(..., db)` ignores `db` when loading loyalty settings; loyalty balance/ledger drift on `recordTransaction` failure; `adjustPoints` silently no-ops for new accounts** — `src/lib/loyalty.ts:358-384,442-466,508-542,568-618`, `src/app/customers/detail/page.tsx:223-224`.
- **FIN-5 [HIGH] Expense bank-ledger drift** — `src/lib/expenses.ts:266-293,316-388`, `src/app/expenses/page.tsx:75-83,272-301`: UI has no bank account selector, and deleting/editing bank-linked expenses never reverses `bank_transactions` or `bank_accounts.current_balance`.
- **FIN-6 [HIGH] Clearing an issued cheque on short balance fails PB `min: 0` constraint + broken UI "Cancel" on `deposited` cheques (and no "Reopen" button)** — `schema_dump.json:1530`, `src/lib/cheque-register.ts:203-237`, `src/app/cheques/page.tsx:389-391`.
- **FIN-7 [HIGH] Manufacturing karigar jobs have ZERO inventory/stock sync** — `src/lib/manufacturing-jobs.ts:264-283` (`executeManufacturingAssembly` in `manufacturing-engine.ts:321` is dead code).
- **FIN-8 [HIGH] Analytics v2 math & isolation bugs:**
  - `aggregateCustomerSplit` (`sales-metrics.ts:274-302`, `load.ts:209`): Drops all 2nd+ order revenue per customer and collapses all anonymous walk-ins into 1 sale.
  - `getSalesAnalytics` (`sales-metrics.ts:408-413`): Computes `kpis.margin` with GST+shipping-inclusive revenue.
  - `getStockReport(db, tenant)` (`reports.ts:457`): Calls `getCategories(false)` on global `pb` (server-side categories degrade to `'Unclassified'`); `load.ts:56` & `turnover.ts:244` omit tenant filter on `categories`.
  - `generateGSTR1JSON` (`reports.ts:651,665,679-688,778,797`): Includes skipped-POS invoices in `gt`/`hsn`, integer-rounds 0.25%/1.5% GST rates, hardcodes `uqc: 'GMS'` for piece counts.
- **FIN-9 [MEDIUM] Secondary Analytics/Reports/CRM/Finance bugs:**
  - `ProfitabilityTab` masks expense DB outages as ₹0 (`expenses.ts:563`, `ProfitabilityTab.tsx:76`); `prevMonthly` omits prior-window refunds (`profitability.ts:193`); `buildChannelTable` drops channels that fell to ₹0 (`sales-metrics.ts:205`); unclamped negative `startUnits`/`startStockValue` (`turnover.ts:353,445`).
  - Dashboard `grossMargin` omits refunds, `getSalesTrend` counts refunds as orders, `getTopProducts` skips header discount allocation (`analytics.ts:161,250,294`).
  - `getSalesReport` omits credit-note GST & swallows DB errors (`reports.ts:243-253`); `reports/stock/page.tsx:67,210` displays/searches raw PB category IDs; CSV formula guard misses leading spaces (`reports.ts:601`).
  - `dispatchCustomRecipientsMessages` skips DPDP consent check (`crm-lifecycle-triggers.ts:362`); `getCustomerOrderHistory` double-counts pending WhatsApp mirrors while `computeRFMAnalysis` drops POS WhatsApp sales (`customers.ts:512`, `crm-rfm.ts:128`); `earnPoints` never upgrades customer loyalty tier (`loyalty.ts:423`); `banking/transactions` hard-capped at 50 rows & hides overdraft errors; `nextJobNumber` duplicates after deletion (`manufacturing-jobs.ts:207`).

---

## 7. WhatsApp Suite & WPPConnect Sidecar (Slice 6)

- **WA-1 [CRITICAL] Cross-tenant Socket.IO event leakage & STOP opt-out poisoning** — `src/app/whatsapp/page.tsx:1527-1693`, `wppconnect-sidecar/server.js:370-392,2767-2779`: Client omits `auth.session` -> joins `ALL_SESSIONS_ROOM` -> receives all tenants' live messages/calls; handlers don't check `payload.session`; Tenant B's `"STOP"` opts out Tenant A's DB; sidecar `reportOptOut` sends a single global `APP_TENANT_EMAIL`.
- **WA-2 [CRITICAL] Cross-tenant & low-privilege bypass of WhatsApp Admin Binding** — `src/lib/whatsapp-binding.ts:124,171,188-289`, `src/components/whatsapp/AdminApprovalModal.tsx:168-195`: `verifyAdminApproval()` never checks that approving admin belongs to current tenant; `store_settings` doesn't protect `key="whatsapp_binding"`; bind mode skips admin check.
- **WA-3 [HIGH] Sidecar Session ID split (`user.id` vs `account_email`) breaks chat actions, catalog sync, event sync & notifications** — `whatsapp/page.tsx:926,2754`, `WhatsAppDrawer.tsx:86`, `WhatsAppCatalogEditorModal.tsx:105` pair `wpp_<userId>`, while `sidecarSessionId()` / `whatsapp-catalog.ts` / `whatsapp-event-sync.ts` / `whatsapp-notifications.ts` hit `wpp_<tenantEmail>` -> `404 Session not connected`.
- **WA-4 [HIGH] Server-side shipping tracking WhatsApp alerts permanently blocked** — `src/lib/whatsapp-notifications.ts:105`: Calls `isWhatsAppOptedOut(phone)` without `db` -> fails closed (`true`) on server.
- **WA-5 [HIGH] SSRF & unbounded OOM fetch in Sidecar image resolution** — `wppconnect-sidecar/server.js:2890-2907`: Fetches arbitrary `http`/`https` URLs (`127.0.0.1`, `169.254.169.254`) with unbounded `arrayBuffer()`.
- **WA-6 [HIGH] Cancelled voice note STILL sent to customer + unawaited `FileReader` attachment upload** — `src/app/whatsapp/page.tsx:2833-2905,2944-3016`: `cancelRecording` stops tracks without clearing `onstop`, triggering upload & send; `handleSendAttachment` strips data-URI prefix & resets busy state before `onload`.
- **WA-7 [HIGH] Deterministic chat order idempotency key permanently blocks repeat orders of same item** — `src/app/whatsapp/page.tsx:1927-1938`, `src/lib/chat-sales.ts:136-143`.
- **WA-8 [HIGH] Catalog order ingestion truncates `message.id` to first 32 chars (mostly JID prefix; empty IDs collapse to `CATALOG-`)** — `src/lib/whatsapp-order-ingestion.ts:107`.
- **WA-9 [MEDIUM] Flash Drop bugs** — `FlashDropModal.tsx:83,147` (`stock_level === 0` defaults to `5` via `0 || 5`; no `canBroadcast` gate); `checkout/whatsapp/page.tsx:314-350` (premature `setProcessingPayment(false)` on non-blocking `checkout.open()`); `flash-drop/route.ts:535-542` (concurrent last-unit mutual cancellation); `whatsapp-flash-drops.ts:199-204` (`belongsToTenant` unconditional empty-owner fallback).
- **WA-10 [MEDIUM] Other WhatsApp bugs** — `handleContextConvertToOrder` omits `customer.state` (breaks GST stores, `page.tsx:2213`); rapid chat-switch race corrupts `chatRecordRef` (`page.tsx:1310-1400`); `initWhatsAppEventSync` subscription leak on fast unmount (`whatsapp-event-sync.ts:1131`); `ProductBroadcastModal` toasts success on 0 deliveries (`L289`); sidecar unhandled rejection on malformed QR + stack trace disclosure (`server.js:634,1028`); vendor ingestion fallback skips `stock_movements` (`whatsapp-crm.ts:950`).

---

## 8. Storefront App, Storefront APIs & Storefront Control CMS (Slice 7)

- **SF-1 [CRITICAL] Concurrent idempotent order submit cancels winning order & writes duplicate line items** — `src/app/api/storefront/order/route.ts:924-1020`: Losing request catches unique violation, rebinds `salesOrder = raced`, falls through into line creation (`2N !== N`), and cancels the winning order.
- **SF-2 [CRITICAL] Customer logged out on every page reload** — `storefront/src/context/CustomerAuthContext.tsx:35-48,61-69` vs `src/lib/customer-token.ts:51-56`: Decodes `split('.')[1]` (HMAC signature, not `[0]` payload) and treats ms `exp` as seconds -> always wipes `localStorage`.
- **SF-3 [CRITICAL] Cross-tenant fallback to `admin@luminila.local` & allowlist bypass in `send-otp`/`verify-otp`** — `src/lib/storefront.ts:77-143`, `send-otp/route.ts:62-73`, `verify-otp/route.ts:45-56,158-163`: Unconfigured tenant or PB error falls back to `DEFAULT_BINDING.boundAdminEmail` and mints valid 30-day tokens for it.
- **SF-4 [CRITICAL] Coupon cap bypass (unlimited Razorpay use), free coupon-burning DoS, & un-disableable `FESTIVE10`/`MYCART49`** — `src/app/api/storefront/order/route.ts:768-809,1117-1172,1210-1224`.
- **SF-5 [HIGH] Concurrent `verifyOtp` race mints multiple tokens & duplicate customers (+50 pts each)** — `src/lib/otp-store.ts:222-292`.
- **SF-6 [HIGH] Duplicate lines / bundle components bypass `assertStockAvailable` + no Razorpay prepare hold + buffer/freeze ignored** — `src/lib/channel-stock.ts:184-310`, `order/route.ts:722-761`.
- **SF-7 [HIGH] Omitting `variantId` bypasses `price_adjustment` + catalog strips `price_adjustment` (UI vs charged price mismatch)** — `order/route.ts:663-695`, `catalog/route.ts:176-186`.
- **SF-8 [HIGH] Single-variant orders without `variantId` 500 when superuser email ≠ tenant email (+ consent mis-attribution)** — `src/lib/channel-orders.ts:495-531`, `src/lib/consent-ledger.ts:48-56`.
- **SF-9 [HIGH] Idempotency key reuse across payment methods corrupts confirmed COD orders & shows fake confirmation on unpaid WhatsApp switch** — `order/route.ts:462-594`, `storefront/src/app/checkout/page.tsx:88-93,295-298`.
- **SF-10 [HIGH] NCR pincodes (`"Haryana (NCR)"`/`"Uttar Pradesh (NCR)"`) & free-text states break checkout with 400** — `storefront/src/lib/shiprocket.ts:36-37`, `src/lib/gst.ts:45-86`.
- **SF-11 [HIGH] Any transient ERP outage wipes every visitor's cart & blanks storefront catalog** — `storefront/src/lib/pocketbase.ts:100-130`, `CartContext.tsx:58-86`, `NtCatalogContext.tsx:47-58`.
- **SF-12 [HIGH] Stored XSS via unsanitized CMS `href` passed to `window.location.assign`** — `NtHeader.tsx:124-152`, `NtFooter.tsx:82-105`.
- **SF-13 [MEDIUM] Confirmation screen shows post-`clearCart()` total (₹99); multi-word Google Fonts `%2B` 400 (`NtSiteShell.tsx:38`); large catalog `OR` filter hits 414 (`catalog/route.ts:154`); live CMS edits never update homepage sections (`page.tsx:151`) & standalone caches never expire; `storefrontStatus`/`enabled` unenforced; deleted customer tokens stay valid + no account/delete UI; Razorpay `amount * 100` unrounded.**

---

## 9. AI Assistant Harness, Tauri Desktop, Layout & Scripts (Slice 8)

- **AI-1 [CRITICAL] Stored AI Provider API key exfiltration via `/api/ai/providers/test|models`** — `src/lib/ai/providers.ts:443-489`: Reuses decrypted stored `apiKey` & `customHeaders` with caller-supplied `baseUrl`. *Fix:* Only reuse stored credentials when `origin` matches.
- **AI-2 [CRITICAL] `trimModelHistory` unconditionally discards all prior turns** — `src/lib/ai/events.ts:261-262`: Always slices to `lastUserIndex`, so the model never sees prior conversation turns.
- **AI-3 [CRITICAL] Multi-account staff locked out of `/api/ai/*` (401/403) + single-mode scope mismatch** — `src/lib/ai-client.ts:35-44`, `src/lib/ai/http.ts:63-104`.
- **AI-4 [HIGH] Loopback SSRF contradiction breaks Ollama & all 8 `test-ai-harness-integration.ts` tests** — `src/lib/ai/net-guard.ts:146-185`.
- **AI-5 [HIGH] DNS rebinding (TOCTOU), incomplete IPv6 blocklist, & cross-origin 307 redirects forwarding `Authorization`** — `src/lib/ai/net-guard.ts:123-143,194-206`, `src/lib/ai/openai-compatible.ts:201-226`.
- **AI-6 [HIGH] Premature conversation lock release on abort causes concurrent turn interleaving & `seq` collisions** — `src/app/api/ai/chat/route.ts:168-176`, `src/lib/ai/chat-stream.ts:124-137`.
- **AI-7 [HIGH] Silent 500-row cap, missing B2B revenue in `get_sales_report`, & `.catch(()=>[])` zeroes** — `src/lib/ai/tools/erp-read.ts:125-199,493-536`.
- **AI-8 [MEDIUM] Disabled providers auto-selected (`status/route.ts:59`); orphaned conversation on invalid resume; revoked tool logged `approved:true`; `<details>` nested in `<button>` (`ApprovalCard.tsx:67`); raw internal error leakage; `create_customer` dedupe misses formatted phones.**
- **TAURI-1 [HIGH] Desktop packaging/boot bugs** — `src-tauri/src/lib.rs:20,56-128,430,480-525,711-726`, `tauri.conf.json:6-10,35-39`: Hijacks `tauri dev` to `:3210`; bundled Next missing `WPPCONNECT_SECRET` & `PB_URL`; Node not bundled; webview loads before Next boots; PB ports 8091/8092 not probed by web app; `pocketbase.exe` hardcoded (breaks macOS/Linux).
- **TAURI-2 [HIGH] Sidecar `SIDECAR_RUNNING` generation race (infinite restart loop), missing lifecycle mutex, zombie children (`kill` without `wait`), & racy `on_page_load` token `eval`** — `src-tauri/src/lib.rs:120,251-265,307-395,517,657-672`.
- **INFRA-1 [HIGH] `scripts/dev-all.js:352-429`** — Binds tenant PB DBs to `0.0.0.0` (exposes `/_/` to LAN), discards generated superuser password, corrupts commented `.env.local` lines.
- **UI-1 [HIGH] `Header.tsx:520-625` Command Palette uses removed color tokens** (`bg-surface-navy`, `text-white`) -> unreadable white-on-transparent in light mode; **`MobilePrinter` destroys print iframe after 1s** (`mobile-printer.ts:96`, aborts mobile printing).
- **UI-2 [MEDIUM] Mobile dock covers assistant composer (`assistant/page.tsx:364`); `useViewport` hydration mismatch; `Sidebar` double-highlights `/reports/export` & routes staff profile to `/settings`; `MobileScanner` camera fallback has no viewfinder/cancel & broken React controlled-input writeback.**

---

## 10. Ponytail Ultra: Bloat & Dead Subsystems Worth Deleting (Not Fixing)
Before fixing low-value bugs, delete or consolidate these dead/duplicated subsystems that actively cause drift:
1. **`src/app/storefront-control/page.tsx`** (~2,100 lines of 11 unreachable legacy tabs) + **10 unused components in `storefront/src/components/`** (including `ThemeRuntime.tsx` with latent CSS injection) + duplicated `niththigal-content.ts` vs `niththigal-content-data.ts`.
2. **`src/lib/setup.ts`** (~250 lines dead after `/setup` decommission; only `DEFAULT_SETUP_ROLES` is used) + dead `/setup` links in `login/page.tsx` & `ProtectedRoute.tsx`.
3. **`src/components/inventory/ProductForm.tsx`** (342 lines dead legacy form) & **`src/lib/analytics-v2/snapshots.ts`** (unused & broken) & **`src/app/api/analytics/turnover/route.ts`** (unused) & **unreachable `tenant-db/route.ts:164-198`**.
4. **Duplicated parallel engines:** `InvoicePrint.tsx` vs `InvoiceTemplateRenderer.tsx`; `gst.ts:generateEWayBillJSON` vs `eway-bill.ts:generateEwayBillFromInvoice`; `store_settings` JSON blobs vs unused `cheques`/`manufacturing_jobs` PB collections; 5,396-line `whatsapp/page.tsx` duplicating `VendorIngestionModal` & context menus.

---

## 11. Prioritized Fix Order (Smallest, Highest-Leverage First)
1. **Immediate Security Patch (1-line to small diffs):** `SEC-1` (remove `WPPCONNECT_SECRET` from `layout.tsx`), `SYS-4` (fix `rate-limit.ts` random key + `verify-otp` limit), `AI-1` (origin-lock provider test/models), `POS-1` (validate gateway IDs), `POS-2` & `INV-1` (escape Z-Report + block inline SVG in `/api/catalog/image` & `LogoUpload`), `WA-1` (scope Socket.IO to `tenantSessionId`), `WA-5` (sidecar SSRF), `INV-GST-1` (remove `eway?reveal=1`).
2. **One PocketBase Hardening Migration:** Fix `SYS-2` (add `TENANT_MEMBER` to `deleteRule` on `customers/invoices/sales_orders`; lock `roles`/`user_roles`/`store_settings`/`activity_logs`/`consent_events` + RBAC write rules; add `created`/`updated` autodates to 15 collections; add `"sending"` to `broadcast_messages.status`; composite `(account_email, ...)` unique indexes on 9 collections; relax `required` on `₹0` money fields; raise `products.image_data` `max`; align `whatsapp_campaigns` & `shipments` enums).
3. **Two High-Leverage Global Sweeps:** `SYS-1` (strip `account_email` from all 13 `.update()` callers or in `pb.beforeSend`) + `SYS-3` (wrap all 10+ date filters in `pbBound()`).
4. **One-Line Feature Unblocks:** `SF-2` (customer reload logout), `AI-2` (multi-turn history), `SEC-2` (CSP for Razorpay), `POS-5`/`POS-7`/`INV-3`/`INV-4`/`WA-3`/`WA-4`.
5. **Money & Compliance Integrity:** `SF-1`/`SF-3`/`SF-4`/`POS-3`/`POS-4`/`POS-6` (idempotent order & Razorpay webhook settlement), `INV-GST-3`/`INV-GST-6`/`INV-GST-7` (GSTR-1, returns/exchange atomic claim, GRN PO status), `FIN-5`/`FIN-8` (expense bank sync, analytics customer split & margin).
6. **Tests & CI:** Fix the 4 failing test files and wire all 17 standalone `test-*.ts` scripts into `npm test`.

---

## Remediation status — 2026-11-24

Verified state of the tree after this pass: `npx tsc --noEmit --incremental false` clean, `npm run lint` clean, `npm test` green (43 suites), the new PocketBase migration applies from an empty database, its 22-case rule probe passes with real operator tokens, and its rollback restores the pre-migration schema byte-for-byte. Nothing is committed.

**Test & baseline**
- 4 failing test files: FIXED — three were stale expectations (`test-ai-harness`, `test-ai-harness-review`, `test-jewelry-engine`); `test-ai-harness-integration` still depends on `AI-4`.
- Test gap: FIXED — 14 pure standalone suites wired into `npm test` (29 → 43). The three left out need live PocketBase (`test-phase2-phase3`, `test-enhancements`) or the network (`test-st-courier`).
- New permanent probe `src/scripts/test-pb-rules.ts`: skips unless `PB_RULES_URL`/`PB_RULES_EMAIL`/`PB_RULES_PASSWORD` point at a throwaway (loopback-only) PocketBase.

**Cross-cutting**
| ID | Status | Note |
|---|---|---|
| SYS-1 | FIXED | One root fix in `pb.beforeSend`: tenant sessions can no longer put `account_email` in any non-create body (superusers unchanged). Regression case added to `test-tenant-runtime`. |
| SYS-2.1–2.5, 2.7–2.11 (+ INV-9, INV-13) | FIXED | `pocketbase/pb_migrations/1795500000_audit_rules_hardening.js`. 2.9 covers all 41 required number fields (PocketBase treats `0` as blank). 2.4 keeps `whatsapp_binding` readable (the WhatsApp page loads it with the user session) but admin-only to write; `key="store_config"` and `eway_bill` became admin-only. 2.10 denies role-less and Viewer-only users on 14 collections + `activity_logs` update/delete, and admits custom-role users via `is_system ?= false`. |
| SYS-2.6 | PUSHED BACK | Composite `(account_email, …)` unique indexes are unsafe here: rows with an empty owner from before tenant scoping are visible to the account, so an invoice-number or photo number could duplicate inside one account, and cross-tenant duplicates in a shared DB would abort the migration at startup. Needs a data decision first. |
| SYS-2.12 | OPEN | Five non-existent `expand` relations (`invoice.ts`, `pos-sales.ts`, `orders.ts`, `customers.ts`, `rbac.ts`, `whatsapp-binding.ts`). |
| SYS-3 | FIXED | All cited sites now route through `pbBound()` (flash-drop, whatsapp-flash-drops, activity, POS today summary, broadcast quota/stale sweep/due window, shift, new-customers, CRM triggers, AI tool windows). |
| SYS-4 | FIXED | Without a trusted proxy the send-otp and ST Courier limiters now share one bucket instead of a fresh per-request key; the dead tenant-db provision limiter was unreachable and is deleted. Deliberate trade-off vs T-06: a shared bucket can be exhausted (default-mode DoS) in exchange for a limiter that works; with `TRUST_PROXY_HEADERS=1` buckets are per client again. |

**PocketBase rules — proven by probe, not assumed:** update rules see the OLD row and need `@request.body.*` clauses too; `@collection.<rel>.field` does not resolve on a new record but `@request.body.<relField>.field` does; `role.is_system ?= false` (any-match) is required for custom roles; a rule field read back in the JSVM is not `typeof "string"`.

**Section 1 — Auth/tenancy/secrets/settings**
- FIXED: SEC-2 (CSP allows Razorpay script + frames), SEC-3 (nested JSON secrets redacted in snapshot exports, test added), SEC-4 (secrets POST authenticates against the body's tenant; 503 without `TENANT_REGISTRY_KEY`), SEC-5 (logout clears the scoped URL override), SEC-13 (activity page guarded by `activity:read`), SEC-14 (backup now exports 57 tables incl. items, GRNs, shipments, packing, cheques-of-settings, chats, campaigns; queues/logs/OTP/AI keys deliberately excluded), SEC-15 (unreachable provision code deleted).
- PUSHED BACK: SEC-10 (logo reaches only `<img src>`, where SVG scripts never run), SEC-16 (the preset has no editor by design and is round-tripped on save).
- OPEN: SEC-1 (dev-only `window.__WPPCONNECT_SECRET__`; needs the authenticated-token fetch), SEC-6, SEC-7, SEC-8, SEC-9, SEC-11, SEC-12.

**Section 2 — Inventory/catalog:** FIXED INV-1 (raster-only inline images, `nosniff` + sandbox CSP, http(s)-only redirect), INV-2 (transfer id/timestamps are left to PocketBase), INV-3 (authenticated template download), INV-4 (staff scope in the list and Meta batch), INV-5 (opaque tenant token in feed links, CSV formula guard), INV-6 (atomic stock delta), INV-7 (DELETE finds deactivated products), INV-8 (undeclared misplaced decision now moves; default matches the UI), INV-9, INV-10 (location code filter), INV-13. OPEN: INV-8's variant-diff claim (not reproducible in `computeTrayAuditDiff`), INV-11, INV-12 (localStorage design), INV-14, INV-15 remainder.

**Section 3–4 — POS/payments:** FIXED POS-1 (gateway ids validated before URL interpolation), POS-2 (Z-report escapes store name and variance notes), POS-3 (webhook resolves the order on the tenant client — it used the sessionless shared client and always answered 409 while the customer was charged), POS-5 (autodate sort via migration; settlement runs on a tenant client). OPEN: POS-4 (hold expiry before mutation, loyalty idempotency), POS-6 multi-mode tenant stamping, POS-7–POS-16.

**Section 5 — Storefront:** FIXED SF-2 (token payload/expiry decode), SF-3 (no cross-account binding fallback), SF-11 (outage no longer wipes the cart or blanks the catalog), SF-12 (CMS links allow same-origin paths and http(s) only). OPEN: SF-1, SF-4, SF-5, SF-6, SF-7, SF-8, SF-9, SF-10, SF-13.

**Section 6 — AI:** FIXED AI-1 (stored key only reused for its own origin), AI-2 (history is trimmed only when over budget). OPEN: AI-3–AI-8 (AI-4 blocks `test-ai-harness-integration.ts`).

**Section 7/9 — WhatsApp, GST, finance, desktop:** FIXED WA-4 (opt-out check gets the tenant client) and the security half of INV-GST-1 (`reveal=1` removed; the browser-side NIC test is disabled because it was CORS-blocked and sent Base64 instead of RSA). OPEN: WA-1, WA-2, WA-3, WA-5–WA-10; INV-GST-2–INV-GST-11 (including the server-side NIC RSA implementation); FIN-1, FIN-3–FIN-9; FIN-2 partially (reports + activity guarded — banking/cheques/expenses/manufacturing need a permission key in the role model); TAURI-1/2, INFRA-1, UI-1/2.

**Section 10 — Bloat:** `src/lib/setup.ts` trimmed to the one export still used (`DEFAULT_SETUP_ROLES`, ~250 dead lines removed). `/storefront-control` is NOT dead — it is a live sidebar page whose editor is used — so it was not deleted; the "dead tabs" cleanup and other zero-importer files are OPEN.

**Deploying this migration:** PocketBase applies pending migrations at startup. Before the next dev/production start, stop PocketBase, back up `pocketbase/pb_data/data.db` with its `-wal` and `-shm`, then start it and confirm via the superuser API that `products.image_hash` exists and `customers.deleteRule` includes the tenant clause.

---

## Second pass — every previously open section item worked

The open list in the section above is superseded by this pass. Verified on the final tree: cache-free `tsc`, `eslint`, the full chain (43 suites), `npm run test:ai` (35 + 8, the integration harness now passes after the net-guard fix), both new migrations applied from an EMPTY database, the 22-case rule probe on that fresh database, and both migrations applied to the live dev `pb_data` after a backup (`%TEMP%\pb_data_backup_20261124`) with the schema verified read-only. Nothing committed.

**Now fixed**
- **Storefront** — `SF-1` (a lost insert race no longer creates items on the winner's order nor cancels it), `SF-4` (built-in coupons can be disabled by defining the code; online orders consume the usage cap), `SF-5` (OTP verification serialized per phone — no double session/customer), `SF-6` (duplicate lines aggregated before stock checks), `SF-7` (single-variant products priced with their adjustment; the catalogue exposes it and cart/checkout totals use it), `SF-8` (variant resolution gets the tenant explicitly), `SF-9` (an idempotency key reused with a different payment method is refused), `SF-10` (NCR/alias state names resolve), `SF-13`'s concrete bugs (Google Fonts `%2B`, 414 on large catalogues, paise rounding, confirmation total after `clearCart`).
- **WhatsApp** — `WA-1` (socket must declare a session, events filtered by session, STOP attributed to the reporting session's tenant), `WA-2` (binding needs the selected admin's password; approval is tenant-checked), `WA-3` (all session ids derive from the tenant email), `WA-5` (sidecar image fetch: public http(s) only, DNS range check, no redirects, 5 MB cap), `WA-6` (cancelled recording discarded; attachment read awaited), `WA-7` (order key per attempt), `WA-8` (full message id hashed — no prefix collisions), `WA-9` (sold-out variants refused, last-unit race keeps the oldest holds, no payment-button re-enable while the modal is open, owner-less rows fail closed in multi mode), `WA-10` (state on converted orders, abort-safe socket filter, chat-switch guard, event-sync subscription cleanup, delivered-count toast, QR/stack-leak fixes, GRN fallback logs its movement). `SEC-1` done: the dev token is served only to a signed-in operator from `/api/whatsapp/sidecar-token`; the layout no longer renders it.
- **Purchases / returns / GST** — `INV-GST-2` (category lookup scoped+escaped; `createGRN`, `linkPOItemToVariant`, `quickCreateInventoryProductForPOItem`, `addVendorProduct` verify tenant ownership; prior-return read tenant-scoped), `INV-GST-3` (soft-deleted invoices excluded, pending notes excluded, debit notes get their own Table 13 doc class, notes without an original reference block the compile instead of filing `INV-ORIG`), `INV-GST-4` (doubled `/ewayapi/` paths fixed, dialog pincode reaches the payload, `transactionType`/`totInvValue` emitted), `INV-GST-5` (credit notes excluded from register revenue), `INV-GST-6` (unique refund reference — no double payout; exchange claims the note atomically, rejects negative quantities and applies the QC deduction), `INV-GST-7` (cancelled POs refused, blanket POs exempt from the over-receipt cap), `INV-GST-8` (`markInvoicePaid` writes its payment row), `INV-GST-9` (cess counted in totals).
- **POS / finance** — `POS-1`…`POS-3` (earlier pass), `POS-4` (loyalty earn/redeem are idempotent per reference), `POS-7` (store settings mapped to the snake_case the receipts read — inter-state IGST now works), `POS-8` (a `0` rate falls back to the HSN default unless exempt), `POS-9` (`expected_balance` initialised with the opening float), `POS-11` (cart clear rotates the idempotency key), `FIN-1` (campaign schema reconciled: migration `1795500100` adds the model's columns; statuses mapped; `name` set), `FIN-3` (customer ownership fails closed through `canActOnTenant`), `FIN-8` (customer split attributes ALL of a customer's revenue).
- **AI / misc** — `AI-4` (loopback providers allowed for the operator's own machine while app ports stay blocked — the 8-case integration harness passes), `SEC-3/4/5`, `SEC-8` (roles are created before removal and the last active admin's Admin role cannot be removed), `SEC-12` (offline reload keeps the session), `SEC-14`, `SYS-2.12` (one invalid expand fixed; the other four cited expands are valid on their actual collections), `INV-9`/`INV-13` (schema), `INV-1`…`INV-7`, `INV-10`, `UI-1`'s print iframe lifetime.

**Final residual (needs a follow-up decision or a larger redesign — each verified as still present)**
1. `POS-6`: server-created invoices in a shared multi-mode database fall back to `getCurrentTenantEmail()`'s `default`; single-account production is unaffected. Needs the tenant threaded through `createInvoiceFromOrder`/`createInvoiceFromSale` callers.
2. `POS-10`: double deduction between `pos-sales.ts` and `multi-location.adjustLocationStock` on a variant's first sale.
3. `POS-11` remainder: async loyalty-discount race and the points base; `POS-12`–`POS-16` (orders lifecycle, packing/manifest, challan, discount scopes, settlement-lock pruning).
4. `FIN-2` remainder (banking/cheques/expenses/manufacturing pages), `FIN-4` remainder (`adjustPoints` for new accounts), `FIN-5`–`FIN-7`, `FIN-8`'s margin basis (needs a tax column on `UnifiedTx`), `FIN-9`.
5. `INV-8`'s variant-diff claim (not reproducible in `computeTrayAuditDiff`), `INV-11`, `INV-12` (localStorage-only per-location stock is a design limit), `INV-14`, `INV-15` remainder.
6. `INV-GST-3`'s `cdnur` nuance (needs a GSTN rule decision), `INV-GST-4`'s NIC RSA implementation (needs the NIC public key exchange), `INV-GST-10` (template HSN/rate labels and the `api.qrserver.com` UPI-QR leak — needs a local QR encoder), `INV-GST-11`.
7. `SEC-6` (`api-auth` role-name/`is_system`/single-mode), `SEC-7` (tenant-db duplicate spawns), `SEC-9` (`logExport` entity id/diff columns), `SEC-11` (settings page select/privileged fetches), `SEC-15`'s login-screen enumeration (by design).
8. `AI-3`, `AI-5`, `AI-6`, `AI-7`, `AI-8`; `WA-9`'s broadcast capability gate (needs a permission key in the role model); `TAURI-1/2`, `INFRA-1`, `UI-1`'s Header palette, `UI-2`; `SYS-2.6` (declined, see above); section-10 dead-file sweep beyond `src/lib/setup.ts`.
