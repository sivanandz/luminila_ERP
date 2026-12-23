#[cfg(desktop)]
use std::process::{Child, Command, Stdio};
#[cfg(desktop)]
use std::sync::atomic::{AtomicBool, Ordering};
#[cfg(desktop)]
use std::sync::{Arc, Mutex};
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

#[cfg(desktop)]
mod desktop_frontend;

/// Owns the PocketBase child process so the app can stop it on exit.
#[cfg(desktop)]
#[derive(Default)]
struct PocketBaseProcess {
    child: Mutex<Option<(u16, Child)>>,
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
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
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

    let exe_name = if cfg!(windows) {
        "pocketbase.exe"
    } else {
        "pocketbase"
    };
    let (exe, migrations) = if cfg!(dev) {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../pocketbase");
        (root.join(exe_name), root.join("pb_migrations"))
    } else {
        let exe = app
            .path()
            .resolve(format!("pocketbase/{exe_name}"), BaseDirectory::Resource)
            .map_err(|e| format!("resolve PocketBase binary: {}", e))?;
        let migrations = app
            .path()
            .resolve("pocketbase/pb_migrations", BaseDirectory::Resource)
            .map_err(|e| format!("resolve PocketBase migrations: {}", e))?;
        (exe, migrations)
    };

    if !exe.exists() {
        return Err(format!(
            "PocketBase binary not found at {} (bundle it under src-tauri/resources/pocketbase)",
            exe.display()
        ));
    }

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
        .env("NO_COLOR", "1")
        .env("NO_COLOR", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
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

#[cfg(desktop)]
fn watch_startup_output(child: &mut Child, banner: String) -> Arc<AtomicBool> {
    use std::io::{BufRead, BufReader};

    let bound = Arc::new(AtomicBool::new(false));
    if let Some(stdout) = child.stdout.take() {
        let bound = bound.clone();
        std::thread::spawn(move || {
            // Keep draining stdout after startup so the child cannot block on logging.
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                if line.trim_end().ends_with(&banner) {
                    bound.store(true, Ordering::Release);
                }
            }
        });
    }
    bound
}

#[cfg(desktop)]
fn child_is_running(child: &mut Child) -> bool {
    matches!(child.try_wait(), Ok(None))
}

#[cfg(desktop)]
fn published_pocketbase_port(app: &tauri::AppHandle) -> Option<u16> {
    let state = app.try_state::<PocketBaseProcess>()?;
    let mut slot = state.child.lock().ok()?;
    let (port, child) = slot.as_mut()?;
    child_is_running(child).then_some(*port)
}

#[cfg(desktop)]
async fn start_pocketbase(app: &tauri::AppHandle, port: u16) -> Option<u16> {
    let state = app.try_state::<PocketBaseProcess>()?;
    let mut child = match spawn_pocketbase(app, port) {
        Ok(child) => child,
        Err(error) => {
            log::error!("{}", error);
            return None;
        }
    };
    // PocketBase 0.25 prints this banner to its own stdout only after net.Listen
    // succeeds. A health response can establish readiness only after that signal.
    let bound = watch_startup_output(
        &mut child,
        format!(" Server started at http://127.0.0.1:{port}"),
    );

    for _ in 0..60 {
        if !child_is_running(&mut child) {
            break;
        }
        if bound.load(Ordering::Acquire)
            && check_pocketbase_health(port).await
            && child_is_running(&mut child)
        {
            if let Ok(mut slot) = state.child.lock() {
                *slot = Some((port, child));
                let _ = app.emit("pocketbase-status", "started");
                return Some(port);
            }
            break;
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    let _ = child.kill();
    let _ = child.wait();
    log::error!("The bundled PocketBase could not start on port {}", port);
    let _ = app.emit("pocketbase-status", "error");
    None
}

#[cfg(desktop)]
async fn pocketbase_monitor_loop(app: tauri::AppHandle, port: u16) {
    let mut failures = 0;
    loop {
        tokio::time::sleep(Duration::from_secs(10)).await;
        if published_pocketbase_port(&app).is_some() && check_pocketbase_health(port).await {
            failures = 0;
            continue;
        }
        failures += 1;
        if failures >= 3 {
            stop_pocketbase(&app);
            // The Next server has this port in its environment. Never move the
            // browser to a different endpoint behind the server's back.
            if start_pocketbase(&app, port).await.is_none() {
                app.exit(1);
                return;
            }
            failures = 0;
        }
    }
}

#[cfg(desktop)]
fn stop_pocketbase(app: &tauri::AppHandle) {
    if let Some(state) = app.try_state::<PocketBaseProcess>() {
        if let Ok(mut slot) = state.child.lock() {
            if let Some((_, mut child)) = slot.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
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

/// Origins allowed to receive native data: the desktop frontend listener and
/// the Tauri asset scheme. Any other URL means the webview left the app.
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
    matches!(url.port_or_known_default(), Some(desktop_frontend::PORT))
}

/// Return the endpoint only while the owned process is alive.
#[tauri::command]
async fn get_pocketbase_status(
    webview: tauri::Webview,
    app: tauri::AppHandle,
) -> Result<serde_json::Value, String> {
    #[cfg(mobile)]
    return Ok(serde_json::json!({ "managed": false, "is_mobile": true }));

    #[cfg(desktop)]
    {
        let url = webview.url().map_err(|error| error.to_string())?;
        if webview.label() != "main" || !is_trusted_frontend_origin(&url) {
            return Err("PocketBase endpoint is only available to the app frontend".into());
        }
        Ok(serde_json::json!({ "managed": true, "port": published_pocketbase_port(&app) }))
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_shell::init());

    #[cfg(desktop)]
    let builder = builder
        .manage(PocketBaseProcess::default())
        .manage(desktop_frontend::NextProcess::default())
        .manage(SidecarProcess::default());

    let context = tauri::generate_context!();
    #[cfg(desktop)]
    let context = {
        let mut context = context;
        if !tauri::is_dev() {
            // Tauri normally creates configured windows before calling setup.
            // The release window must wait until the shell owns the listener.
            for window in &mut context.config_mut().app.windows {
                window.create = false;
            }
        }
        context
    };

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
                // Dev uses the launcher and its authenticated sidecar-token API.
                if !tauri::is_dev() {
                    desktop_frontend::start(app)?;
                    let app_handle = app.handle().clone();
                    match start_sidecar(&app_handle) {
                        Ok(()) => log::info!("WPPConnect sidecar started"),
                        Err(e) => log::warn!("Failed to start sidecar: {} (will retry)", e),
                    }

                    tauri::async_runtime::spawn(health_monitor_loop(app_handle));
                }

                // Let the OS choose an unused loopback port, then require the
                // spawned child to confirm it won the bind before publishing it.
                let handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    let port = std::net::TcpListener::bind(("127.0.0.1", 0))
                        .and_then(|socket| socket.local_addr())
                        .map(|address| address.port());
                    let port = match port {
                        Ok(port) => port,
                        Err(error) => {
                            log::error!("Could not allocate a PocketBase port: {}", error);
                            handle.exit(1);
                            return;
                        }
                    };
                    let Some(port) = start_pocketbase(&handle, port).await else {
                        handle.exit(1);
                        return;
                    };
                    let config = &handle.config().app.windows[0];
                    if let Err(error) = tauri::WebviewWindowBuilder::from_config(&handle, config)
                        .and_then(|window| window.build())
                    {
                        log::error!("Could not open the desktop window: {}", error);
                        handle.exit(1);
                        return;
                    }
                    pocketbase_monitor_loop(handle, port).await;
                });
            }

            #[cfg(mobile)]
            tauri::WebviewWindowBuilder::from_config(app.handle(), &app.config().app.windows[0])?
                .build()?;

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_sidecar_status,
            restart_sidecar,
            get_pocketbase_status
        ])
        .build(context)
        .expect("error while building tauri application");

    app.run(|app_handle, event| {
        #[cfg(desktop)]
        if let RunEvent::Exit = event {
            stop_sidecar(app_handle);
            stop_pocketbase(app_handle);
            desktop_frontend::stop(app_handle);
        }
        #[cfg(not(desktop))]
        let _ = (app_handle, event);
    });
}
