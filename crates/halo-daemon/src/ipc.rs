use crate::gateway::build_http_client;
use crate::supervisor::{SessionEvent, SessionSupervisor};
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use halo_protocol::{
    AttachPtyParams, AttachPtyResult, AttachSessionParams, AttachSessionResult, KillPtyParams,
    KillSessionParams, PingResult, PlatformCapabilities, ResizePtyParams, RpcNotification,
    RpcRequest, RpcResponse, SetProxyParams, SpawnPtyParams, SpawnSessionParams,
    VaultDeleteParams, VaultPutParams, WritePtyParams, WriteSessionParams, PROTOCOL_VERSION,
};
use halo_pty::{PtyEvent, PtyManager};
use halo_vault::SecretVault;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, RwLock};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::sync::{broadcast, mpsc, watch};
use tokio::task::JoinHandle;

pub struct DaemonContext {
    pub version: String,
    pub gateway_origin: String,
    pub gateway_client: Arc<RwLock<reqwest::Client>>,
    pub capabilities: PlatformCapabilities,
    pub vault: Arc<SecretVault>,
    pub supervisor: Arc<SessionSupervisor>,
    pub ptys: Arc<PtyManager>,
    pub shutdown_tx: watch::Sender<bool>,
}

#[cfg(unix)]
pub async fn serve_unix(
    socket_path: &Path,
    ctx: Arc<DaemonContext>,
    mut shutdown_rx: watch::Receiver<bool>,
) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    use tokio::net::UnixListener;

    if let Some(parent) = socket_path.parent() {
        std::fs::create_dir_all(parent)?;
        let _ = std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700));
    }
    if socket_path.exists() {
        let _ = std::fs::remove_file(socket_path);
    }

    let listener = UnixListener::bind(socket_path)?;
    let _ = std::fs::set_permissions(socket_path, std::fs::Permissions::from_mode(0o600));

    println!(
        "{}",
        json!({
            "ready": true,
            "pid": std::process::id(),
            "socket": socket_path.display().to_string(),
            "gatewayOrigin": ctx.gateway_origin,
            "capabilities": ctx.capabilities,
        })
    );

    loop {
        tokio::select! {
            _ = shutdown_rx.changed() => {
                if *shutdown_rx.borrow() {
                    break;
                }
            }
            accepted = listener.accept() => {
                let Ok((stream, _)) = accepted else { break };
                let ctx = Arc::clone(&ctx);
                tokio::spawn(async move {
                    let (read_half, write_half) = stream.into_split();
                    handle_connection(read_half, write_half, ctx).await;
                });
            }
        }
    }

    let _ = std::fs::remove_file(socket_path);
    Ok(())
}

#[cfg(not(unix))]
pub async fn serve_tcp_loopback(
    port: u16,
    ctx: Arc<DaemonContext>,
    mut shutdown_rx: watch::Receiver<bool>,
) -> std::io::Result<()> {
    use tokio::net::TcpListener;
    let listener = TcpListener::bind(("127.0.0.1", port)).await?;
    let addr = listener.local_addr()?;

    println!(
        "{}",
        json!({
            "ready": true,
            "pid": std::process::id(),
            "tcp": format!("127.0.0.1:{}", addr.port()),
            "gatewayOrigin": ctx.gateway_origin,
            "capabilities": ctx.capabilities,
        })
    );

    loop {
        tokio::select! {
            _ = shutdown_rx.changed() => {
                if *shutdown_rx.borrow() {
                    break;
                }
            }
            accepted = listener.accept() => {
                let Ok((stream, _)) = accepted else { break };
                let ctx = Arc::clone(&ctx);
                tokio::spawn(async move {
                    let (read_half, write_half) = stream.into_split();
                    handle_connection(read_half, write_half, ctx).await;
                });
            }
        }
    }
    Ok(())
}

async fn handle_connection<R, W>(reader: R, mut writer: W, ctx: Arc<DaemonContext>)
where
    R: AsyncRead + Unpin + Send + 'static,
    W: AsyncWrite + Unpin + Send + 'static,
{
    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<String>();

    let write_task = tokio::spawn(async move {
        while let Some(line) = out_rx.recv().await {
            if writer.write_all(line.as_bytes()).await.is_err() {
                break;
            }
            if writer.write_all(b"\n").await.is_err() {
                break;
            }
            if writer.flush().await.is_err() {
                break;
            }
        }
    });

    let mut session_subs: HashMap<String, JoinHandle<()>> = HashMap::new();
    let mut pty_subs: HashMap<String, JoinHandle<()>> = HashMap::new();
    let mut lines = BufReader::new(reader).lines();

    let mut shutdown_requested = false;
    while let Ok(Some(line)) = lines.next_line().await {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let req: RpcRequest = match serde_json::from_str(trimmed) {
            Ok(r) => r,
            Err(err) => {
                let resp = RpcResponse::err(Value::Null, -32700, format!("parse error: {err}"));
                let _ = out_tx.send(serde_json::to_string(&resp).unwrap_or_default());
                continue;
            }
        };

        let is_shutdown = req.method == "daemon.shutdown";
        let response =
            dispatch_request(&req, &ctx, &out_tx, &mut session_subs, &mut pty_subs).await;
        if let Ok(encoded) = serde_json::to_string(&response) {
            if out_tx.send(encoded).is_err() {
                if is_shutdown {
                    shutdown_requested = true;
                }
                break;
            }
        }
        if is_shutdown {
            shutdown_requested = true;
            break;
        }
    }

    for (_, handle) in session_subs.drain() {
        handle.abort();
    }
    for (_, handle) in pty_subs.drain() {
        handle.abort();
    }
    drop(out_tx);
    let _ = write_task.await;
    if shutdown_requested {
        let _ = ctx.shutdown_tx.send(true);
    }
}

async fn dispatch_request(
    req: &RpcRequest,
    ctx: &Arc<DaemonContext>,
    out_tx: &mpsc::UnboundedSender<String>,
    session_subs: &mut HashMap<String, JoinHandle<()>>,
    pty_subs: &mut HashMap<String, JoinHandle<()>>,
) -> RpcResponse {
    match req.method.as_str() {
        "daemon.ping" => {
            let result = PingResult {
                version: ctx.version.clone(),
                protocol_version: PROTOCOL_VERSION,
                pid: std::process::id(),
                gateway_origin: ctx.gateway_origin.clone(),
                capabilities: ctx.capabilities.clone(),
            };
            RpcResponse::ok(req.id.clone(), serde_json::to_value(result).unwrap())
        }
        "daemon.setProxy" => {
            let params: SetProxyParams = match serde_json::from_value(req.params.clone()) {
                Ok(p) => p,
                Err(err) => return RpcResponse::err(req.id.clone(), -32602, err.to_string()),
            };
            match build_http_client(params.http_proxy.as_deref()) {
                Ok(new_client) => {
                    *ctx.gateway_client
                        .write()
                        .expect("gateway client lock poisoned") = new_client;
                    RpcResponse::ok(req.id.clone(), json!({ "ok": true }))
                }
                Err(err) => RpcResponse::err(req.id.clone(), -32006, err.to_string()),
            }
        }
        "daemon.shutdown" => {
            ctx.supervisor.kill_all();
            ctx.ptys.kill_all();
            RpcResponse::ok(req.id.clone(), json!({ "ok": true }))
        }
        "vault.put" => {
            let params: VaultPutParams = match serde_json::from_value(req.params.clone()) {
                Ok(p) => p,
                Err(err) => return RpcResponse::err(req.id.clone(), -32602, err.to_string()),
            };
            match ctx.vault.put_secret(params.secret_id, params.value) {
                Ok(()) => RpcResponse::ok(req.id.clone(), json!({ "ok": true })),
                Err(err) => RpcResponse::err(req.id.clone(), -32001, err.to_string()),
            }
        }
        "vault.delete" => {
            let params: VaultDeleteParams = match serde_json::from_value(req.params.clone()) {
                Ok(p) => p,
                Err(err) => return RpcResponse::err(req.id.clone(), -32602, err.to_string()),
            };
            let deleted = ctx.vault.delete_secret(&params.secret_id);
            RpcResponse::ok(req.id.clone(), json!({ "deleted": deleted }))
        }
        "vault.list" => {
            let ids = ctx.vault.list_secret_ids();
            RpcResponse::ok(req.id.clone(), json!({ "secretIds": ids }))
        }
        "session.spawn" => {
            let params: SpawnSessionParams = match serde_json::from_value(req.params.clone()) {
                Ok(p) => p,
                Err(err) => return RpcResponse::err(req.id.clone(), -32602, err.to_string()),
            };
            match ctx.supervisor.spawn(params).await {
                Ok(info) => RpcResponse::ok(req.id.clone(), serde_json::to_value(info).unwrap()),
                Err(err) => RpcResponse::err(req.id.clone(), -32002, err.to_string()),
            }
        }
        "session.attach" => {
            let params: AttachSessionParams = match serde_json::from_value(req.params.clone()) {
                Ok(p) => p,
                Err(err) => return RpcResponse::err(req.id.clone(), -32602, err.to_string()),
            };
            match ctx.supervisor.attach(&params.session_id, params.after_seq) {
                Ok((session, replayed, mut rx)) => {
                    let last_replayed_seq = replayed
                        .last()
                        .map(|c| c.seq)
                        .unwrap_or(params.after_seq);
                    if let Some(prev) = session_subs.remove(&params.session_id) {
                        prev.abort();
                    }
                    let tx = out_tx.clone();
                    let sub_handle = tokio::spawn(async move {
                        loop {
                            match rx.recv().await {
                                Ok(SessionEvent::Output(chunk)) => {
                                    if chunk.seq <= last_replayed_seq {
                                        continue;
                                    }
                                    let notif = RpcNotification {
                                        method: "session.output".into(),
                                        params: serde_json::to_value(chunk).unwrap(),
                                    };
                                    if let Ok(line) = serde_json::to_string(&notif) {
                                        if tx.send(line).is_err() {
                                            break;
                                        }
                                    }
                                }
                                Ok(SessionEvent::Exit(exit_ev)) => {
                                    let notif = RpcNotification {
                                        method: "session.exit".into(),
                                        params: serde_json::to_value(exit_ev).unwrap(),
                                    };
                                    if let Ok(line) = serde_json::to_string(&notif) {
                                        let _ = tx.send(line);
                                    }
                                    break;
                                }
                                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                                Err(broadcast::error::RecvError::Closed) => break,
                            }
                        }
                    });
                    session_subs.insert(params.session_id, sub_handle);
                    let result = AttachSessionResult { session, replayed };
                    RpcResponse::ok(req.id.clone(), serde_json::to_value(result).unwrap())
                }
                Err(err) => RpcResponse::err(req.id.clone(), -32003, err.to_string()),
            }
        }
        "session.detach" => {
            let session_id = req
                .params
                .get("sessionId")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let detached = session_subs.remove(session_id).map(|h| h.abort()).is_some();
            RpcResponse::ok(req.id.clone(), json!({ "detached": detached }))
        }
        "session.write" => {
            let params: WriteSessionParams = match serde_json::from_value(req.params.clone()) {
                Ok(p) => p,
                Err(err) => return RpcResponse::err(req.id.clone(), -32602, err.to_string()),
            };
            let decoded = match BASE64.decode(&params.data_base64) {
                Ok(b) => b,
                Err(err) => return RpcResponse::err(req.id.clone(), -32602, err.to_string()),
            };
            match ctx
                .supervisor
                .write(&params.session_id, &decoded, params.close_stdin)
                .await
            {
                Ok(()) => RpcResponse::ok(req.id.clone(), json!({ "ok": true })),
                Err(err) => RpcResponse::err(req.id.clone(), -32004, err.to_string()),
            }
        }
        "session.kill" => {
            let params: KillSessionParams = match serde_json::from_value(req.params.clone()) {
                Ok(p) => p,
                Err(err) => return RpcResponse::err(req.id.clone(), -32602, err.to_string()),
            };
            match ctx.supervisor.kill(&params.session_id, params.force) {
                Ok(info) => RpcResponse::ok(req.id.clone(), serde_json::to_value(info).unwrap()),
                Err(err) => RpcResponse::err(req.id.clone(), -32005, err.to_string()),
            }
        }
        "session.list" => {
            let list = ctx.supervisor.list();
            RpcResponse::ok(req.id.clone(), json!({ "sessions": list }))
        }
        "pty.spawn" => {
            let params: SpawnPtyParams = match serde_json::from_value(req.params.clone()) {
                Ok(p) => p,
                Err(err) => return RpcResponse::err(req.id.clone(), -32602, err.to_string()),
            };
            match ctx.ptys.spawn(params) {
                Ok(info) => RpcResponse::ok(req.id.clone(), serde_json::to_value(info).unwrap()),
                Err(err) => RpcResponse::err(req.id.clone(), -32010, err.to_string()),
            }
        }
        "pty.attach" => {
            let params: AttachPtyParams = match serde_json::from_value(req.params.clone()) {
                Ok(p) => p,
                Err(err) => return RpcResponse::err(req.id.clone(), -32602, err.to_string()),
            };
            match ctx.ptys.attach(&params.pty_id, params.after_seq) {
                Ok((pty, replayed, mut rx)) => {
                    let last_replayed_seq = replayed
                        .last()
                        .map(|c| c.seq)
                        .unwrap_or(params.after_seq);
                    if let Some(prev) = pty_subs.remove(&params.pty_id) {
                        prev.abort();
                    }
                    let tx = out_tx.clone();
                    let sub_handle = tokio::spawn(async move {
                        loop {
                            match rx.recv().await {
                                Ok(PtyEvent::Output(chunk)) => {
                                    if chunk.seq <= last_replayed_seq {
                                        continue;
                                    }
                                    let notif = RpcNotification {
                                        method: "pty.output".into(),
                                        params: serde_json::to_value(chunk).unwrap(),
                                    };
                                    if let Ok(line) = serde_json::to_string(&notif) {
                                        if tx.send(line).is_err() {
                                            break;
                                        }
                                    }
                                }
                                Ok(PtyEvent::Exit(exit_ev)) => {
                                    let notif = RpcNotification {
                                        method: "pty.exit".into(),
                                        params: serde_json::to_value(exit_ev).unwrap(),
                                    };
                                    if let Ok(line) = serde_json::to_string(&notif) {
                                        let _ = tx.send(line);
                                    }
                                    break;
                                }
                                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                                Err(broadcast::error::RecvError::Closed) => break,
                            }
                        }
                    });
                    pty_subs.insert(params.pty_id, sub_handle);
                    let result = AttachPtyResult { pty, replayed };
                    RpcResponse::ok(req.id.clone(), serde_json::to_value(result).unwrap())
                }
                Err(err) => RpcResponse::err(req.id.clone(), -32011, err.to_string()),
            }
        }
        "pty.detach" => {
            let pty_id = req
                .params
                .get("ptyId")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let detached = pty_subs.remove(pty_id).map(|h| h.abort()).is_some();
            RpcResponse::ok(req.id.clone(), json!({ "detached": detached }))
        }
        "pty.write" => {
            let params: WritePtyParams = match serde_json::from_value(req.params.clone()) {
                Ok(p) => p,
                Err(err) => return RpcResponse::err(req.id.clone(), -32602, err.to_string()),
            };
            let decoded = match BASE64.decode(&params.data_base64) {
                Ok(b) => b,
                Err(err) => return RpcResponse::err(req.id.clone(), -32602, err.to_string()),
            };
            match ctx.ptys.write(&params.pty_id, &decoded) {
                Ok(()) => RpcResponse::ok(req.id.clone(), json!({ "ok": true })),
                Err(err) => RpcResponse::err(req.id.clone(), -32012, err.to_string()),
            }
        }
        "pty.resize" => {
            let params: ResizePtyParams = match serde_json::from_value(req.params.clone()) {
                Ok(p) => p,
                Err(err) => return RpcResponse::err(req.id.clone(), -32602, err.to_string()),
            };
            match ctx.ptys.resize(&params.pty_id, params.cols, params.rows) {
                Ok(()) => RpcResponse::ok(req.id.clone(), json!({ "ok": true })),
                Err(err) => RpcResponse::err(req.id.clone(), -32013, err.to_string()),
            }
        }
        "pty.kill" => {
            let params: KillPtyParams = match serde_json::from_value(req.params.clone()) {
                Ok(p) => p,
                Err(err) => return RpcResponse::err(req.id.clone(), -32602, err.to_string()),
            };
            match ctx.ptys.kill(&params.pty_id) {
                Ok(info) => RpcResponse::ok(req.id.clone(), serde_json::to_value(info).unwrap()),
                Err(err) => RpcResponse::err(req.id.clone(), -32014, err.to_string()),
            }
        }
        "pty.list" => {
            let list = ctx.ptys.list();
            RpcResponse::ok(req.id.clone(), json!({ "ptys": list }))
        }
        other => RpcResponse::err(req.id.clone(), -32601, format!("unknown method: {other}")),
    }
}
