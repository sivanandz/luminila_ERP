#[cfg(desktop)]
use std::process::{Child, Command, Stdio};
#[cfg(desktop)]
use std::sync::atomic::{AtomicBool, AtomicU16, Ordering};
#[cfg(desktop)]
use std::sync::Mutex;
#[cfg(desktop)]
use std::time::Duration;
#[cfg(desktop)]
use tauri::{Emitter, Manager, RunEvent};
#[cfg(desktop)]
use tauri_plugin_shell::process::CommandChild;

#[cfg(desktop)]
static SIDECAR_RUNNING: AtomicBool = AtomicBool::new(false);

/// Ports the webview probes for PocketBase, in order. Must match
/// `autoDiscoverPocketBase()` in src/lib/pocketbase.ts.
#[cfg(desktop)]
const PB_PORTS: [u16; 3] = [8090, 8091, 8092];

/// Loopback port for the bundled Next server (server-backed release).
#[cfg(desktop)]
const NEXT_SERVER_PORT: u16 = 3210;

/// Loopback port `tauri.conf.json`'s `devUrl` serves the frontend from.
#[cfg(desktop)]
const DEV_SERVER_PORT: u16 = 3000;

/// Owns the Next server child process so the app can stop it on exit.
#[cfg(desktop)]
#[derive(Default)]
struct NextServerProcess(Mutex<Option<Child>>);

#[cfg(desktop)]
async fn check_next_server() -> bool {
    let client = match reqwest::Client::builder()
        .timeout(Duration::from_millis(900))
        .build()
    {
        Ok(client) => client,
        Err(_) => return false,
    };

    match client
        .get(format!("http://127.0.0.1:{}/", NEXT_SERVER_PORT))
        .send()
        .await
    {
        Ok(response) => response.status().is_success() || response.status().is_redirection(),
        Err(_) => false,
    }
}

#[cfg(desktop)]
fn spawn_next_server(app: &tauri::AppHandle) -> Result<Child, String> {
    use tauri::path::BaseDirectory;

    let bundled = app
        .path()
        .resolve("server/server.js", BaseDirectory::Resource)
        .ok()
        .filter(|path| path.exists());
    let entry = bundled.unwrap_or_else(|| std::path::PathBuf::from(".next/standalone/server.js"));

    if !entry.exists() {
        return Err(format!(
            "Next server entry not found (looked for bundled server/server.js and {})",
            entry.display()
        ));
    }

    // A packaged install ships Node beside the app; a developer machine uses the
    // node on PATH. NEXT_NODE_BIN overrides both.
    let node = std::env::var("NEXT_NODE_BIN").unwrap_or_else(|_| "node".to_string());

    let mut command = Command::new(node);
    command
        .arg(&entry)
        .env("PORT", NEXT_SERVER_PORT.to_string())
        .env("HOSTNAME", "127.0.0.1")
        .env("WPPCONNECT_SECRET", sidecar_token())
        .env("WPP_CATALOG_GRANT_KEY", catalog_grant_key())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }

    command
        .spawn()
        .map_err(|e| format!("spawn Next server: {}", e))
}

#[cfg(desktop)]
async fn ensure_next_server(app: tauri::AppHandle) -> bool {
    if check_next_server().await {
        log::info!("Next server already listening on {}", NEXT_SERVER_PORT);
        return true;
    }

    match spawn_next_server(&app) {
        Ok(mut child) => {
            for _ in 0..60 {
                tokio::time::sleep(Duration::from_millis(250)).await;
                if check_next_server().await {
                    if let Some(state) = app.try_state::<NextServerProcess>() {
                        if let Ok(mut slot) = state.0.lock() {
                            *slot = Some(child);
                        }
                    }
                    log::info!("Next server started on {}", NEXT_SERVER_PORT);
                    return true;
                }
            }
            log::error!("Next server did not become healthy on {}", NEXT_SERVER_PORT);
            let _ = child.kill();
            false
        }
        Err(e) => {
            log::error!("{}", e);
            false
        }
    }
}

#[cfg(desktop)]
fn stop_next_server(app: &tauri::AppHandle) {
    if let Some(state) = app.try_state::<NextServerProcess>() {
        if let Ok(mut slot) = state.0.lock() {
            if let Some(mut child) = slot.take() {
                let _ = child.kill();
            }
        }
    }
}

/// Owns the PocketBase child process so the app can stop it on exit.
#[cfg(desktop)]
#[derive(Default)]
struct PocketBaseProcess {
    child: Mutex<Option<Child>>,
    port: AtomicU16,
}

/// Per-launch bearer token for the WhatsApp sidecar.
///
/// Generated at runtime and handed to the sidecar through its environment and to
/// the webview by script injection, so no token is ever compiled into the app
/// bundle.
#[cfg(desktop)]
fn generate_sidecar_token() -> String {
    let mut bytes = [0u8; 32];
    if !fill_os_random(&mut bytes) {
        // The OS CSPRNG is the only acceptable source (SIDE-10); if it is
        // unavailable the app still has to start, so fall back to the previous
        // entropy mix but make the degradation visible in the log.
        log::error!("OS CSPRNG unavailable; sidecar token entropy is degraded for this launch");
        return generate_fallback_token();
    }

    let mut token = String::with_capacity(64);
    for byte in bytes {
        token.push_str(&format!("{:02x}", byte));
    }
    token
}

/// Fill `buf` from the operating system CSPRNG.
///
/// No `rand`/`getrandom` crate is in this crate's dependency list, so this calls
/// the platform source directly: `BCryptGenRandom` on Windows, `/dev/urandom`
/// elsewhere. Both are OS CSPRNGs.
#[cfg(desktop)]
#[cfg(windows)]
fn fill_os_random(buf: &mut [u8]) -> bool {
    #[link(name = "bcrypt")]
    extern "system" {
        fn BCryptGenRandom(
            h_algorithm: *mut std::ffi::c_void,
            pb_buffer: *mut u8,
            cb_buffer: u32,
            dw_flags: u32,
        ) -> i32;
    }

    const BCRYPT_USE_SYSTEM_PREFERRED_RNG: u32 = 0x0000_0002;
    if buf.len() > u32::MAX as usize {
        return false;
    }

    // SAFETY: `buf` is a valid writable slice and its length is passed verbatim.
    let status = unsafe {
        BCryptGenRandom(
            std::ptr::null_mut(),
            buf.as_mut_ptr(),
            buf.len() as u32,
            BCRYPT_USE_SYSTEM_PREFERRED_RNG,
        )
    };
    status == 0
}

#[cfg(desktop)]
#[cfg(not(windows))]
fn fill_os_random(buf: &mut [u8]) -> bool {
    use std::io::Read;

    match std::fs::File::open("/dev/urandom") {
        Ok(mut file) => file.read_exact(buf).is_ok(),
        Err(_) => false,
    }
}

/// Last-resort token when the OS CSPRNG cannot be read (logged as degraded).
#[cfg(desktop)]
fn generate_fallback_token() -> String {
    use std::collections::hash_map::RandomState;
    use std::hash::{BuildHasher, Hasher};

    let mut token = String::with_capacity(64);
    for _ in 0..4 {
        let state = RandomState::new();
        let mut hasher = state.build_hasher();
        hasher.write_u128(
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|duration| duration.as_nanos())
                .unwrap_or(0),
        );
        token.push_str(&format!("{:016x}", hasher.finish()));
    }
    token
}

#[cfg(desktop)]
static SIDECAR_TOKEN: std::sync::OnceLock<String> = std::sync::OnceLock::new();

#[cfg(desktop)]
fn sidecar_token() -> &'static str {
    SIDECAR_TOKEN
        .get_or_init(|| {
            #[cfg(debug_assertions)]
            if let Some(token) = dev_sidecar_setting("WPPCONNECT_SECRET", ".dev-wpp-secret", |s| s.len() >= 16) {
                return token;
            }
            generate_sidecar_token()
        })
        .as_str()
}

#[cfg(all(desktop, debug_assertions))]
fn dev_sidecar_setting(
    variable: &str,
    file: &str,
    valid: impl Fn(&str) -> bool,
) -> Option<String> {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("..").join(file);
    [
        std::env::var(variable).unwrap_or_default(),
        std::fs::read_to_string(path).unwrap_or_default(),
    ]
    .iter()
    .map(|value| value.trim())
    .find(|value| valid(value))
    .map(str::to_owned)
}

/// Private key shared by the bundled Next server and the sidecar only.
#[cfg(desktop)]
fn catalog_grant_key() -> &'static str {
    static KEY: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    KEY.get_or_init(|| {
        #[cfg(debug_assertions)]
        if let Some(key) = dev_sidecar_setting("WPP_CATALOG_GRANT_KEY", ".dev-wpp-catalog-key", |s| {
            s.len() == 64
                && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
                && s != sidecar_token()
        }) {
            return key;
        }

        let mut bytes = [0u8; 32];
        if !fill_os_random(&mut bytes) {
            log::error!("OS randomness unavailable; WhatsApp catalog writes are disabled");
            return String::new();
        }
        bytes.iter().map(|byte| format!("{byte:02x}")).collect()
    })
    .as_str()
}

/// Origins allowed to receive the sidecar token: the bundled Next server, the
/// dev server it replaces, and the Tauri asset scheme. Any other URL means the
/// webview left the app, and the token must not be injected there (SIDE-1).
#[cfg(desktop)]
fn is_trusted_frontend_origin(url: &tauri::Url) -> bool {
    if url.scheme() == "tauri" {
        return url.host_str() == Some("localhost");
    }
    if url.scheme() != "http" && url.scheme() != "https" {
        return false;
    }
    if !matches!(url.host_str(), Some("127.0.0.1") | Some("localhost")) {
        return false;
    }
    matches!(
        url.port_or_known_default(),
        Some(port) if port == NEXT_SERVER_PORT || port == DEV_SERVER_PORT
    )
}

/// Owns the WPPConnect sidecar child so restart/health-monitor/path exits cannot
/// leave duplicate processes behind (AI-SYS-14).
#[cfg(desktop)]
#[derive(Default)]
struct SidecarProcess(Mutex<Option<CommandChild>>);

/// Check if WPPConnect sidecar is healthy
#[cfg(desktop)]
async fn check_sidecar_health() -> bool {
    // Same 900ms budget as the PocketBase/Next probes: a hung socket must not
    // stall the health loop (SIDE-7).
    let client = match reqwest::Client::builder()
        .timeout(Duration::from_millis(900))
        .build()
    {
        Ok(client) => client,
        Err(_) => return false,
    };

    match client.get("http://127.0.0.1:21465/health").send().await {
        Ok(response) => response.status().is_success(),
        Err(_) => false,
    }
}

/// Stop the sidecar child process and clear the running flag.
#[cfg(desktop)]
fn stop_sidecar(app: &tauri::AppHandle) {
    if let Some(state) = app.try_state::<SidecarProcess>() {
        if let Ok(mut slot) = state.0.lock() {
            if let Some(child) = slot.take() {
                let _ = child.kill();
            }
        }
    }
    SIDECAR_RUNNING.store(false, Ordering::SeqCst);
}

/// Start the WPPConnect sidecar process, replacing any process already owned.
#[cfg(desktop)]
fn start_sidecar(app: &tauri::AppHandle) -> Result<(), String> {
    use tauri_plugin_shell::ShellExt;

    // Never spawn a second sidecar over a live one.
    stop_sidecar(app);

    let sidecar = app
        .shell()
        .sidecar("wppconnect-server")
        .map_err(|e| format!("Failed to create sidecar command: {}", e))?
        .env("WPPCONNECT_SECRET", sidecar_token())
        .env("WPP_CATALOG_GRANT_KEY", catalog_grant_key());

    let (mut rx, child) = sidecar
        .spawn()
        .map_err(|e| format!("Failed to spawn sidecar: {}", e))?;

    // Log sidecar output in background
    tauri::async_runtime::spawn(async move {
        use tauri_plugin_shell::process::CommandEvent;
        while let Some(event) = rx.recv().await {
            match event {
                CommandEvent::Stdout(line) => {
                    log::info!("[WPPConnect] {}", String::from_utf8_lossy(&line));
                }
                CommandEvent::Stderr(line) => {
                    log::warn!("[WPPConnect] {}", String::from_utf8_lossy(&line));
                }
                CommandEvent::Terminated(payload) => {
                    log::warn!("[WPPConnect] Terminated with code: {:?}", payload.code);
                    SIDECAR_RUNNING.store(false, Ordering::SeqCst);
                }
                _ => {}
            }
        }
    });

    // Keep the child handle in managed state; dropping it leaked the process.
    if let Some(state) = app.try_state::<SidecarProcess>() {
        if let Ok(mut slot) = state.0.lock() {
            *slot = Some(child);
        }
    }

    SIDECAR_RUNNING.store(true, Ordering::SeqCst);
    Ok(())
}

/// Health monitoring loop - restarts sidecar if it crashes
#[cfg(desktop)]
async fn health_monitor_loop(app: tauri::AppHandle) {
    let mut consecutive_failures = 0;

    loop {
        tokio::time::sleep(Duration::from_secs(5)).await;

        if !SIDECAR_RUNNING.load(Ordering::SeqCst) {
            // Sidecar not running, try to start it
            log::info!("Sidecar not running, attempting to start...");
            match start_sidecar(&app) {
                Ok(_) => {
                    log::info!("Sidecar started successfully");
                    consecutive_failures = 0;
                    let _ = app.emit("sidecar-status", "started");
                }
                Err(e) => {
                    log::error!("Failed to start sidecar: {}", e);
                    consecutive_failures += 1;
                    let _ = app.emit("sidecar-status", "error");
                }
            }
            continue;
        }

        // Check health
        if check_sidecar_health().await {
            consecutive_failures = 0;
            let _ = app.emit("sidecar-status", "healthy");
        } else {
            consecutive_failures += 1;
            log::warn!("Sidecar health check failed ({} consecutive)", consecutive_failures);

            if consecutive_failures >= 3 {
                log::error!("Sidecar appears to be dead, marking for restart");
                SIDECAR_RUNNING.store(false, Ordering::SeqCst);
                let _ = app.emit("sidecar-status", "restarting");
            }
        }
    }
}

// ===========================================================================
// PocketBase process supervision
//
// The app used to ship without a database: only the WhatsApp sidecar was
// bundled, so an installed build opened a UI that could not save anything.
// PocketBase is now a bundled resource, started on the first free port the
// webview already probes, and stopped when the app exits.
// ===========================================================================

#[cfg(desktop)]
async fn check_pocketbase_health(port: u16) -> bool {
    let client = match reqwest::Client::builder()
        .timeout(Duration::from_millis(900))
        .build()
    {
        Ok(client) => client,
        Err(_) => return false,
    };

    match client
        .get(format!("http://127.0.0.1:{}/api/health", port))
        .send()
        .await
    {
        Ok(response) => response.status().is_success(),
        Err(_) => false,
    }
}

#[cfg(desktop)]
fn spawn_pocketbase(app: &tauri::AppHandle, port: u16) -> Result<Child, String> {
    use tauri::path::BaseDirectory;

    let exe_name = if cfg!(windows) { "pocketbase.exe" } else { "pocketbase" };
    let exe = app
        .path()
        .resolve(format!("pocketbase/{}", exe_name), BaseDirectory::Resource)
        .map_err(|e| format!("resolve PocketBase binary: {}", e))?;

    if !exe.exists() {
        return Err(format!(
            "PocketBase binary not found at {} (bundle it under src-tauri/resources/pocketbase)",
            exe.display()
        ));
    }

    let migrations = app
        .path()
        .resolve("pocketbase/pb_migrations", BaseDirectory::Resource)
        .map_err(|e| format!("resolve PocketBase migrations: {}", e))?;

    let hooks = app
        .path()
        .resolve("pocketbase/pb_hooks", BaseDirectory::Resource)
        .map_err(|e| format!("resolve PocketBase hooks: {}", e))?;

    let data_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("resolve app data dir: {}", e))?
        .join("pb_data");
    std::fs::create_dir_all(&data_dir).map_err(|e| format!("create data dir: {}", e))?;

    let mut command = Command::new(&exe);
    command
        .arg("serve")
        .arg(format!("--http=127.0.0.1:{}", port))
        .arg(format!("--dir={}", data_dir.display()))
        .arg(format!("--migrationsDir={}", migrations.display()))
        .arg(format!("--hooksDir={}", hooks.display()))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }

    command
        .spawn()
        .map_err(|e| format!("spawn PocketBase: {}", e))
}

/// Reuse a healthy instance when one exists (the dev launcher starts one), and
/// otherwise start PocketBase on the first port the frontend will probe.
#[cfg(desktop)]
async fn ensure_pocketbase(app: tauri::AppHandle) {
    for port in PB_PORTS {
        if check_pocketbase_health(port).await {
            if let Some(state) = app.try_state::<PocketBaseProcess>() {
                state.port.store(port, Ordering::SeqCst);
            }
            log::info!("PocketBase already healthy on port {}", port);
            let _ = app.emit("pocketbase-status", "healthy");
            return;
        }
    }

    for port in PB_PORTS {
        match spawn_pocketbase(&app, port) {
            Ok(mut child) => {
                let mut healthy = false;
                for _ in 0..40 {
                    tokio::time::sleep(Duration::from_millis(250)).await;
                    if check_pocketbase_health(port).await {
                        healthy = true;
                        break;
                    }
                }

                if healthy {
                    if let Some(state) = app.try_state::<PocketBaseProcess>() {
                        state.port.store(port, Ordering::SeqCst);
                        if let Ok(mut slot) = state.child.lock() {
                            *slot = Some(child);
                        }
                    }
                    log::info!("PocketBase started on port {}", port);
                    let _ = app.emit("pocketbase-status", "started");
                    return;
                }

                log::warn!("PocketBase on port {} did not become healthy", port);
                let _ = child.kill();
            }
            Err(e) => log::warn!("PocketBase could not start on port {}: {}", port, e),
        }
    }

    log::error!("No usable PocketBase port; the app will run without a database");
    let _ = app.emit("pocketbase-status", "error");
}

#[cfg(desktop)]
async fn pocketbase_monitor_loop(app: tauri::AppHandle) {
    let mut failures = 0;

    loop {
        tokio::time::sleep(Duration::from_secs(10)).await;

        let port = match app.try_state::<PocketBaseProcess>() {
            Some(state) => state.port.load(Ordering::SeqCst),
            None => continue,
        };
        if port == 0 {
            continue;
        }

        if check_pocketbase_health(port).await {
            failures = 0;
            continue;
        }

        failures += 1;
        log::warn!("PocketBase health check failed on port {} ({} consecutive)", port, failures);

        if failures >= 3 {
            if let Some(state) = app.try_state::<PocketBaseProcess>() {
                if let Ok(mut slot) = state.child.lock() {
                    if let Some(mut child) = slot.take() {
                        let _ = child.kill();
                    }
                }
                state.port.store(0, Ordering::SeqCst);
            }
            ensure_pocketbase(app.clone()).await;
            failures = 0;
        }
    }
}

#[cfg(desktop)]
fn stop_pocketbase(app: &tauri::AppHandle) {
    if let Some(state) = app.try_state::<PocketBaseProcess>() {
        if let Ok(mut slot) = state.child.lock() {
            if let Some(mut child) = slot.take() {
                let _ = child.kill();
            }
        }
        state.port.store(0, Ordering::SeqCst);
    }
}

/// Tauri command to get sidecar status
#[tauri::command]
async fn get_sidecar_status() -> Result<serde_json::Value, String> {
    #[cfg(mobile)]
    return Ok(serde_json::json!({
        "running": false,
        "healthy": false,
        "is_mobile": true
    }));

    #[cfg(desktop)]
    {
        let is_running = SIDECAR_RUNNING.load(Ordering::SeqCst);
        let is_healthy = if is_running {
            check_sidecar_health().await
        } else {
            false
        };

        Ok(serde_json::json!({
            "running": is_running,
            "healthy": is_healthy
        }))
    }
}

/// Tauri command to restart sidecar
#[tauri::command]
async fn restart_sidecar(_app: tauri::AppHandle) -> Result<String, String> {
    #[cfg(mobile)]
    return Ok("Sidecar is managed by host PC in mobile mode".to_string());

    #[cfg(desktop)]
    {
        // start_sidecar() stops and reaps the process it replaces.
        tokio::time::sleep(Duration::from_secs(2)).await;

        match start_sidecar(&_app) {
            Ok(()) => Ok("Sidecar restarted".to_string()),
            Err(e) => Err(e),
        }
    }
}

/// Tauri command to report which PocketBase port the app is using, if any.
#[tauri::command]
async fn get_pocketbase_status(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    #[cfg(mobile)]
    return Ok(serde_json::json!({ "managed": false, "is_mobile": true }));

    #[cfg(desktop)]
    {
        let port = app
            .try_state::<PocketBaseProcess>()
            .map(|state| state.port.load(Ordering::SeqCst))
            .unwrap_or(0);

        Ok(serde_json::json!({
            "managed": true,
            "port": port,
            "healthy": if port == 0 { false } else { check_pocketbase_health(port).await }
        }))
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_shell::init());

    #[cfg(desktop)]
    let builder = builder
        .manage(PocketBaseProcess::default())
        .manage(NextServerProcess::default())
        .manage(SidecarProcess::default())
        // The sidecar token must exist on every document, including after the
        // webview is navigated to the bundled Next server. Injecting it from a
        // page-load hook (rather than a one-off eval before navigation, which
        // the navigation wiped) keeps it available to the app (AI-SYS-15) —
        // but only the app's own origin may receive it (SIDE-1).
        .on_page_load(|webview, payload| {
            if !matches!(payload.event(), tauri::webview::PageLoadEvent::Started) {
                return;
            }
            if !is_trusted_frontend_origin(payload.url()) {
                log::warn!(
                    "Not injecting the sidecar token: {} is outside the app origin",
                    payload.url()
                );
                return;
            }
            let script = format!("window.__WPPCONNECT_SECRET__ = {:?};", sidecar_token());
            if let Err(e) = webview.eval(script) {
                log::warn!("Could not inject the sidecar token into the webview: {}", e);
            }
        });

    let app = builder
        .setup(|app| {
            // Setup logging
            if cfg!(debug_assertions) {
                app.handle().plugin(
                    tauri_plugin_log::Builder::default()
                        .level(log::LevelFilter::Info)
                        .build(),
                )?;
            }

            #[cfg(desktop)]
            {
                // Start sidecar on app launch
                let app_handle = app.handle().clone();
                match start_sidecar(&app_handle) {
                    Ok(()) => log::info!("WPPConnect sidecar started"),
                    Err(e) => log::warn!("Failed to start sidecar: {} (will retry)", e),
                }

                // Start health monitoring loop
                let app_handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    health_monitor_loop(app_handle).await;
                });

                // Start PocketBase (or reuse the dev instance), then supervise it
                let pb_handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    ensure_pocketbase(pb_handle).await;
                });

                let pb_monitor_handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    pocketbase_monitor_loop(pb_monitor_handle).await;
                });

                // Server-backed release: start the bundled Next server, then
                // point the webview at it once it answers. In dev the window is
                // already on the Next dev server, so this is a no-op.
                let next_handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    let ready = ensure_next_server(next_handle.clone()).await;
                    if ready {
                        if let Some(window) = next_handle.get_webview_window("main") {
                            let script = format!(
                                "if (location.port !== '{}') {{ location.replace('http://127.0.0.1:{}/'); }}",
                                NEXT_SERVER_PORT, NEXT_SERVER_PORT
                            );
                            let _ = window.eval(&script);
                        }
                    }
                });
            }

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_sidecar_status,
            restart_sidecar,
            get_pocketbase_status
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    app.run(|app_handle, event| {
        #[cfg(desktop)]
        if let RunEvent::Exit = event {
            stop_sidecar(app_handle);
            stop_pocketbase(app_handle);
            stop_next_server(app_handle);
        }
        #[cfg(not(desktop))]
        let _ = (app_handle, event);
    });
}
