mod gateway;
mod ipc;
mod privacy;
mod supervisor;

use halo_pty::PtyManager;
use halo_sandbox::detect_capabilities;
use halo_vault::SecretVault;
use std::path::PathBuf;
use std::sync::Arc;
use tokio::sync::watch;

fn default_socket_path() -> PathBuf {
    if let Some(dir) = std::env::var_os("XDG_RUNTIME_DIR").filter(|v| !v.is_empty()) {
        return PathBuf::from(dir).join("halo").join("halo-daemon.sock");
    }
    #[cfg(unix)]
    {
        let euid = unsafe { libc::geteuid() };
        PathBuf::from(format!("/tmp/halo-uid-{euid}")).join("halo-daemon.sock")
    }
    #[cfg(not(unix))]
    {
        std::env::temp_dir().join("halo").join("halo-daemon.sock")
    }
}

async fn wait_for_shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        if let Ok(mut sigterm) = signal(SignalKind::terminate()) {
            tokio::select! {
                _ = tokio::signal::ctrl_c() => {}
                _ = sigterm.recv() => {}
            }
            return;
        }
    }
    let _ = tokio::signal::ctrl_c().await;
}

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().collect();
    let subcmd = args.get(1).map(String::as_str).unwrap_or("serve");

    match subcmd {
        "--version" | "-V" | "version" => {
            println!("halo-daemon {}", env!("CARGO_PKG_VERSION"));
            return;
        }
        "probe" => {
            let caps = detect_capabilities();
            println!(
                "{}",
                serde_json::to_string_pretty(&caps).expect("serialize capabilities")
            );
            return;
        }
        "serve" => {}
        other => {
            eprintln!("Unknown subcommand: {other}\nUsage: halo-daemon [serve --socket <path> | probe | version]");
            std::process::exit(2);
        }
    }

    let mut socket_path = default_socket_path();
    let mut i = 2;
    while i < args.len() {
        if args[i] == "--socket" && i + 1 < args.len() {
            socket_path = PathBuf::from(&args[i + 1]);
            i += 2;
        } else {
            i += 1;
        }
    }

    let vault = Arc::new(SecretVault::new());
    let running_gateway = gateway::start_gateway(Arc::clone(&vault))
        .await
        .expect("failed to start loopback credential gateway");
    let capabilities = detect_capabilities();
    let supervisor = Arc::new(supervisor::SessionSupervisor::new(
        Arc::clone(&vault),
        running_gateway.origin.clone(),
    ));
    supervisor.set_privacy_revoker(Arc::clone(&running_gateway.privacy_revoker));
    let (shutdown_tx, shutdown_rx) = watch::channel(false);

    let signal_tx = shutdown_tx.clone();
    let signal_task = tokio::spawn(async move {
        wait_for_shutdown_signal().await;
        let _ = signal_tx.send(true);
    });

    let ctx = Arc::new(ipc::DaemonContext {
        version: env!("CARGO_PKG_VERSION").to_string(),
        gateway_origin: running_gateway.origin.clone(),
        gateway_client: running_gateway.client_holder.clone(),
        capabilities,
        vault,
        supervisor,
        ptys: Arc::new(PtyManager::new()),
        shutdown_tx,
    });

    #[cfg(unix)]
    let serve_res = ipc::serve_unix(&socket_path, Arc::clone(&ctx), shutdown_rx).await;
    #[cfg(not(unix))]
    let serve_res = {
        let _ = socket_path;
        ipc::serve_tcp_loopback(0, Arc::clone(&ctx), shutdown_rx).await
    };

    signal_task.abort();
    ctx.supervisor.kill_all();
    ctx.ptys.kill_all();
    running_gateway.task.abort();
    #[cfg(unix)]
    {
        let _ = std::fs::remove_file(&socket_path);
    }
    if let Err(err) = serve_res {
        eprintln!("halo-daemon failed: {err}");
        std::process::exit(1);
    }
}
