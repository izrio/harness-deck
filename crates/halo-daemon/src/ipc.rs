use crate::gateway::build_http_client;
use crate::supervisor::{SessionEvent, SessionSupervisor};
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use halo_protocol::{
    AttachPtyParams, AttachPtyResult, AttachSessionParams, AttachSessionResult, KillPtyParams,
    KillSessionParams, PingResult, PlatformCapabilities, ResizePtyParams, RpcNotification,
    RpcRequest, RpcResponse, SessionStatus, SetProxyParams, SpawnPtyParams, SpawnSessionParams,
    VaultDeleteParams, VaultPutParams, WritePtyParams, WriteSessionParams, PROTOCOL_VERSION,
};
use halo_pty::{PtyEvent, PtyManager};
use halo_vault::SecretVault;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, RwLock};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::sync::{broadcast, mpsc, watch, Semaphore};
use tokio::task::JoinHandle;

const MAX_IPC_LINE_BYTES: usize = 16 * 1024 * 1024;
const OUTBOUND_CHANNEL_CAPACITY: usize = 1024;
const MAX_CONCURRENT_STATELESS_RPCS: usize = 64;

enum BoundedLine {
    Line(String),
    Eof,
    Overflow,
}

async fn read_bounded_line<R: AsyncBufRead + Unpin>(
    reader: &mut R,
    max_bytes: usize,
) -> std::io::Result<BoundedLine> {
    let mut buf = Vec::new();
    loop {
        let available = reader.fill_buf().await?;
        if available.is_empty() {
            if buf.is_empty() {
                return Ok(BoundedLine::Eof);
            }
            break;
        }
        if let Some(pos) = available.iter().position(|&b| b == b'\n') {
            if buf.len().saturating_add(pos) > max_bytes {
                reader.consume(pos + 1);
                return Ok(BoundedLine::Overflow);
            }
            buf.extend_from_slice(&available[..pos]);
            reader.consume(pos + 1);
            break;
        }
        let len = available.len();
        if buf.len().saturating_add(len) > max_bytes {
            reader.consume(len);
            return Ok(BoundedLine::Overflow);
        }
        buf.extend_from_slice(available);
        reader.consume(len);
    }
    if buf.last() == Some(&b'\r') {
        buf.pop();
    }
    let line = String::from_utf8(buf)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
    Ok(BoundedLine::Line(line))
}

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
        use std::os::unix::fs::MetadataExt;
        let euid = unsafe { libc::geteuid() };
        if parent.as_os_str() != "" {
            if !parent.exists() && std::fs::symlink_metadata(parent).is_err() {
                std::fs::create_dir_all(parent)?;
                std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700))?;
            } else {
                let meta = std::fs::symlink_metadata(parent)?;
                if !meta.file_type().is_dir() || meta.uid() != euid {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::PermissionDenied,
                        "insecure unix socket parent directory",
                    ));
                }
                std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700))?;
            }
        }
    }
    if socket_path.exists() {
        let _ = std::fs::remove_file(socket_path);
    }

    let listener = UnixListener::bind(socket_path)?;
    std::fs::set_permissions(socket_path, std::fs::Permissions::from_mode(0o600))?;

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
                    handle_connection(read_half, write_half, ctx, None).await;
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
    let auth_token = halo_vault::generate_auth_token();

    println!(
        "{}",
        json!({
            "ready": true,
            "pid": std::process::id(),
            "tcp": format!("127.0.0.1:{}", addr.port()),
            "authToken": auth_token,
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
                let expected_token = auth_token.clone();
                tokio::spawn(async move {
                    let (read_half, write_half) = stream.into_split();
                    handle_connection(read_half, write_half, ctx, Some(expected_token)).await;
                });
            }
        }
    }
    Ok(())
}

async fn handle_connection<R, W>(
    reader: R,
    writer: W,
    ctx: Arc<DaemonContext>,
    required_auth_token: Option<String>,
)
where
    R: AsyncRead + Unpin + Send + 'static,
    W: AsyncWrite + Unpin + Send + 'static,
{
    let (out_tx, mut out_rx) = mpsc::channel::<String>(OUTBOUND_CHANNEL_CAPACITY);
    let mut writer = tokio::io::BufWriter::new(writer);

    let write_task = tokio::spawn(async move {
        'outer: while let Some(line) = out_rx.recv().await {
            if writer.write_all(line.as_bytes()).await.is_err()
                || writer.write_all(b"\n").await.is_err()
            {
                break;
            }
            // Coalesce queued outbound messages before issuing a single flush syscall.
            while let Ok(next_line) = out_rx.try_recv() {
                if writer.write_all(next_line.as_bytes()).await.is_err()
                    || writer.write_all(b"\n").await.is_err()
                {
                    break 'outer;
                }
            }
            if writer.flush().await.is_err() {
                break;
            }
        }
    });

    // Dedicated FIFO queue for session.write / pty.write so writes stay ordered per
    // connection while never head-of-line blocking fast RPCs (ping/list/attach/spawn).
    let (stdin_tx, mut stdin_rx) = mpsc::channel::<RpcRequest>(OUTBOUND_CHANNEL_CAPACITY);
    let stdin_ctx = Arc::clone(&ctx);
    let stdin_out = out_tx.clone();
    let stdin_task = tokio::spawn(async move {
        while let Some(req) = stdin_rx.recv().await {
            let response = dispatch_stateless_request(req, &stdin_ctx).await;
            if let Ok(encoded) = serde_json::to_string(&response) {
                if stdin_out.send(encoded).await.is_err() {
                    break;
                }
            }
        }
    });

    let mut session_subs: HashMap<String, JoinHandle<()>> = HashMap::new();
    let mut pty_subs: HashMap<String, JoinHandle<()>> = HashMap::new();
    let rpc_semaphore = Arc::new(Semaphore::new(MAX_CONCURRENT_STATELESS_RPCS));
    let mut reader = BufReader::new(reader);
    let mut authenticated = required_auth_token.is_none();

    let mut shutdown_requested = false;
    loop {
        let line = match read_bounded_line(&mut reader, MAX_IPC_LINE_BYTES).await {
            Ok(BoundedLine::Line(l)) => l,
            Ok(BoundedLine::Eof) | Ok(BoundedLine::Overflow) | Err(_) => break,
        };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let req: RpcRequest = match serde_json::from_str(trimmed) {
            Ok(r) => r,
            Err(err) => {
                let resp = RpcResponse::err(Value::Null, -32700, format!("parse error: {err}"));
                let encoded = serde_json::to_string(&resp).unwrap_or_default();
                if out_tx.send(encoded).await.is_err() {
                    break;
                }
                continue;
            }
        };

        if !authenticated {
            let supplied = req.params.get("token").and_then(Value::as_str).unwrap_or("");
            let valid = req.method == "daemon.auth"
                && required_auth_token
                    .as_deref()
                    .is_some_and(|expected| halo_vault::constant_time_eq(expected.as_bytes(), supplied.as_bytes()));
            if !valid {
                let resp = RpcResponse::err(req.id.clone(), -32000, "unauthorized: invalid or missing IPC token");
                if let Ok(encoded) = serde_json::to_string(&resp) {
                    let _ = out_tx.send(encoded).await;
                }
                break;
            }
            authenticated = true;
            let resp = RpcResponse::ok(req.id.clone(), json!({ "ok": true }));
            if let Ok(encoded) = serde_json::to_string(&resp) {
                if out_tx.send(encoded).await.is_err() {
                    break;
                }
            }
            continue;
        }

        if req.method == "daemon.auth" {
            let resp = RpcResponse::ok(req.id.clone(), json!({ "ok": true }));
            if let Ok(encoded) = serde_json::to_string(&resp) {
                if out_tx.send(encoded).await.is_err() {
                    break;
                }
            }
            continue;
        }

        if matches!(req.method.as_str(), "session.write" | "pty.write") {
            if stdin_tx.send(req).await.is_err() {
                break;
            }
            continue;
        }

        if matches!(
            req.method.as_str(),
            "daemon.ping"
                | "daemon.setProxy"
                | "vault.put"
                | "vault.delete"
                | "vault.list"
                | "session.spawn"
                | "session.kill"
                | "session.list"
                | "pty.spawn"
                | "pty.resize"
                | "pty.kill"
                | "pty.list"
        ) {
            let task_ctx = Arc::clone(&ctx);
            let task_out = out_tx.clone();
            let permit = match Arc::clone(&rpc_semaphore).acquire_owned().await {
                Ok(p) => p,
                Err(_) => break,
            };
            tokio::spawn(async move {
                let _permit = permit;
                let response = dispatch_stateless_request(req, &task_ctx).await;
                if let Ok(encoded) = serde_json::to_string(&response) {
                    let _ = task_out.send(encoded).await;
                }
            });
            continue;
        }

        let is_shutdown = req.method == "daemon.shutdown";
        let response =
            dispatch_request(&req, &ctx, &out_tx, &mut session_subs, &mut pty_subs).await;
        if let Ok(encoded) = serde_json::to_string(&response) {
            if out_tx.send(encoded).await.is_err() {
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

    drop(stdin_tx);
    let _ = stdin_task.await;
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

async fn dispatch_stateless_request(req: RpcRequest, ctx: &Arc<DaemonContext>) -> RpcResponse {
    match req.method.as_str() {
        "session.kill" => {
            let params: KillSessionParams = match serde_json::from_value(req.params) {
                Ok(p) => p,
                Err(err) => return RpcResponse::err(req.id, -32602, err.to_string()),
            };
            let ctx_bg = Arc::clone(ctx);
            match tokio::task::spawn_blocking(move || {
                ctx_bg.supervisor.kill(&params.session_id, params.force)
            })
            .await
            {
                Ok(Ok(info)) => RpcResponse::ok(req.id, serde_json::to_value(info).unwrap()),
                Ok(Err(err)) => RpcResponse::err(req.id, -32005, err.to_string()),
                Err(err) => RpcResponse::err(req.id, -32005, err.to_string()),
            }
        }
        "pty.spawn" => {
            let params: SpawnPtyParams = match serde_json::from_value(req.params) {
                Ok(p) => p,
                Err(err) => return RpcResponse::err(req.id, -32602, err.to_string()),
            };
            let ctx_bg = Arc::clone(ctx);
            match tokio::task::spawn_blocking(move || ctx_bg.ptys.spawn(params)).await {
                Ok(Ok(info)) => RpcResponse::ok(req.id, serde_json::to_value(info).unwrap()),
                Ok(Err(err)) => RpcResponse::err(req.id, -32010, err.to_string()),
                Err(err) => RpcResponse::err(req.id, -32010, err.to_string()),
            }
        }
        "pty.write" => {
            let params: WritePtyParams = match serde_json::from_value(req.params) {
                Ok(p) => p,
                Err(err) => return RpcResponse::err(req.id, -32602, err.to_string()),
            };
            let decoded = match BASE64.decode(&params.data_base64) {
                Ok(b) => b,
                Err(err) => return RpcResponse::err(req.id, -32602, err.to_string()),
            };
            let ctx_bg = Arc::clone(ctx);
            match tokio::task::spawn_blocking(move || ctx_bg.ptys.write(&params.pty_id, &decoded))
                .await
            {
                Ok(Ok(())) => RpcResponse::ok(req.id, json!({ "ok": true })),
                Ok(Err(err)) => RpcResponse::err(req.id, -32012, err.to_string()),
                Err(err) => RpcResponse::err(req.id, -32012, err.to_string()),
            }
        }
        "pty.resize" => {
            let params: ResizePtyParams = match serde_json::from_value(req.params) {
                Ok(p) => p,
                Err(err) => return RpcResponse::err(req.id, -32602, err.to_string()),
            };
            let ctx_bg = Arc::clone(ctx);
            match tokio::task::spawn_blocking(move || {
                ctx_bg.ptys.resize(&params.pty_id, params.cols, params.rows)
            })
            .await
            {
                Ok(Ok(())) => RpcResponse::ok(req.id, json!({ "ok": true })),
                Ok(Err(err)) => RpcResponse::err(req.id, -32013, err.to_string()),
                Err(err) => RpcResponse::err(req.id, -32013, err.to_string()),
            }
        }
        "pty.kill" => {
            let params: KillPtyParams = match serde_json::from_value(req.params) {
                Ok(p) => p,
                Err(err) => return RpcResponse::err(req.id, -32602, err.to_string()),
            };
            let ctx_bg = Arc::clone(ctx);
            match tokio::task::spawn_blocking(move || ctx_bg.ptys.kill(&params.pty_id)).await {
                Ok(Ok(info)) => RpcResponse::ok(req.id, serde_json::to_value(info).unwrap()),
                Ok(Err(err)) => RpcResponse::err(req.id, -32014, err.to_string()),
                Err(err) => RpcResponse::err(req.id, -32014, err.to_string()),
            }
        }
        _ => {
            let (unused_tx, _) = mpsc::channel(1);
            let mut s_subs = HashMap::new();
            let mut p_subs = HashMap::new();
            dispatch_request(&req, ctx, &unused_tx, &mut s_subs, &mut p_subs).await
        }
    }
}

async fn dispatch_request(
    req: &RpcRequest,
    ctx: &Arc<DaemonContext>,
    out_tx: &mpsc::Sender<String>,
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
                    if session.status == SessionStatus::Running {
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
                                            if tx.send(line).await.is_err() {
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
                                            let _ = tx.send(line).await;
                                        }
                                        break;
                                    }
                                    Err(broadcast::error::RecvError::Lagged(_)) => continue,
                                    Err(broadcast::error::RecvError::Closed) => break,
                                }
                            }
                        });
                        session_subs.insert(params.session_id, sub_handle);
                    }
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
            let ctx_bg = Arc::clone(ctx);
            match tokio::task::spawn_blocking(move || {
                ctx_bg.supervisor.kill(&params.session_id, params.force)
            })
            .await
            {
                Ok(Ok(info)) => RpcResponse::ok(req.id.clone(), serde_json::to_value(info).unwrap()),
                Ok(Err(err)) => RpcResponse::err(req.id.clone(), -32005, err.to_string()),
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
            let ctx_bg = Arc::clone(ctx);
            match tokio::task::spawn_blocking(move || ctx_bg.ptys.spawn(params)).await {
                Ok(Ok(info)) => RpcResponse::ok(req.id.clone(), serde_json::to_value(info).unwrap()),
                Ok(Err(err)) => RpcResponse::err(req.id.clone(), -32010, err.to_string()),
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
                    if pty.status == SessionStatus::Running {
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
                                            if tx.send(line).await.is_err() {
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
                                            let _ = tx.send(line).await;
                                        }
                                        break;
                                    }
                                    Err(broadcast::error::RecvError::Lagged(_)) => continue,
                                    Err(broadcast::error::RecvError::Closed) => break,
                                }
                            }
                        });
                        pty_subs.insert(params.pty_id, sub_handle);
                    }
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
            let ctx_bg = Arc::clone(ctx);
            match tokio::task::spawn_blocking(move || ctx_bg.ptys.write(&params.pty_id, &decoded))
                .await
            {
                Ok(Ok(())) => RpcResponse::ok(req.id.clone(), json!({ "ok": true })),
                Ok(Err(err)) => RpcResponse::err(req.id.clone(), -32012, err.to_string()),
                Err(err) => RpcResponse::err(req.id.clone(), -32012, err.to_string()),
            }
        }
        "pty.resize" => {
            let params: ResizePtyParams = match serde_json::from_value(req.params.clone()) {
                Ok(p) => p,
                Err(err) => return RpcResponse::err(req.id.clone(), -32602, err.to_string()),
            };
            let ctx_bg = Arc::clone(ctx);
            match tokio::task::spawn_blocking(move || {
                ctx_bg.ptys.resize(&params.pty_id, params.cols, params.rows)
            })
            .await
            {
                Ok(Ok(())) => RpcResponse::ok(req.id.clone(), json!({ "ok": true })),
                Ok(Err(err)) => RpcResponse::err(req.id.clone(), -32013, err.to_string()),
                Err(err) => RpcResponse::err(req.id.clone(), -32013, err.to_string()),
            }
        }
        "pty.kill" => {
            let params: KillPtyParams = match serde_json::from_value(req.params.clone()) {
                Ok(p) => p,
                Err(err) => return RpcResponse::err(req.id.clone(), -32602, err.to_string()),
            };
            let ctx_bg = Arc::clone(ctx);
            match tokio::task::spawn_blocking(move || ctx_bg.ptys.kill(&params.pty_id)).await {
                Ok(Ok(info)) => RpcResponse::ok(req.id.clone(), serde_json::to_value(info).unwrap()),
                Ok(Err(err)) => RpcResponse::err(req.id.clone(), -32014, err.to_string()),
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

#[cfg(test)]
mod tests {
    use super::*;

    fn test_ctx() -> Arc<DaemonContext> {
        let vault = Arc::new(SecretVault::new());
        let supervisor = Arc::new(SessionSupervisor::new(Arc::clone(&vault), "http://127.0.0.1:0".into()));
        let (shutdown_tx, _) = watch::channel(false);
        Arc::new(DaemonContext {
            version: "0.0.0-test".into(),
            gateway_origin: "http://127.0.0.1:0".into(),
            gateway_client: Arc::new(RwLock::new(build_http_client(None).unwrap())),
            capabilities: PlatformCapabilities::default(),
            vault,
            supervisor,
            ptys: Arc::new(PtyManager::new()),
            shutdown_tx,
        })
    }

    #[tokio::test]
    async fn tcp_ipc_auth_token_rejects_unauthenticated_and_allows_valid_token() {
        let ctx = test_ctx();

        // 1. Missing auth -> -32000 and connection closes.
        let (client_io, server_io) = tokio::io::duplex(4096);
        let (sr, sw) = tokio::io::split(server_io);
        let srv = tokio::spawn(handle_connection(sr, sw, Arc::clone(&ctx), Some("secret-tok".into())));
        let (cr, mut cw) = tokio::io::split(client_io);
        let mut cr_lines = BufReader::new(cr).lines();
        cw.write_all(b"{\"id\":1,\"method\":\"daemon.ping\",\"params\":{}}\n").await.unwrap();
        let line = cr_lines.next_line().await.unwrap().unwrap();
        let resp: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(resp["error"]["code"], -32000);
        assert!(cr_lines.next_line().await.unwrap().is_none());
        srv.await.unwrap();

        // 2. Wrong token -> -32000 and connection closes.
        let (client_io, server_io) = tokio::io::duplex(4096);
        let (sr, sw) = tokio::io::split(server_io);
        let srv = tokio::spawn(handle_connection(sr, sw, Arc::clone(&ctx), Some("secret-tok".into())));
        let (cr, mut cw) = tokio::io::split(client_io);
        let mut cr_lines = BufReader::new(cr).lines();
        cw.write_all(b"{\"id\":1,\"method\":\"daemon.auth\",\"params\":{\"token\":\"wrong\"}}\n").await.unwrap();
        let line = cr_lines.next_line().await.unwrap().unwrap();
        let resp: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(resp["error"]["code"], -32000);
        assert!(cr_lines.next_line().await.unwrap().is_none());
        srv.await.unwrap();

        // 3. Valid token -> ok, followed by daemon.ping -> ok.
        let (client_io, server_io) = tokio::io::duplex(4096);
        let (sr, sw) = tokio::io::split(server_io);
        let srv = tokio::spawn(handle_connection(sr, sw, Arc::clone(&ctx), Some("secret-tok".into())));
        let (cr, mut cw) = tokio::io::split(client_io);
        let mut cr_lines = BufReader::new(cr).lines();
        cw.write_all(b"{\"id\":1,\"method\":\"daemon.auth\",\"params\":{\"token\":\"secret-tok\"}}\n").await.unwrap();
        let auth_resp: Value = serde_json::from_str(&cr_lines.next_line().await.unwrap().unwrap()).unwrap();
        assert_eq!(auth_resp["result"]["ok"], true);
        cw.write_all(b"{\"id\":2,\"method\":\"daemon.ping\",\"params\":{}}\n").await.unwrap();
        let ping_resp: Value = serde_json::from_str(&cr_lines.next_line().await.unwrap().unwrap()).unwrap();
        assert_eq!(ping_resp["result"]["protocolVersion"], PROTOCOL_VERSION);
        drop(cr_lines);
        drop(cw);
        srv.await.unwrap();
    }

    #[tokio::test]
    async fn read_bounded_line_rejects_overflow_and_strips_crlf() {
        let mut r = BufReader::new(std::io::Cursor::new(b"hello\r\nworld\n123456789\n".as_slice()));
        assert!(matches!(read_bounded_line(&mut r, 8).await.unwrap(), BoundedLine::Line(s) if s == "hello"));
        assert!(matches!(read_bounded_line(&mut r, 8).await.unwrap(), BoundedLine::Line(s) if s == "world"));
        assert!(matches!(read_bounded_line(&mut r, 8).await.unwrap(), BoundedLine::Overflow));
        assert!(matches!(read_bounded_line(&mut r, 8).await.unwrap(), BoundedLine::Eof));
    }

    #[tokio::test]
    async fn attach_to_exited_session_and_pty_does_not_spawn_subscriber() {
        let ctx = test_ctx();
        let (tx, _rx) = mpsc::channel::<String>(16);
        let mut session_subs = HashMap::new();
        let mut pty_subs = HashMap::new();

        // Spawn and wait for a quick session to exit.
        ctx.supervisor
            .spawn(SpawnSessionParams {
                session_id: "sess-done".into(),
                command: if cfg!(windows) { "cmd".into() } else { "/bin/sh".into() },
                args: if cfg!(windows) {
                    vec!["/C".into(), "echo done".into()]
                } else {
                    vec!["-c".into(), "echo done".into()]
                },
                cwd: std::env::temp_dir().display().to_string(),
                env: Default::default(),
                isolation: Default::default(),
                replay_capacity_bytes: 16 * 1024,
                windows_verbatim_arguments: false,
            })
            .await
            .unwrap();
        let (sinfo, _, mut srx) = ctx.supervisor.attach("sess-done", 0).unwrap();
        if sinfo.status == SessionStatus::Running {
            while let Ok(ev) = srx.recv().await {
                if matches!(ev, SessionEvent::Exit(_)) {
                    break;
                }
            }
        }
        let req = RpcRequest {
            id: json!(1),
            method: "session.attach".into(),
            params: json!({ "sessionId": "sess-done", "afterSeq": 0 }),
        };
        let resp = dispatch_request(&req, &ctx, &tx, &mut session_subs, &mut pty_subs).await;
        assert!(resp.error.is_none());
        assert!(session_subs.is_empty());

        // Spawn and wait for a quick PTY to exit.
        ctx.ptys
            .spawn(SpawnPtyParams {
                pty_id: "pty-done".into(),
                command: if cfg!(windows) { "cmd".into() } else { "/bin/sh".into() },
                args: if cfg!(windows) {
                    vec!["/C".into(), "echo pty-done".into()]
                } else {
                    vec!["-c".into(), "echo pty-done".into()]
                },
                cwd: std::env::temp_dir().display().to_string(),
                env: Default::default(),
                cols: 80,
                rows: 24,
                replay_capacity_bytes: 16 * 1024,
            })
            .unwrap();
        let (pinfo, _, mut prx) = ctx.ptys.attach("pty-done", 0).unwrap();
        if pinfo.status == SessionStatus::Running {
            while let Ok(ev) = prx.recv().await {
                if matches!(ev, PtyEvent::Exit(_)) {
                    break;
                }
            }
        }
        let preq = RpcRequest {
            id: json!(2),
            method: "pty.attach".into(),
            params: json!({ "ptyId": "pty-done", "afterSeq": 0 }),
        };
        let presp = dispatch_request(&preq, &ctx, &tx, &mut session_subs, &mut pty_subs).await;
        assert!(presp.error.is_none());
        assert!(pty_subs.is_empty());
    }
}
