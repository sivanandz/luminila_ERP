# Luminila Inventory Management — Complete Build & Deployment Guide

This guide provides end-to-end instructions for installing prerequisites, configuring environments, running local development servers, compiling binaries, and packaging production builds for **Desktop (Windows/macOS/Linux)** and **Mobile (Android)**. Any AI agent or developer can use this reference to build, run, and extend the system.

---

## 1. System Requirements & Prerequisites

### 1.1 Core Toolchain (All Platforms)

| Dependency | Minimum Version | Recommended | Notes |
|---|---|---|---|
| **Node.js** | `v18.17.0+` | `v20.x LTS` | Engine for Next.js and WPPConnect sidecar |
| **npm** | `v9.x+` | `v10.x+` | Package manager |
| **PocketBase** | `v0.25.0` | `v0.25.0 (Server) / ^0.26.5 (JS SDK)` | Embedded Go SQLite backend (server in `pocketbase/`, JS SDK in `package.json`) |
| **Rust / Cargo** | `1.75.0+` | `latest stable` | Required for Tauri v2 native shell compilation |
| **Git** | `2.40+` | `latest` | Version control |

### 1.2 Platform-Specific Prerequisites

#### Windows (Desktop)
1. **Microsoft Visual Studio C++ Build Tools**:
   - Install **Visual Studio 2022 Build Tools** (or VS Community).
   - Workloads required: **Desktop development with C++** (includes MSVC v143, Windows 10/11 SDK).
2. **WebView2 Runtime**:
   - Pre-installed on Windows 10/11. If missing, download the Evergreen Bootstrapper from Microsoft.
3. **WiX Toolset v3** (Optional, for `.msi` installers):
   - Tauri automatically handles bundle generation, but WiX 3.11 is required if building standalone `.msi` packages.

#### Android (Mobile App via Tauri v2)
1. **Java Development Kit (JDK)**: OpenJDK 17 (`JAVA_HOME` must point to JDK 17).
2. **Android Studio** (Ladybug / Hedgehog or newer):
   - **Android SDK Platform**: API Level 34 (Android 14) or API Level 35.
   - **Android SDK Build-Tools**: `34.0.0` or newer.
   - **Android NDK**: Version `25.2.9519653` or newer (r25c+).
   - **Android SDK Command-line Tools (latest)**.
   - **Android SDK Platform-Tools** (`adb`).
3. **Environment Variables**:
   ```powershell
   # Windows PowerShell profile ($PROFILE) or System Environment Variables
   $env:JAVA_HOME = "C:\Program Files\Android\Android Studio\jbr" # or C:\Program Files\Java\jdk-17
   $env:ANDROID_HOME = "$env:LOCALAPPDATA\Android\Sdk"
   $env:NDK_HOME = "$env:ANDROID_HOME\ndk\<installed-ndk-version>"
   $env:PATH += ";$env:ANDROID_HOME\platform-tools;$env:ANDROID_HOME\cmdline-tools\latest\bin"
   ```
4. **Rust Android Targets**:
   ```bash
   rustup target add aarch64-linux-android armv7-linux-androideabi i686-linux-android x86_64-linux-android
   ```

---

## 2. Environment Configuration

### 2.1 File Setup (`.env.local`)

Copy `env.example.txt` to `.env.local` in the project root:

```bash
cp env.example.txt .env.local
```

### 2.2 Environment Variables Reference

```ini
# ==============================================================================
# POCKETBASE CONFIGURATION
# ==============================================================================
# Base URL for the PocketBase REST and Realtime SSE API.
# - Desktop / Local browser: http://127.0.0.1:8090
# - Mobile device on same Wi-Fi: http://192.168.1.xxx:8090
# - Remote device over tunnel: https://xxxx.trycloudflare.com
NEXT_PUBLIC_POCKETBASE_URL=http://127.0.0.1:8090

# ==============================================================================
# SHOPIFY INTEGRATION (Optional - for e-commerce sync)
# ==============================================================================
NEXT_PUBLIC_SHOPIFY_STORE_DOMAIN=your-store.myshopify.com
SHOPIFY_ACCESS_TOKEN=shpat_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx

# ==============================================================================
# WOOCOMMERCE INTEGRATION (Optional - fallback e-commerce)
# ==============================================================================
WOOCOMMERCE_URL=https://your-store.com
WOOCOMMERCE_CONSUMER_KEY=ck_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
WOOCOMMERCE_CONSUMER_SECRET=cs_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx

# ==============================================================================
# TAURI DEVELOPMENT (For mobile / network dev)
# ==============================================================================
# Set this to your machine's LAN IP when running Tauri on Android or external browser
# TAURI_DEV_HOST=192.168.1.100
```

### 2.3 Runtime Dynamic URL Override

The app supports runtime database URL overrides without rebuilding. When running on Android or a remote browser:
- Set `localStorage.setItem("PB_CUSTOM_URL", "https://your-tunnel.trycloudflare.com")`
- Or use the built-in Server Configuration dialog in the mobile drawer.
- The `src/lib/pocketbase.ts` client automatically detects `PB_CUSTOM_URL` and repoints the singleton.

---

## 3. Local Development Workflows

### 3.1 Option A: Unified Launcher (`npm run dev` or `npm run dev:all`) — Recommended

The unified orchestrator (`scripts/dev-all.js`) concurrently manages all three backend/frontend services with color-coded logging, health pre-checks, and clean process termination:

```bash
npm run dev
# or:
npm run dev:all
```

**What it launches:**
1. **PocketBase Server**: `http://127.0.0.1:8090` (Admin: `http://127.0.0.1:8090/_/`, bound to `0.0.0.0:8090` for LAN/emulator access)
2. **WhatsApp WPPConnect Sidecar**: `http://127.0.0.1:21465`
3. **Next.js Web Frontend**: `http://localhost:3000`

*To stop all services: Press `Ctrl+C` in the terminal.*

### 3.2 Option B: Individual Standalone Services

If debugging a specific subsystem, run each process in an independent terminal:

```bash
# Terminal 1: PocketBase Server (bound to all interfaces 0.0.0.0)
npm run dev:pb
# Equivalent to: pocketbase\pocketbase.exe serve --http=0.0.0.0:8090 --dir=pocketbase\pb_data

# Terminal 2: WhatsApp Sidecar
npm run dev:sidecar
# Equivalent to: node wppconnect-sidecar/server.js

# Terminal 3: Next.js Frontend Alone
npm run dev:frontend
# Equivalent to: next dev
```

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:15eb0c7dc395e002fc9a85352d71eaa361988a9786b425020923637551d281f8 -->

### 3.3 Option C: Tauri Desktop Development Mode

Run the native desktop shell wrapping the live Next.js dev server:

```bash
npm run tauri:dev
```

The desktop shell starts its own Next development server on `http://127.0.0.1:3210` with hot reload, and supervises PocketBase and the WhatsApp sidecar. PocketBase uses the desktop application's `pb_data` directory and a loopback port selected at startup. If you previously ran desktop development against a separate database, initialize or migrate the data into the desktop database before signing in.

Desktop builds require single-account mode and use the bundled database. For a separate PocketBase server or multiple accounts, use the browser deployment.

The development launcher starts WPPConnect. Signed-in operators obtain the development token through the authenticated Next.js route.

<!-- /coderabbit-ai-generated:v1 -->

### 3.4 Option D: Android Development Mode

To test and debug on an Android physical device (connected via USB with USB debugging enabled) or an Android Virtual Device (AVD):

```bash
# 1. Initialize Android project if running for the first time
npx tauri android init

# 2. Start Android live-reload dev session
npx tauri android dev
```

*Tip: If testing on a physical phone, ensure `TAURI_DEV_HOST` in `.env.local` is set to your PC's LAN IP (e.g. `192.168.1.100`), or configure `PB_CUSTOM_URL` via Cloudflare tunnel.*

---

## 4. PocketBase Database Setup & Migrations

PocketBase stores everything locally in `pocketbase/pb_data/data.db` (SQLite in WAL mode).

### 4.1 First-Time Initialization
 
If starting with a clean repository or fresh database:
 
1. **Start PocketBase**:
   ```bash
   npm run dev:pb
   ```
2. **Access Admin Console & Staff Accounts**:
   - **PocketBase Superuser Admin** (`http://127.0.0.1:8090/_/`): `admin@luminila.com` / `password123456`
   - **Staff Application User** (`/login`): `admin@luminila.local` / `Admin@123456`
3. **Execute Schema Creation**:
   ```bash
   npx tsx src/scripts/init-pocketbase.ts
   npx tsx src/scripts/update-whatsapp-crm-schema.ts
   npx tsx src/scripts/seed-roles.ts
   npx tsx src/scripts/create-admin-user.ts
   ```
   `init-pocketbase.ts` creates all **38 core collections** (products, variants, sales, invoices, sales_orders, customers, vendors, banking, expenses, roles, shifts, etc.). `update-whatsapp-crm-schema.ts` adds the **4 conversational-commerce collections** (`whatsapp_chats`, `whatsapp_messages`, `payment_links`, `label_print_queue`) — 42 in total. The seed scripts populate staff roles and the default administrator account.

### 4.2 Schema Synchronization & Updates

When schema definitions in code evolve:

```bash
# Sync schema modifications against existing collections
npx tsx src/scripts/sync-pb-schema.ts

# Add/verify the WhatsApp CRM collections (idempotent)
npx tsx src/scripts/update-whatsapp-crm-schema.ts

# Apply access rules (public/user/admin permissions)
npx tsx src/scripts/apply-pb-access-rules.ts

# Seed system roles and RBAC capabilities
npx tsx src/scripts/seed-roles.ts

# Seed default admin user in the users collection
npx tsx src/scripts/create-admin-user.ts
```

### 4.3 Database Backup & Restores

- **Live Snapshot via Admin Console**: Go to `Settings > Backups > Create Backup`.
- **Manual File Backup**:
  ```powershell
  # Ensure PocketBase is stopped or in WAL mode
  Copy-Item -Recurse -Force pocketbase/pb_data "backups/pb_data_$(Get-Date -Format 'yyyyMMdd_HHmmss')"
  ```

---

## 5. Production Build Pipelines

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:ce6daa5f3b24236c3228c6675281a872b7ec679e54eb2bb1d4acbc669ce13465 -->

### 5.1 Step 1: Build the desktop frontend

```bash
npm run build:desktop
```

This builds the Next.js standalone server and stages its routes, assets, and desktop startup entry in `server-dist/`. The desktop shell starts the bundled frontend and reserves `127.0.0.1:3211` before opening its window. If another process already owns the port, close that process before starting the desktop app.

The desktop now uses a new origin. After upgrading, sign in again and reapply any settings saved only in the previous WebView. PocketBase data stays in the same location.

<!-- /coderabbit-ai-generated:v1 -->

### 5.2 Step 2: Compiling the WPPConnect Sidecar Binary

Tauri embeds the WhatsApp sidecar as a standalone executable in `src-tauri/binaries/`. Before building Tauri desktop bundles, compile the sidecar:

```bash
cd wppconnect-sidecar
npm install
npm run build
cd ..
```

**What `build.js` does:**
1. Uses `pkg` (`npx pkg`) to package `server.js` and assets into `dist/wppconnect-server.exe`.
2. Renames and copies the binary to:
   `src-tauri/binaries/wppconnect-server-x86_64-pc-windows-msvc.exe` (or `apple-darwin` / `unknown-linux-gnu` depending on host OS).

### 5.3 Step 3: Packaging Desktop App (Tauri Windows/macOS/Linux)

Once steps 5.1 and 5.2 are ready:

```bash
npm run tauri:build
```

**Build Artifacts:**
- Windows Executable: `src-tauri/target/release/luminila.exe`
- Windows Installer (NSIS/MSI): `src-tauri/target/release/bundle/msi/Luminila_0.1.0_x64_en-US.msi`
- Windows Portable / Setup: `src-tauri/target/release/bundle/nsis/`

### 5.4 Step 4: Packaging Android App

There are two primary distribution mechanisms for running Luminila on Android tablets and smartphones:

#### Option A: Progressive Web App (PWA) Standalone Installation (Recommended for Showroom)
Luminila includes a full web application manifest (`public/manifest.json`) and mobile fullscreen meta tags:
1. On the Android device (or emulator), open Chrome and navigate to the showroom server URL (e.g. `http://<LAN-IP>:3000` or `https://<tunnel>.trycloudflare.com`).
2. Tap the Chrome three-dot menu and select **"Add to Home screen"** or **"Install app"**.
3. A standalone "Luminila" app icon will be placed on the device launcher.
4. When opened, it runs in full-screen standalone windowing (no browser URL bar or navigation controls), with full access to device camera barcode scanning, Bluetooth/Wi-Fi printing, and local IndexedDB offline storage.

#### Option B: Tauri v2 Standalone APK Compilation
To compile a native `.apk` binary:

1. **Set Android Environment Variables (PowerShell):**
```powershell
$env:ANDROID_HOME = "$env:LOCALAPPDATA\Android\Sdk"
$env:NDK_HOME = "$env:LOCALAPPDATA\Android\Sdk\ndk\28.2.13676358"
```

2. **Execute Build:**
```bash
# Debug APK:
npm run tauri:android -- --debug

# Release APK (Unsigned):
npm run tauri:android
```
*(Note: In Tauri v2 CLI, `--apk` is a boolean flag (`--apk true`). Do NOT pass bare `--apk --debug` as `--debug` will be parsed as an invalid argument to `--apk`.)*

> [!WARNING]
> **Windows exFAT Drive Symlink Limitation (Critical):**  
> If the project workspace is located on an **exFAT** formatted drive (such as an external SSD or USB drive), Windows does not support filesystem symbolic links at the OS kernel level (`Incorrect function. (os error 1)`).  
> During `tauri android build`, Tauri creates a symbolic link from `src-tauri/target/<arch>/debug/libapp_lib.so` to `src-tauri/gen/android/app/src/main/jniLibs/<arch>/libapp_lib.so`. On exFAT volumes, this call fails with `IO error: Incorrect function. (os error 1)`.  
> **Solution:** Clone or copy the repository to an **NTFS** partition (e.g. `C:\Users\<user>\dev\luminila_inv_mgmt`), where Windows Developer Mode symlinks and cross-directory links are fully supported.

**Output APK Locations:**
- Debug APK: `src-tauri/gen/android/app/build/outputs/apk/universal/debug/app-universal-debug.apk`
- Release APK: `src-tauri/gen/android/app/build/outputs/apk/universal/release/app-universal-release-unsigned.apk`

**Installing onto Connected Device:**
```bash
adb install -r src-tauri/gen/android/app/build/outputs/apk/universal/debug/app-universal-debug.apk
```

---

## 6. Remote Mobile Connectivity & Cloudflare Tunneling

Because PocketBase is an embedded SQLite service running on the store desktop PC or a server, mobile Android devices need to connect over the network.

### 6.1 Option 1: Local Wi-Fi (Same Subnet)
1. Find host PC's local IP:
   ```powershell
   Get-NetIPAddress -AddressFamily IPv4 -InterfaceAlias "Wi-Fi*" | Select-Object IPAddress
   ```
2. Start PocketBase bound to all interfaces:
   ```powershell
   ./pocketbase/pocketbase.exe serve --http="0.0.0.0:8090" --dir="pocketbase/pb_data"
   ```
3. In the mobile app, set the server URL to `http://192.168.1.xxx:8090`.

### 6.2 Option 2: Cloudflare Zero-Trust Tunnel (Anywhere / 4G / 5G)
Using a free Cloudflare Tunnel enables end-to-end HTTPS access without port forwarding or static public IPs:

1. Install Cloudflare CLI (`cloudflared`):
   ```powershell
   winget install Cloudflare.cloudflared
   ```
2. Launch multi-service tunnel (exposing Next.js `:3000`, PocketBase `:8090` / `:8091`, and WhatsApp Sidecar `:21465`):
   ```powershell
   npm run tunnel:all    # Tunnels all 3 services concurrently
   # Or individual tunnels:
   npm run tunnel:pb     # PocketBase DB only (auto-detects 8090 or 8091 fallback)
   npm run tunnel:app    # Next.js web application frontend (:3000) only
   npm run tunnel:wa     # WhatsApp WPPConnect sidecar (:21465) only
   ```
   *Note: If port 8090 is in use by a background Windows service, the launcher automatically detects the conflict and binds the tunnel to fallback port `8091`.*
3. Copy the output HTTPS tunnel URLs from the CLI dashboard (e.g. `https://xxxx.trycloudflare.com`).
4. In the Luminila Android app or remote browser:
   - For standalone PWA: Open the **Next.js Web App** tunnel URL directly in mobile Chrome/Safari.
   - For server connection: Open **Menu > Server Settings**, paste the **PocketBase Server URL** and **WhatsApp Sidecar URL**, and click **Save & Connect**. The app verifies latency over the encrypted tunnel.

---

## 7. Verification & Quality Gates

Run these validation commands prior to committing changes:

```bash
# 1. Check TypeScript types
npx tsc --noEmit

# 2. Run ESLint checks
npm run lint

# 3. Test Next.js static build export
npm run build

# 4. Verify PocketBase schema integrity
npx tsx src/scripts/check-collections.ts
```

---

## 8. Troubleshooting Common Build & Runtime Issues

### Issue 1: `PocketBase port 8090 is already in use`
- **Cause**: An existing `pocketbase.exe` instance is still running in the background.
- **Fix**:
  ```powershell
  Stop-Process -Name "pocketbase" -Force -ErrorAction SilentlyContinue
  ```

### Issue 2: `WPPConnect sidecar binary missing during tauri:build`
- **Cause**: Tauri expects `src-tauri/binaries/wppconnect-server-<target-triple>.exe` to exist because it is declared under `bundle.externalBin` in `tauri.conf.json`.
- **Fix**: Run `cd wppconnect-sidecar && npm run build` to compile the binary before running `tauri:build`.

### Issue 3: `Tauri CSP blocks connection to PocketBase`
- **Cause**: The Content Security Policy in `src-tauri/tauri.conf.json` restricts network origins.
- **Fix**: The system now utilizes a clean protocol-based CSP (`src-tauri/tauri.conf.json` line 26):
  `"csp": "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: http: https:; font-src 'self' data:; connect-src 'self' http: https: ws: wss:;"`
  This allows connections to local loopback ports, LAN host endpoints, and secure Cloudflare tunnels without requiring ad-hoc domain whitelisting.

### Issue 4: Android Build Fails with `NDK not found`
- **Cause**: `NDK_HOME` or `ANDROID_HOME` is not set or points to an incompatible NDK.
- **Fix**: Verify with `ls "$env:ANDROID_HOME\ndk"` and export `NDK_HOME` pointing to `25.x` or `26.x`.
