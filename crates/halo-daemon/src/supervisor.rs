use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use halo_protocol::{
    IsolationReport, OutputChunk, OutputStream, SessionExitEvent, SessionInfo, SessionStatus,
    SpawnSessionParams,
};
use halo_sandbox::{kill_process_tree, spawn_isolated, SandboxSpawnRequest};
use halo_vault::SecretVault;
use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, RwLock};
use std::time::{SystemTime, UNIX_EPOCH};
use thiserror::Error;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::process::ChildStdin;
use tokio::sync::{broadcast, Mutex as AsyncMutex};

const BROADCAST_CAPACITY: usize = 512;
const IO_CHUNK_BYTES: usize = 8192;
const MAX_EXITED_SESSIONS: usize = 64;

#[derive(Debug, Error)]
pub enum SupervisorError {
    #[error("session already exists: {0}")]
    DuplicateSession(String),
    #[error("session not found: {0}")]
    SessionNotFound(String),
    #[error("session stdin is closed: {0}")]
    StdinClosed(String),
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
    replay: VecDeque<OutputChunk>,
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

    fn push_output(&mut self, session_id: &str, stream: OutputStream, raw: &[u8]) -> OutputChunk {
        let seq = self.next_seq;
        self.next_seq += 1;
        let chunk = OutputChunk {
            session_id: session_id.to_string(),
            seq,
            stream,
            data_base64: BASE64.encode(raw),
            timestamp_ms: now_ms(),
        };
        let approx_bytes = raw.len();
        self.replay.push_back(chunk.clone());
        self.replay_bytes += approx_bytes;
        while self.replay_bytes > self.replay_capacity_bytes && self.replay.len() > 1 {
            if let Some(evicted) = self.replay.pop_front() {
                let evicted_raw_len = (evicted.data_base64.len() * 3) / 4;
                self.replay_bytes = self.replay_bytes.saturating_sub(evicted_raw_len);
            }
        }
        chunk
    }
}

pub struct ManagedSession {
    session_id: String,
    state: Mutex<SessionState>,
    stdin: AsyncMutex<Option<ChildStdin>>,
    events: broadcast::Sender<SessionEvent>,
}

pub struct SessionSupervisor {
    vault: Arc<SecretVault>,
    gateway_origin: String,
    sessions: Arc<RwLock<HashMap<String, Arc<ManagedSession>>>>,
}

impl SessionSupervisor {
    pub fn new(vault: Arc<SecretVault>, gateway_origin: String) -> Self {
        Self {
            vault,
            gateway_origin,
            sessions: Arc::new(RwLock::new(HashMap::new())),
        }
    }

    pub async fn spawn(&self, params: SpawnSessionParams) -> Result<SessionInfo, SupervisorError> {
        {
            let guard = self.sessions.read().expect("sessions lock poisoned");
            if let Some(existing) = guard.get(&params.session_id) {
                let st = existing.state.lock().expect("session state lock poisoned");
                if st.status == SessionStatus::Running {
                    return Err(SupervisorError::DuplicateSession(params.session_id));
                }
            }
        }

        // Mint ephemeral per-session gateway routes before spawn so real secrets never enter child env.
        let mut env = params.env.clone();
        for binding in &params.isolation.gateway_bindings {
            let token = self.vault.mint_session_route(
                &params.session_id,
                &binding.secret_id,
                &binding.upstream_base_url,
                &binding.auth_header,
                &binding.auth_prefix,
            )?;
            let scoped_url = format!("{}/s/{}", self.gateway_origin, token);
            env.insert(binding.url_env_key.clone(), scoped_url);
            if let Some(token_key) = &binding.token_env_key {
                env.insert(token_key.clone(), token);
            }
        }

        let spawned = match spawn_isolated(SandboxSpawnRequest {
            command: params.command,
            args: params.args,
            cwd: PathBuf::from(&params.cwd),
            env,
            isolation: params.isolation.clone(),
            windows_verbatim_arguments: params.windows_verbatim_arguments,
        }) {
            Ok(s) => s,
            Err(err) => {
                self.vault.revoke_session(&params.session_id);
                return Err(err.into());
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

        // Supervise child lifecycle, revoke vault tokens on exit, and hold cleanup_dirs until exit.
        let vault = Arc::clone(&self.vault);
        let sess_wait = Arc::clone(&session);
        let sessions_ref = Arc::clone(&self.sessions);
        tokio::spawn(async move {
            let status_res = spawned.child.wait().await;
            if let Some(t) = stdout_task {
                let _ = t.await;
            }
            if let Some(t) = stderr_task {
                let _ = t.await;
            }

            // Revoke all ephemeral gateway tokens for this session immediately on exit.
            vault.revoke_session(&sess_wait.session_id);
            // Drop SpawnedProcess (cleans up any temporary mask dirs).
            drop(spawned);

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
            .filter(|chunk| chunk.seq > after_seq)
            .cloned()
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
        let mut stdin_guard = session.stdin.lock().await;
        if !bytes.is_empty() {
            let Some(stdin) = stdin_guard.as_mut() else {
                return Err(SupervisorError::StdinClosed(session_id.to_string()));
            };
            stdin.write_all(bytes).await?;
            stdin.flush().await?;
        }
        if close_stdin {
            if let Some(mut stdin) = stdin_guard.take() {
                let _ = stdin.shutdown().await;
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
        self.vault.revoke_session(session_id);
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
        let guard = self.sessions.read().expect("sessions lock poisoned");
        for (id, sess) in guard.iter() {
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
                self.vault.revoke_session(id);
                let _ = kill_process_tree(pid, true);
            }
        }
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
                let chunk = {
                    let mut st = session.state.lock().expect("session state lock poisoned");
                    st.push_output(&session.session_id, stream, &buf[..n])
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
}
