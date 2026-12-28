use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use halo_protocol::{
    IsolationReport, OutputChunk, OutputStream, SessionExitEvent, SessionInfo, SessionStatus,
    SpawnSessionParams,
};
use halo_sandbox::{kill_process_tree, spawn_isolated, SandboxSpawnRequest};
use halo_vault::SecretVault;
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use thiserror::Error;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::process::ChildStdin;
use tokio::sync::{broadcast, Mutex as AsyncMutex};
use tokio::task::JoinHandle;

const BROADCAST_CAPACITY: usize = 512;
const IO_CHUNK_BYTES: usize = 8192;
const MAX_EXITED_SESSIONS: usize = 64;
const REPLAY_ENTRY_OVERHEAD_BYTES: usize = 64;
const MAX_REPLAY_ENTRIES: usize = 8192;
const EXIT_DRAIN_TIMEOUT: Duration = Duration::from_secs(2);
const STDIN_WRITE_TIMEOUT: Duration = Duration::from_secs(5);

type PrivacyRevoker = Arc<dyn Fn(&str) + Send + Sync>;

#[derive(Debug, Error)]
pub enum SupervisorError {
    #[error("session already exists: {0}")]
    DuplicateSession(String),
    #[error("session not found: {0}")]
    SessionNotFound(String),
    #[error("session stdin is closed: {0}")]
    StdinClosed(String),
    #[error("session stdin write timed out: {0}")]
    WriteTimeout(String),
    #[error("vault error: {0}")]
    Vault(#[from] halo_vault::VaultError),
    #[error("sandbox error: {0}")]
    Sandbox(#[from] halo_sandbox::SandboxError),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
}

#[derive(Debug, Clone)]
pub enum SessionEvent {
    Output(OutputChunk),
    Exit(SessionExitEvent),
}

struct ReplayEntry {
    chunk: OutputChunk,
    accounted_bytes: usize,
}

struct SessionState {
    pid: u32,
    status: SessionStatus,
    exit_code: Option<i32>,
    started_at_ms: u64,
    exited_at_ms: Option<u64>,
    backend_id: Option<String>,
    account_id: Option<String>,
    isolation: IsolationReport,
    next_seq: u64,
    replay_capacity_bytes: usize,
    replay_bytes: usize,
    replay: VecDeque<ReplayEntry>,
}

impl SessionState {
    fn info(&self, session_id: &str) -> SessionInfo {
        SessionInfo {
            session_id: session_id.to_string(),
            pid: self.pid,
            status: self.status,
            exit_code: self.exit_code,
            started_at_ms: self.started_at_ms,
            exited_at_ms: self.exited_at_ms,
            backend_id: self.backend_id.clone(),
            account_id: self.account_id.clone(),
            isolation: self.isolation.clone(),
            last_seq: self.next_seq.saturating_sub(1),
        }
    }

    fn push_output(
        &mut self,
        session_id: &str,
        stream: OutputStream,
        data_base64: String,
        raw_len: usize,
        timestamp_ms: u64,
    ) -> OutputChunk {
        let seq = self.next_seq;
        self.next_seq += 1;
        let chunk = OutputChunk {
            session_id: session_id.to_string(),
            seq,
            stream,
            data_base64,
            timestamp_ms,
        };
        let accounted_bytes = raw_len.saturating_add(REPLAY_ENTRY_OVERHEAD_BYTES);
        self.replay.push_back(ReplayEntry {
            chunk: chunk.clone(),
            accounted_bytes,
        });
        self.replay_bytes = self.replay_bytes.saturating_add(accounted_bytes);
        while (self.replay_bytes > self.replay_capacity_bytes
            || self.replay.len() > MAX_REPLAY_ENTRIES)
            && self.replay.len() > 1
        {
            if let Some(evicted) = self.replay.pop_front() {
                self.replay_bytes = self.replay_bytes.saturating_sub(evicted.accounted_bytes);
            }
        }
        chunk
    }
}

pub struct ManagedSession {
    session_id: String,
    state: Mutex<SessionState>,
    stdin: AsyncMutex<Option<ChildStdin>>,
    minted_tokens: Vec<String>,
    events: broadcast::Sender<SessionEvent>,
}

pub struct SessionSupervisor {
    vault: Arc<SecretVault>,
    gateway_origin: String,
    sessions: Arc<RwLock<HashMap<String, Arc<ManagedSession>>>>,
    /// Session ids with an in-flight spawn, reserved atomically to prevent TOCTOU races.
    spawning: Mutex<HashSet<String>>,
    privacy_revoker: Arc<RwLock<Option<PrivacyRevoker>>>,
}

impl SessionSupervisor {
    pub fn new(vault: Arc<SecretVault>, gateway_origin: String) -> Self {
        Self {
            vault,
            gateway_origin,
            sessions: Arc::new(RwLock::new(HashMap::new())),
            spawning: Mutex::new(HashSet::new()),
            privacy_revoker: Arc::new(RwLock::new(None)),
        }
    }

    pub fn set_privacy_revoker(&self, revoker: PrivacyRevoker) {
        *self
            .privacy_revoker
            .write()
            .expect("privacy revoker lock poisoned") = Some(revoker);
    }

    fn revoke_privacy_session(&self, session_id: &str) {
        if let Some(revoker) = self
            .privacy_revoker
            .read()
            .expect("privacy revoker lock poisoned")
            .as_ref()
        {
            revoker(session_id);
        }
    }

    pub async fn spawn(&self, params: SpawnSessionParams) -> Result<SessionInfo, SupervisorError> {
        let session_id = params.session_id.clone();
        {
            let mut spawning = self.spawning.lock().expect("spawning lock poisoned");
            if !spawning.insert(session_id.clone()) {
                return Err(SupervisorError::DuplicateSession(session_id));
            }
            let guard = self.sessions.read().expect("sessions lock poisoned");
            if let Some(existing) = guard.get(&session_id) {
                let st = existing.state.lock().expect("session state lock poisoned");
                if st.status == SessionStatus::Running {
                    spawning.remove(&session_id);
                    return Err(SupervisorError::DuplicateSession(session_id));
                }
            }
        }

        let result = self.spawn_reserved(params).await;
        // Always release the reservation: on `Ok`, the new `Running` session is already
        // registered in `self.sessions`; on `Err`, future spawns may retry cleanly.
        self.spawning
            .lock()
            .expect("spawning lock poisoned")
            .remove(&session_id);
        result
    }

    async fn spawn_reserved(
        &self,
        params: SpawnSessionParams,
    ) -> Result<SessionInfo, SupervisorError> {
        // Mint ephemeral per-session gateway routes before spawn so real secrets never enter child env.
        let mut env = params.env.clone();
        let mut minted_tokens: Vec<String> = Vec::with_capacity(params.isolation.gateway_bindings.len());
        for binding in &params.isolation.gateway_bindings {
            let token = match self.vault.mint_session_route(
                &params.session_id,
                &binding.secret_id,
                &binding.upstream_base_url,
                &binding.auth_header,
                &binding.auth_prefix,
            ) {
                Ok(t) => t,
                Err(err) => {
                    self.vault.revoke_tokens(&minted_tokens);
                    return Err(err.into());
                }
            };
            let scoped_url = format!("{}/s/{}", self.gateway_origin, token);
            env.insert(binding.url_env_key.clone(), scoped_url);
            if let Some(token_key) = &binding.token_env_key {
                env.insert(token_key.clone(), token.clone());
            }
            minted_tokens.push(token);
        }

        let spawn_req = SandboxSpawnRequest {
            command: params.command,
            args: params.args,
            cwd: PathBuf::from(&params.cwd),
            env,
            isolation: params.isolation.clone(),
            windows_verbatim_arguments: params.windows_verbatim_arguments,
        };
        let spawned_join = tokio::task::spawn_blocking(move || spawn_isolated(spawn_req))
            .await
            .map_err(|err| SupervisorError::Io(std::io::Error::other(err)));
        let spawned = match spawned_join.and_then(|res| res.map_err(SupervisorError::from)) {
            Ok(s) => s,
            Err(err) => {
                self.vault.revoke_tokens(&minted_tokens);
                self.revoke_privacy_session(&params.session_id);
                return Err(err);
            }
        };

        let mut spawned = spawned;
        let stdin = spawned.child.stdin.take();
        let stdout = spawned.child.stdout.take();
        let stderr = spawned.child.stderr.take();
        let pid = spawned.pid;
        let report = spawned.report.clone();

        let (tx, _) = broadcast::channel(BROADCAST_CAPACITY);
        let session = Arc::new(ManagedSession {
            session_id: params.session_id.clone(),
            state: Mutex::new(SessionState {
                pid,
                status: SessionStatus::Running,
                exit_code: None,
                started_at_ms: now_ms(),
                exited_at_ms: None,
                backend_id: params.isolation.backend_id.clone(),
                account_id: params.isolation.account_id.clone(),
                isolation: report,
                next_seq: 1,
                replay_capacity_bytes: params.replay_capacity_bytes.max(16 * 1024),
                replay_bytes: 0,
                replay: VecDeque::new(),
            }),
            stdin: AsyncMutex::new(stdin),
            minted_tokens,
            events: tx,
        });

        let info = {
            let st = session.state.lock().expect("session state lock poisoned");
            st.info(&params.session_id)
        };

        {
            let mut guard = self.sessions.write().expect("sessions lock poisoned");
            guard.insert(params.session_id.clone(), Arc::clone(&session));
            evict_exited_sessions_locked(&mut guard, MAX_EXITED_SESSIONS);
        }

        // Pump stdout and stderr concurrently into the replay ring buffer + live broadcast.
        let stdout_task = stdout.map(|r| {
            let sess = Arc::clone(&session);
            tokio::spawn(async move { pump_stream(sess, OutputStream::Stdout, r).await })
        });
        let stderr_task = stderr.map(|r| {
            let sess = Arc::clone(&session);
            tokio::spawn(async move { pump_stream(sess, OutputStream::Stderr, r).await })
        });

        // Supervise child lifecycle, revoke ONLY this spawn instance's tokens immediately on exit,
        // release OS cleanup resources before draining stdout/stderr with a bounded timeout.
        let vault = Arc::clone(&self.vault);
        let privacy_revoker = Arc::clone(&self.privacy_revoker);
        let sess_wait = Arc::clone(&session);
        let sessions_ref = Arc::clone(&self.sessions);
        tokio::spawn(async move {
            let status_res = spawned.child.wait().await;

            // 1. Immediately revoke only this spawn instance's gateway tokens.
            vault.revoke_tokens(&sess_wait.minted_tokens);

            // 2. Revoke privacy mappings only if no newer spawn replaced this session id.
            let is_current = {
                let guard = sessions_ref.read().expect("sessions lock poisoned");
                guard
                    .get(&sess_wait.session_id)
                    .is_none_or(|cur| Arc::ptr_eq(cur, &sess_wait))
            };
            if is_current {
                if let Some(revoker) = privacy_revoker
                    .read()
                    .expect("privacy revoker lock poisoned")
                    .as_ref()
                {
                    revoker(&sess_wait.session_id);
                }
            }

            // 3. Drop SpawnedProcess immediately (cleans up temp mask dirs / Windows JobHandle).
            drop(spawned);

            // 4. Drain stdout/stderr with a bounded timeout so grandchild FD inheritance cannot
            //    block SessionEvent::Exit indefinitely.
            drain_task_bounded(stdout_task, EXIT_DRAIN_TIMEOUT).await;
            drain_task_bounded(stderr_task, EXIT_DRAIN_TIMEOUT).await;

            let exit_code = status_res.ok().and_then(|s| s.code());
            let exited_at_ms = now_ms();
            let final_status = {
                let mut st = sess_wait.state.lock().expect("session state lock poisoned");
                if st.status == SessionStatus::Running {
                    st.status = SessionStatus::Exited;
                }
                st.exit_code = exit_code;
                st.exited_at_ms = Some(exited_at_ms);
                st.status
            };

            let _ = sess_wait.events.send(SessionEvent::Exit(SessionExitEvent {
                session_id: sess_wait.session_id.clone(),
                status: final_status,
                exit_code,
                exited_at_ms,
            }));

            let mut guard = sessions_ref.write().expect("sessions lock poisoned");
            evict_exited_sessions_locked(&mut guard, MAX_EXITED_SESSIONS);
        });

        Ok(info)
    }

    pub fn attach(
        &self,
        session_id: &str,
        after_seq: u64,
    ) -> Result<(SessionInfo, Vec<OutputChunk>, broadcast::Receiver<SessionEvent>), SupervisorError>
    {
        let session = {
            let guard = self.sessions.read().expect("sessions lock poisoned");
            guard
                .get(session_id)
                .cloned()
                .ok_or_else(|| SupervisorError::SessionNotFound(session_id.to_string()))?
        };

        // Subscribe BEFORE releasing the state lock so no output chunk is lost between replay and live stream.
        let st = session.state.lock().expect("session state lock poisoned");
        let rx = session.events.subscribe();
        let replayed: Vec<OutputChunk> = st
            .replay
            .iter()
            .filter(|entry| entry.chunk.seq > after_seq)
            .map(|entry| entry.chunk.clone())
            .collect();
        let info = st.info(session_id);
        Ok((info, replayed, rx))
    }

    pub async fn write(
        &self,
        session_id: &str,
        bytes: &[u8],
        close_stdin: bool,
    ) -> Result<(), SupervisorError> {
        let session = {
            let guard = self.sessions.read().expect("sessions lock poisoned");
            guard
                .get(session_id)
                .cloned()
                .ok_or_else(|| SupervisorError::SessionNotFound(session_id.to_string()))?
        };
        let mut stdin_guard = tokio::time::timeout(STDIN_WRITE_TIMEOUT, session.stdin.lock())
            .await
            .map_err(|_| SupervisorError::WriteTimeout(session_id.to_string()))?;
        if !bytes.is_empty() {
            let Some(stdin) = stdin_guard.as_mut() else {
                return Err(SupervisorError::StdinClosed(session_id.to_string()));
            };
            tokio::time::timeout(STDIN_WRITE_TIMEOUT, async {
                stdin.write_all(bytes).await?;
                stdin.flush().await
            })
            .await
            .map_err(|_| SupervisorError::WriteTimeout(session_id.to_string()))??;
        }
        if close_stdin {
            if let Some(mut stdin) = stdin_guard.take() {
                let _ = tokio::time::timeout(STDIN_WRITE_TIMEOUT, stdin.shutdown()).await;
            }
        }
        Ok(())
    }

    pub fn kill(&self, session_id: &str, force: bool) -> Result<SessionInfo, SupervisorError> {
        let session = {
            let guard = self.sessions.read().expect("sessions lock poisoned");
            guard
                .get(session_id)
                .cloned()
                .ok_or_else(|| SupervisorError::SessionNotFound(session_id.to_string()))?
        };
        let (pid, info) = {
            let mut st = session.state.lock().expect("session state lock poisoned");
            if st.status == SessionStatus::Running {
                st.status = SessionStatus::Killed;
            }
            (st.pid, st.info(session_id))
        };
        self.vault.revoke_tokens(&session.minted_tokens);
        self.revoke_privacy_session(session_id);
        kill_process_tree(pid, force)?;
        Ok(info)
    }

    pub fn list(&self) -> Vec<SessionInfo> {
        let guard = self.sessions.read().expect("sessions lock poisoned");
        let mut out: Vec<SessionInfo> = guard
            .iter()
            .map(|(id, sess)| {
                let st = sess.state.lock().expect("session state lock poisoned");
                st.info(id)
            })
            .collect();
        out.sort_by_key(|s| s.started_at_ms);
        out
    }

    pub fn kill_all(&self) {
        let sessions: Vec<Arc<ManagedSession>> = {
            let guard = self.sessions.read().expect("sessions lock poisoned");
            guard.values().cloned().collect()
        };
        for sess in sessions {
            let pid = {
                let mut st = sess.state.lock().expect("session state lock poisoned");
                if st.status == SessionStatus::Running {
                    st.status = SessionStatus::Killed;
                    st.pid
                } else {
                    0
                }
            };
            if pid > 0 {
                self.vault.revoke_tokens(&sess.minted_tokens);
                self.revoke_privacy_session(&sess.session_id);
                let _ = kill_process_tree(pid, true);
            }
        }
    }
}

async fn drain_task_bounded(task: Option<JoinHandle<()>>, timeout: Duration) {
    let Some(mut handle) = task else {
        return;
    };
    if tokio::time::timeout(timeout, &mut handle).await.is_err() {
        handle.abort();
    }
}

async fn pump_stream<R: AsyncRead + Unpin>(
    session: Arc<ManagedSession>,
    stream: OutputStream,
    mut reader: R,
) {
    let mut buf = vec![0u8; IO_CHUNK_BYTES];
    loop {
        match reader.read(&mut buf).await {
            Ok(0) => break,
            Ok(n) => {
                // Encode base64 and sample timestamp before locking state to minimize lock hold time.
                let encoded = BASE64.encode(&buf[..n]);
                let timestamp_ms = now_ms();
                let chunk = {
                    let mut st = session.state.lock().expect("session state lock poisoned");
                    st.push_output(&session.session_id, stream, encoded, n, timestamp_ms)
                };
                let _ = session.events.send(SessionEvent::Output(chunk));
            }
            Err(_) => break,
        }
    }
}

fn evict_exited_sessions_locked(
    sessions: &mut HashMap<String, Arc<ManagedSession>>,
    max_exited: usize,
) {
    let mut exited: Vec<(String, u64)> = sessions
        .iter()
        .filter_map(|(id, sess)| {
            let st = sess.state.lock().expect("session state lock poisoned");
            if st.status == SessionStatus::Running {
                None
            } else {
                Some((id.clone(), st.exited_at_ms.unwrap_or(st.started_at_ms)))
            }
        })
        .collect();
    if exited.len() <= max_exited {
        return;
    }
    exited.sort_by(|a, b| a.1.cmp(&b.1).then_with(|| a.0.cmp(&b.0)));
    let to_remove = exited.len() - max_exited;
    for (id, _) in exited.into_iter().take(to_remove) {
        sessions.remove(&id);
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dummy_session(id: &str, status: SessionStatus, exited_at_ms: Option<u64>) -> Arc<ManagedSession> {
        let (tx, _) = broadcast::channel(4);
        Arc::new(ManagedSession {
            session_id: id.to_string(),
            state: Mutex::new(SessionState {
                pid: 1,
                status,
                exit_code: Some(0),
                started_at_ms: 100,
                exited_at_ms,
                backend_id: None,
                account_id: None,
                isolation: IsolationReport {
                    level: halo_protocol::IsolationLevel::Off,
                    mount_ns_applied: false,
                    landlock_applied: false,
                    seatbelt_applied: false,
                    job_object_applied: false,
                    bind_mount_count: 0,
                    masked_path_count: 0,
                    gateway_route_count: 0,
                },
                next_seq: 1,
                replay_capacity_bytes: 1024,
                replay_bytes: 0,
                replay: VecDeque::new(),
            }),
            stdin: AsyncMutex::new(None),
            minted_tokens: Vec::new(),
            events: tx,
        })
    }

    #[test]
    fn evicts_oldest_exited_sessions_and_preserves_running_sessions() {
        let mut map = HashMap::new();
        map.insert("running-1".into(), dummy_session("running-1", SessionStatus::Running, None));
        map.insert("exit-old".into(), dummy_session("exit-old", SessionStatus::Exited, Some(10)));
        map.insert("exit-mid".into(), dummy_session("exit-mid", SessionStatus::Killed, Some(20)));
        map.insert("exit-new".into(), dummy_session("exit-new", SessionStatus::Exited, Some(30)));

        evict_exited_sessions_locked(&mut map, 2);

        assert!(map.contains_key("running-1"));
        assert!(!map.contains_key("exit-old"));
        assert!(map.contains_key("exit-mid"));
        assert!(map.contains_key("exit-new"));
    }

    #[test]
    fn replay_buffer_bounds_one_byte_chunks_and_tracks_exact_bytes() {
        let sess = dummy_session("sess-replay", SessionStatus::Running, None);
        let mut st = sess.state.lock().expect("session state lock poisoned");
        st.replay_capacity_bytes = 16 * 1024;
        for i in 0..10_000u32 {
            let raw = [i as u8];
            let encoded = BASE64.encode(raw);
            st.push_output("sess-replay", OutputStream::Stdout, encoded, raw.len(), 1);
        }
        let max_expected = (16 * 1024) / (1 + REPLAY_ENTRY_OVERHEAD_BYTES);
        assert!(st.replay.len() <= max_expected, "replay len {} > {}", st.replay.len(), max_expected);
        assert!(st.replay.len() <= MAX_REPLAY_ENTRIES);
        assert!(st.replay_bytes <= st.replay_capacity_bytes);
        let exact_sum: usize = st.replay.iter().map(|e| e.accounted_bytes).sum();
        assert_eq!(st.replay_bytes, exact_sum);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn allows_respawn_after_exit_and_revokes_privacy_on_exit() {
        use halo_protocol::{IsolationLevel, SessionGatewayBinding, SessionIsolationSpec};
        use std::collections::BTreeMap;
        use std::sync::atomic::{AtomicUsize, Ordering};

        let vault = Arc::new(SecretVault::new());
        vault.put_secret("acct:s", "sk-secret-supervisor".into()).unwrap();
        let supervisor = SessionSupervisor::new(Arc::clone(&vault), "http://127.0.0.1:9".into());
        let revoked_count = Arc::new(AtomicUsize::new(0));
        let revoked_clone = Arc::clone(&revoked_count);
        supervisor.set_privacy_revoker(Arc::new(move |id| {
            if id == "sess-reuse" {
                revoked_clone.fetch_add(1, Ordering::SeqCst);
            }
        }));

        let spawn_params = || SpawnSessionParams {
            session_id: "sess-reuse".into(),
            command: "/bin/sh".into(),
            args: vec!["-c".into(), "printf '%s' \"$TOK\"".into()],
            cwd: "/tmp".into(),
            env: BTreeMap::new(),
            isolation: SessionIsolationSpec {
                level: IsolationLevel::Off,
                gateway_bindings: vec![SessionGatewayBinding {
                    secret_id: "acct:s".into(),
                    upstream_base_url: "http://127.0.0.1:9".into(),
                    auth_header: "x-api-key".into(),
                    auth_prefix: String::new(),
                    url_env_key: "BASE_URL".into(),
                    token_env_key: Some("TOK".into()),
                }],
                ..Default::default()
            },
            replay_capacity_bytes: 16 * 1024,
            windows_verbatim_arguments: false,
        };

        // First spawn runs and exits cleanly.
        supervisor.spawn(spawn_params()).await.unwrap();
        let (info1, _, mut rx1) = supervisor.attach("sess-reuse", 0).unwrap();
        if info1.status == SessionStatus::Running {
            while let Ok(ev) = rx1.recv().await {
                if matches!(ev, SessionEvent::Exit(_)) {
                    break;
                }
            }
        }
        assert!(revoked_count.load(Ordering::SeqCst) >= 1);

        // Second spawn with the exact same `session_id` must succeed (reservation released).
        supervisor.spawn(spawn_params()).await.unwrap();
        let (info2, _, mut rx2) = supervisor.attach("sess-reuse", 0).unwrap();
        if info2.status == SessionStatus::Running {
            while let Ok(ev) = rx2.recv().await {
                if matches!(ev, SessionEvent::Exit(_)) {
                    break;
                }
            }
        }
        assert!(revoked_count.load(Ordering::SeqCst) >= 2);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn revokes_tokens_promptly_even_when_grandchild_inherits_stdout() {
        use halo_protocol::{IsolationLevel, SessionGatewayBinding, SessionIsolationSpec};
        use std::collections::BTreeMap;

        let vault = Arc::new(SecretVault::new());
        vault.put_secret("acct:fd", "sk-secret-fd-leak".into()).unwrap();
        let supervisor = SessionSupervisor::new(Arc::clone(&vault), "http://127.0.0.1:9".into());

        // Parent prints its ephemeral token and exits immediately while a background child
        // keeps stdout open for 30s.
        supervisor
            .spawn(SpawnSessionParams {
                session_id: "sess-fd-hold".into(),
                command: "/bin/sh".into(),
                args: vec![
                    "-c".into(),
                    "printf '%s\n' \"$TOK\"; (sleep 30) & exit 0".into(),
                ],
                cwd: "/tmp".into(),
                env: BTreeMap::new(),
                isolation: SessionIsolationSpec {
                    level: IsolationLevel::Off,
                    gateway_bindings: vec![SessionGatewayBinding {
                        secret_id: "acct:fd".into(),
                        upstream_base_url: "http://127.0.0.1:9".into(),
                        auth_header: "x-api-key".into(),
                        auth_prefix: String::new(),
                        url_env_key: "BASE_URL".into(),
                        token_env_key: Some("TOK".into()),
                    }],
                    ..Default::default()
                },
                replay_capacity_bytes: 16 * 1024,
                windows_verbatim_arguments: false,
            })
            .await
            .unwrap();

        let (info, replayed, mut rx) = supervisor.attach("sess-fd-hold", 0).unwrap();
        let started = std::time::Instant::now();
        let mut token = String::new();
        for chunk in replayed {
            if let Ok(raw) = BASE64.decode(&chunk.data_base64) {
                token.push_str(&String::from_utf8_lossy(&raw));
            }
        }
        if info.status == SessionStatus::Running {
            while let Ok(ev) = rx.recv().await {
                match ev {
                    SessionEvent::Output(chunk) => {
                        if let Ok(raw) = BASE64.decode(&chunk.data_base64) {
                            token.push_str(&String::from_utf8_lossy(&raw));
                        }
                    }
                    SessionEvent::Exit(_) => break,
                }
            }
        }
        // Must exit within bounded drain timeout (far below the 30s grandchild sleep).
        assert!(started.elapsed() < Duration::from_secs(10));
        let tok = token.trim();
        assert!(tok.starts_with("sk-halo-s-"), "got token: {tok}");
        assert!(vault.resolve_route(tok).is_none());

        // Clean up the background sleep process group.
        let _ = kill_process_tree(info.pid, true);
    }
}
