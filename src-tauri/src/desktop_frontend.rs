use std::io;
use std::net::{Ipv4Addr, TcpListener};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use socket2::{Domain, Socket, Type};
use subtle::ConstantTimeEq;
use tauri::utils::config::FrontendDist;
use tauri::{Manager, WebviewWindowBuilder};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener as AsyncListener, TcpStream};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{Mutex as AsyncMutex, Semaphore};

pub(crate) const PORT: u16 = 3211;
const ORIGIN: &str = "http://127.0.0.1:3211";
const CONNECT_TIMEOUT: Duration = Duration::from_secs(3);

#[derive(Default)]
pub(crate) struct NextProcess(Mutex<Option<Child>>);

/// Keep exclusive ownership of the WebView's origin while the shell is running,
/// even if the Next process dies. Never attach to an existing listener.
fn listen(port: u16) -> io::Result<TcpListener> {
    let socket = Socket::new(Domain::IPV4, Type::STREAM, None)?;
    #[cfg(unix)]
    socket.set_reuse_address(true)?;
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawSocket;
        use windows_sys::Win32::Networking::WinSock::{
            setsockopt, SOCKET_ERROR, SOL_SOCKET, SO_EXCLUSIVEADDRUSE,
        };

        let enabled = 1i32;
        // Set before bind so another Windows socket cannot share this address.
        let result = unsafe {
            setsockopt(
                socket.as_raw_socket() as _,
                SOL_SOCKET,
                SO_EXCLUSIVEADDRUSE,
                (&enabled as *const i32).cast(),
                std::mem::size_of_val(&enabled) as i32,
            )
        };
        if result == SOCKET_ERROR {
            let code = unsafe { windows_sys::Win32::Networking::WinSock::WSAGetLastError() };
            return Err(io::Error::from_raw_os_error(code));
        }
    }
    socket.bind(&std::net::SocketAddr::from((Ipv4Addr::LOCALHOST, port)).into())?;
    socket.listen(128)?;
    socket.set_nonblocking(true)?;
    Ok(socket.into())
}

async fn relay(mut browser: TcpStream, stdin: Arc<AsyncMutex<ChildStdin>>) -> io::Result<()> {
    // Ask the child over its private stdin to connect back. The one-use ticket
    // authenticates this exact TCP stream before any browser bytes are sent.
    let callback = listen(0)?;
    let port = callback.local_addr()?.port();
    let callback = AsyncListener::from_std(callback)?;
    let mut ticket = [0u8; 32];
    if !super::fill_os_random(&mut ticket) {
        return Err(io::Error::other(
            "could not generate frontend connection ticket",
        ));
    }
    let mut message = format!("{port} ");
    for byte in ticket {
        use std::fmt::Write;
        let _ = write!(message, "{byte:02x}");
    }
    message.push('\n');

    stdin.lock().await.write_all(message.as_bytes()).await?;
    let mut next = tokio::time::timeout(CONNECT_TIMEOUT, async {
        let (mut socket, _) = callback.accept().await?;
        let mut presented = [0u8; 32];
        socket.read_exact(&mut presented).await?;
        if !bool::from(presented.ct_eq(&ticket)) {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "invalid frontend connection ticket",
            ));
        }
        Ok::<_, io::Error>(socket)
    })
    .await??;

    drop(callback);
    tokio::io::copy_bidirectional(&mut browser, &mut next).await?;
    Ok(())
}

async fn serve(listener: TcpListener, stdin: ChildStdin) {
    let listener = AsyncListener::from_std(listener).expect("configured nonblocking listener");
    let stdin = Arc::new(AsyncMutex::new(stdin));
    let slots = Arc::new(Semaphore::new(128));
    loop {
        match listener.accept().await {
            Ok((socket, _)) => {
                if let Ok(slot) = slots.clone().try_acquire_owned() {
                    let stdin = stdin.clone();
                    tauri::async_runtime::spawn(async move {
                        let _slot = slot;
                        if let Err(error) = relay(socket, stdin).await {
                            log::debug!("Desktop frontend connection failed: {error}");
                        }
                    });
                }
            }
            Err(error) => {
                log::warn!("Desktop frontend accept failed: {error}");
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        }
    }
}

pub(crate) fn start(app: &tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    // Tauri uses frontendDist to recognize this origin for native commands.
    if !matches!(&app.config().build.frontend_dist, Some(FrontendDist::Url(url)) if url.as_str().trim_end_matches('/') == ORIGIN)
    {
        return Err("Unexpected desktop frontend URL".into());
    }
    let listener = listen(PORT).map_err(|err| {
        io::Error::new(
            err.kind(),
            format!("Cannot own desktop frontend listener {ORIGIN}: {err}"),
        )
    })?;
    let entry = app
        .path()
        .resolve("server/desktop.js", tauri::path::BaseDirectory::Resource)?;
    if !entry.is_file() {
        return Err(format!("Bundled desktop frontend is missing: {}", entry.display()).into());
    }

    let node = std::env::var_os("NEXT_NODE_BIN").unwrap_or_else(|| "node".into());
    let mut command = Command::new(node);
    command
        .arg(entry)
        .env("PORT", PORT.to_string())
        .env("HOSTNAME", "127.0.0.1")
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::null())
        .kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW

    // Enter Tauri's Tokio runtime before spawning the async child.
    let runtime = tauri::async_runtime::handle();
    let guard = runtime.inner().enter();
    let mut next = command.spawn()?;
    let stdin = next.stdin.take().expect("piped Next stdin");
    drop(guard);
    *app.state::<NextProcess>().0.lock().unwrap() = Some(next);

    tauri::async_runtime::spawn(serve(listener, stdin));
    tauri::async_runtime::spawn(await_frontend(app.handle().clone()));
    Ok(())
}

async fn await_frontend(app: tauri::AppHandle) {
    let ready = tokio::time::timeout(Duration::from_secs(30), async {
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(2))
            .build()?;
        loop {
            if let Ok(response) = client.get(ORIGIN).send().await {
                if response.status().is_success() || response.status().is_redirection() {
                    return Ok::<_, reqwest::Error>(());
                }
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
    })
    .await;

    if !matches!(ready, Ok(Ok(()))) {
        log::error!("Bundled desktop frontend did not start");
        app.exit(1);
        return;
    }

    let main_thread_app = app.clone();
    if let Err(error) = app.run_on_main_thread(move || {
        if let Err(error) = open_release_window(&main_thread_app) {
            log::error!("Cannot open desktop frontend: {error}");
            main_thread_app.exit(1);
        }
    }) {
        log::error!("Cannot schedule desktop frontend: {error}");
        app.exit(1);
    }
}

fn open_release_window(app: &tauri::AppHandle) -> tauri::Result<()> {
    let script = format!(
        "if (window === window.top && window.location.origin === {ORIGIN:?}) {{ window.__WPPCONNECT_SECRET__ = {:?}; }}",
        super::sidecar_token()
    );
    WebviewWindowBuilder::from_config(app, &app.config().app.windows[0])?
        .initialization_script(script)
        .build()?;
    Ok(())
}

pub(crate) fn stop(app: &tauri::AppHandle) {
    if let Some(mut child) = app.state::<NextProcess>().0.lock().unwrap().take() {
        let _ = child.start_kill();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::SocketAddr;

    #[test]
    fn frontend_listener_excludes_other_binders() {
        let listener = listen(0).unwrap();
        let address = listener.local_addr().unwrap();
        assert_eq!(address.ip(), Ipv4Addr::LOCALHOST);
        assert!(listen(address.port()).is_err());
    }

    #[test]
    fn relay_only_forwards_to_the_child_with_the_connection_ticket() {
        tauri::async_runtime::block_on(async {
            let frontend = listen(0).unwrap();
            let address = frontend.local_addr().unwrap();
            let node = std::env::var_os("NEXT_NODE_BIN").unwrap_or_else(|| "node".into());
            let mut child = Command::new(node)
                .args([
                    "-e",
                    r#"
                    const net = require('node:net');
                    const readline = require('node:readline');
                    let first = true;
                    readline.createInterface({ input: process.stdin }).on('line', (line) => {
                        const [port, hex] = line.split(' ');
                        const ticket = Buffer.from(hex, 'hex');
                        const socket = net.createConnection(Number(port), '127.0.0.1');
                        const valid = !first;
                        first = false;
                        if (!valid) ticket[0] ^= 1;
                        socket.once('connect', () => socket.write(ticket));
                        if (valid) socket.on('data', (data) => socket.end(data));
                        socket.on('error', () => socket.destroy());
                    });
                "#,
                ])
                .stdin(std::process::Stdio::piped())
                .kill_on_drop(true)
                .spawn()
                .unwrap();

            let task = tauri::async_runtime::spawn(serve(frontend, child.stdin.take().unwrap()));
            tokio::time::timeout(Duration::from_secs(10), async {
                let mut rejected = TcpStream::connect(address).await.unwrap();
                let _ = rejected.write_all(b"only for authenticated child").await;
                let mut response = Vec::new();
                let _ = rejected.read_to_end(&mut response).await;
                assert!(response.is_empty());

                let mut accepted = TcpStream::connect(address).await.unwrap();
                accepted.write_all(b"authenticated stream").await.unwrap();
                let mut response = Vec::new();
                accepted.read_to_end(&mut response).await.unwrap();
                assert_eq!(response, b"authenticated stream");

                child.kill().await.unwrap();
                assert!(
                    TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, address.port())))
                        .is_err()
                );
            })
            .await
            .unwrap();
            task.abort();
        });
    }
}
