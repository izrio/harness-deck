use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use halo_protocol::{PtyExitEvent, PtyInfo, PtyOutputChunk, SessionStatus, SpawnPtyParams};
use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use std::collections::{HashMap, VecDeque};
use std::io::{Read, Write};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use thiserror::Error;
use tokio::sync::broadcast;

const BROADCAST_CAPACITY: usize = 512;
const READ_BUF_BYTES: usize = 8192;
const MAX_EXITED_PTYS: usize = 64;
const REPLAY_ENTRY_OVERHEAD_BYTES: usize = 64;
const MAX_REPLAY_ENTRIES: usize = 8192;
const READER_DRAIN_TIMEOUT: Duration = Duration::from_millis(250);

#[cfg(unix)]
extern "C" {
    fn kill(pid: i32, sig: i32) -> i32;
}

#[cfg(unix)]
const SIGTERM: i32 = 15;
#[cfg(unix)]
const SIGKILL: i32 = 9;

#[derive(Debug, Error)]
pub enum PtyError {
    #[error("pty already exists: {0}")]
    DuplicatePty(String),
    #[error("pty not found: {0}")]
    PtyNotFound(String),
    #[error("failed to open/spawn pty: {0}")]
    Spawn(String),
    #[error("pty io error: {0}")]
    Io(#[from] std::io::Error),
}

#[derive(Debug, Clone)]
pub enum PtyEvent {
    Output(PtyOutputChunk),
    Exit(PtyExitEvent),
}

struct ReplayEntry {
    chunk: PtyOutputChunk,
    accounted_bytes: usize,
}

struct PtyState {
    pid: u32,
    cols: u16,
    rows: u16,
    status: SessionStatus,
    exit_code: Option<i32>,
    started_at_ms: u64,
    exited_at_ms: Option<u64>,
    next_seq: u64,
    replay_capacity_bytes: usize,
    replay_bytes: usize,
    replay: VecDeque<ReplayEntry>,
}

impl PtyState {
    fn info(&self, pty_id: &str) -> PtyInfo {
        PtyInfo {
            pty_id: pty_id.to_string(),
            pid: self.pid,
            cols: self.cols,
            rows: self.rows,
            status: self.status,
            exit_code: self.exit_code,
            started_at_ms: self.started_at_ms,
            exited_at_ms: self.exited_at_ms,
            last_seq: self.next_seq.saturating_sub(1),
        }
    }

    fn push_output(
        &mut self,
        pty_id: &str,
        data_base64: String,
        raw_len: usize,
        timestamp_ms: u64,
    ) -> PtyOutputChunk {
        let seq = self.next_seq;
        self.next_seq += 1;
        let chunk = PtyOutputChunk {
            pty_id: pty_id.to_string(),
            seq,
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

struct ManagedPty {
    pty_id: String,
    state: Mutex<PtyState>,
    master: Mutex<Option<Box<dyn MasterPty + Send>>>,
    writer: Mutex<Option<Box<dyn Write + Send>>>,
    killer: Mutex<Option<Box<dyn ChildKiller + Send + Sync>>>,
    events: broadcast::Sender<PtyEvent>,
}

impl ManagedPty {
    /// Drop master/writer/killer OS resources once the child has been reaped.
    fn release_resources(&self) {
        if let Ok(mut master) = self.master.lock() {
            drop(master.take());
        }
        if let Ok(mut writer) = self.writer.lock() {
            drop(writer.take());
        }
        if let Ok(mut killer) = self.killer.lock() {
            drop(killer.take());
        }
    }
}

/// Persistent native PTY manager powered by `portable-pty`.
///
/// Survives IDE Extension Host reloads with per-terminal 512 KB replay buffers
/// and automatic DSR query responses while headless.
#[derive(Default)]
pub struct PtyManager {
    ptys: Arc<RwLock<HashMap<String, Arc<ManagedPty>>>>,
}

impl PtyManager {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn spawn(&self, params: SpawnPtyParams) -> Result<PtyInfo, PtyError> {
        {
            let guard = self.ptys.read().expect("pty map lock poisoned");
            if let Some(existing) = guard.get(&params.pty_id) {
                let st = existing.state.lock().expect("pty state lock poisoned");
                if st.status == SessionStatus::Running {
                    return Err(PtyError::DuplicatePty(params.pty_id));
                }
            }
        }

        let cols = params.cols.clamp(20, 400);
        let rows = params.rows.clamp(5, 200);
        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| PtyError::Spawn(e.to_string()))?;

        let mut cmd = CommandBuilder::new(&params.command);
        cmd.args(&params.args);
        cmd.cwd(&params.cwd);
        cmd.env_clear();
        for (k, v) in std::env::vars() {
            if !k.to_ascii_uppercase().starts_with("ELECTRON_") {
                cmd.env(k, v);
            }
        }
        cmd.env("TERM", "xterm-256color");
        cmd.env("COLORTERM", "truecolor");
        cmd.env("TERM_PROGRAM", "Halo");
        cmd.env("COLUMNS", cols.to_string());
        cmd.env("LINES", rows.to_string());
        for (k, v) in &params.env {
            cmd.env(k, v);
        }

        let mut child = pair
            .slave
            .spawn_command(cmd)
            .map_err(|e| PtyError::Spawn(e.to_string()))?;
        let pid = child.process_id().unwrap_or(0);
        let killer = child.clone_killer();
        // Drop slave side in parent so EOF propagates cleanly when child exits.
        drop(pair.slave);

        let mut reader = pair
            .master
            .try_clone_reader()
            .map_err(|e| PtyError::Spawn(e.to_string()))?;
        let writer = pair
            .master
            .take_writer()
            .map_err(|e| PtyError::Spawn(e.to_string()))?;

        let (tx, _) = broadcast::channel(BROADCAST_CAPACITY);
        let managed = Arc::new(ManagedPty {
            pty_id: params.pty_id.clone(),
            state: Mutex::new(PtyState {
                pid,
                cols,
                rows,
                status: SessionStatus::Running,
                exit_code: None,
                started_at_ms: now_ms(),
                exited_at_ms: None,
                next_seq: 1,
                replay_capacity_bytes: params.replay_capacity_bytes.max(16 * 1024),
                replay_bytes: 0,
                replay: VecDeque::new(),
            }),
            master: Mutex::new(Some(pair.master)),
            writer: Mutex::new(Some(writer)),
            killer: Mutex::new(Some(killer)),
            events: tx,
        });

        let info = {
            let st = managed.state.lock().expect("pty state lock poisoned");
            st.info(&params.pty_id)
        };

        {
            let mut guard = self.ptys.write().expect("pty map lock poisoned");
            guard.insert(params.pty_id.clone(), Arc::clone(&managed));
            evict_exited_ptys_locked(&mut guard, MAX_EXITED_PTYS);
        }

        let (drain_tx, drain_rx) = std::sync::mpsc::channel::<()>();

        // Blocking reader thread drains PTY output into ring buffer + live broadcast.
        let read_pty = Arc::clone(&managed);
        let reader_handle = std::thread::spawn(move || {
            let mut buf = [0u8; READ_BUF_BYTES];
            loop {
                match reader.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        let slice = &buf[..n];
                        // Respond to terminal DSR queries while no frontend xterm is attached.
                        if read_pty.events.receiver_count() == 0 {
                            if let Some(reply) = dsr_reply_for_chunk(slice) {
                                if let Ok(mut w) = read_pty.writer.lock() {
                                    if let Some(w) = w.as_mut() {
                                        let _ = w.write_all(reply);
                                        let _ = w.flush();
                                    }
                                }
                            }
                        }
                        // Encode base64 and sample timestamp before locking state to minimize lock hold time.
                        let encoded = BASE64.encode(slice);
                        let timestamp_ms = now_ms();
                        let chunk = {
                            let mut st = read_pty.state.lock().expect("pty state lock poisoned");
                            st.push_output(&read_pty.pty_id, encoded, slice.len(), timestamp_ms)
                        };
                        let _ = read_pty.events.send(PtyEvent::Output(chunk));
                    }
                    Err(_) => break,
                }
            }
            let _ = drain_tx.send(());
        });

        // Wait thread tracks child exit and emits PtyExitEvent after a bounded reader drain.
        let wait_pty = Arc::clone(&managed);
        let ptys_ref = Arc::clone(&self.ptys);
        std::thread::spawn(move || {
            let status_res = child.wait();
            let exit_code = status_res.ok().map(|s| s.exit_code() as i32);
            // Release master/writer/killer before waiting on the reader: a grandchild
            // holding the slave FD can keep `reader.read()` blocked indefinitely.
            wait_pty.release_resources();
            let _ = drain_rx.recv_timeout(READER_DRAIN_TIMEOUT);
            drop(reader_handle);
            let exited_at_ms = now_ms();
            let final_status = {
                let mut st = wait_pty.state.lock().expect("pty state lock poisoned");
                if st.status == SessionStatus::Running {
                    st.status = SessionStatus::Exited;
                }
                st.exit_code = exit_code;
                st.exited_at_ms = Some(exited_at_ms);
                st.status
            };
            let _ = wait_pty.events.send(PtyEvent::Exit(PtyExitEvent {
                pty_id: wait_pty.pty_id.clone(),
                status: final_status,
                exit_code,
                exited_at_ms,
            }));
            let mut guard = ptys_ref.write().expect("pty map lock poisoned");
            evict_exited_ptys_locked(&mut guard, MAX_EXITED_PTYS);
        });

        Ok(info)
    }

    pub fn attach(
        &self,
        pty_id: &str,
        after_seq: u64,
    ) -> Result<(PtyInfo, Vec<PtyOutputChunk>, broadcast::Receiver<PtyEvent>), PtyError> {
        let managed = {
            let guard = self.ptys.read().expect("pty map lock poisoned");
            guard
                .get(pty_id)
                .cloned()
                .ok_or_else(|| PtyError::PtyNotFound(pty_id.to_string()))?
        };
        let st = managed.state.lock().expect("pty state lock poisoned");
        let rx = managed.events.subscribe();
        let replayed: Vec<PtyOutputChunk> = st
            .replay
            .iter()
            .filter(|entry| entry.chunk.seq > after_seq)
            .map(|entry| entry.chunk.clone())
            .collect();
        let info = st.info(pty_id);
        Ok((info, replayed, rx))
    }

    pub fn write(&self, pty_id: &str, data: &[u8]) -> Result<(), PtyError> {
        let managed = {
            let guard = self.ptys.read().expect("pty map lock poisoned");
            guard
                .get(pty_id)
                .cloned()
                .ok_or_else(|| PtyError::PtyNotFound(pty_id.to_string()))?
        };
        let mut writer = managed.writer.lock().expect("pty writer lock poisoned");
        let w = writer
            .as_mut()
            .ok_or_else(|| PtyError::Io(std::io::Error::other("pty closed")))?;
        w.write_all(data)?;
        w.flush()?;
        Ok(())
    }

    pub fn resize(&self, pty_id: &str, cols: u16, rows: u16) -> Result<(), PtyError> {
        let managed = {
            let guard = self.ptys.read().expect("pty map lock poisoned");
            guard
                .get(pty_id)
                .cloned()
                .ok_or_else(|| PtyError::PtyNotFound(pty_id.to_string()))?
        };
        let c = cols.clamp(20, 400);
        let r = rows.clamp(5, 200);
        {
            let master = managed.master.lock().expect("pty master lock poisoned");
            let master = master
                .as_ref()
                .ok_or_else(|| PtyError::Io(std::io::Error::other("pty closed")))?;
            master
                .resize(PtySize {
                    rows: r,
                    cols: c,
                    pixel_width: 0,
                    pixel_height: 0,
                })
                .map_err(|e| PtyError::Io(std::io::Error::other(e)))?;
        }
        let mut st = managed.state.lock().expect("pty state lock poisoned");
        st.cols = c;
        st.rows = r;
        Ok(())
    }

    pub fn kill(&self, pty_id: &str) -> Result<PtyInfo, PtyError> {
        let managed = {
            let guard = self.ptys.read().expect("pty map lock poisoned");
            guard
                .get(pty_id)
                .cloned()
                .ok_or_else(|| PtyError::PtyNotFound(pty_id.to_string()))?
        };
        terminate_pty_process_group(&managed);
        let mut st = managed.state.lock().expect("pty state lock poisoned");
        if st.status == SessionStatus::Running {
            st.status = SessionStatus::Killed;
        }
        Ok(st.info(pty_id))
    }

    pub fn list(&self) -> Vec<PtyInfo> {
        let guard = self.ptys.read().expect("pty map lock poisoned");
        let mut out: Vec<PtyInfo> = guard
            .iter()
            .map(|(id, p)| {
                let st = p.state.lock().expect("pty state lock poisoned");
                st.info(id)
            })
            .collect();
        out.sort_by_key(|p| p.started_at_ms);
        out
    }

    pub fn kill_all(&self) {
        let ptys: Vec<Arc<ManagedPty>> = {
            let guard = self.ptys.read().expect("pty map lock poisoned");
            guard.values().cloned().collect()
        };
        for p in ptys {
            terminate_pty_process_group(&p);
            let mut st = p.state.lock().expect("pty state lock poisoned");
            if st.status == SessionStatus::Running {
                st.status = SessionStatus::Killed;
            }
        }
    }
}

fn terminate_pty_process_group(managed: &ManagedPty) {
    {
        let mut killer = managed.killer.lock().expect("pty killer lock poisoned");
        if let Some(k) = killer.as_mut() {
            let _ = k.kill();
        }
    }
    #[cfg(unix)]
    {
        let pid = {
            let st = managed.state.lock().expect("pty state lock poisoned");
            if st.status == SessionStatus::Running {
                st.pid
            } else {
                0
            }
        };
        if pid != 0 {
            // portable-pty makes the child a session/group leader, so its pid is the pgid.
            // `killer.kill()` only sends SIGHUP to the leader; signal the whole group so
            // grandchildren holding the slave FD are terminated too.
            // SAFETY: `kill` with a negative pid targets the process group; a stale pgid
            // simply returns -1 (ESRCH) which is ignored.
            unsafe {
                let _ = kill(-(pid as i32), SIGTERM);
                let _ = kill(-(pid as i32), SIGKILL);
            }
        }
    }
}

fn evict_exited_ptys_locked(ptys: &mut HashMap<String, Arc<ManagedPty>>, max_exited: usize) {
    let mut exited: Vec<(String, u64)> = ptys
        .iter()
        .filter_map(|(id, pty)| {
            let st = pty.state.lock().expect("pty state lock poisoned");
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
        ptys.remove(&id);
    }
}

fn dsr_reply_for_chunk(chunk: &[u8]) -> Option<&'static [u8]> {
    if chunk.windows(4).any(|w| w == b"\x1b[6n") || chunk.windows(5).any(|w| w == b"\x1b[?6n") {
        return Some(b"\x1b[1;1R");
    }
    if chunk.windows(4).any(|w| w == b"\x1b[5n") {
        return Some(b"\x1b[0n");
    }
    None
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
    use std::collections::BTreeMap;

    #[tokio::test]
    async fn pty_spawns_echoes_resizes_and_replays() {
        let mgr = PtyManager::new();
        let info = mgr
            .spawn(SpawnPtyParams {
                pty_id: "pty-test-1".into(),
                command: "/bin/sh".into(),
                args: vec!["-c".into(), "stty size; echo PTY_HELLO".into()],
                cwd: "/tmp".into(),
                env: BTreeMap::new(),
                cols: 92,
                rows: 31,
                replay_capacity_bytes: 64 * 1024,
            })
            .unwrap();
        assert_eq!(info.cols, 92);
        assert_eq!(info.rows, 31);

        let (meta, replayed, mut rx) = mgr.attach("pty-test-1", 0).unwrap();
        let mut text = String::new();
        for c in replayed {
            let bytes = BASE64.decode(&c.data_base64).unwrap();
            text.push_str(&String::from_utf8_lossy(&bytes));
        }

        if meta.status == SessionStatus::Running {
            loop {
                match rx.recv().await {
                    Ok(PtyEvent::Output(chunk)) => {
                        let bytes = BASE64.decode(&chunk.data_base64).unwrap();
                        text.push_str(&String::from_utf8_lossy(&bytes));
                    }
                    Ok(PtyEvent::Exit(_)) => break,
                    Err(_) => break,
                }
            }
        }
        assert!(text.contains("31 92"), "expected PTY size 31 92, got: {text}");
        assert!(text.contains("PTY_HELLO"), "expected PTY_HELLO, got: {text}");
    }

    #[test]
    fn pty_replay_buffer_bounds_one_byte_chunks_and_tracks_exact_bytes() {
        let mut st = PtyState {
            pid: 1,
            cols: 80,
            rows: 24,
            status: SessionStatus::Running,
            exit_code: None,
            started_at_ms: 1,
            exited_at_ms: None,
            next_seq: 1,
            replay_capacity_bytes: 16 * 1024,
            replay_bytes: 0,
            replay: VecDeque::new(),
        };
        for i in 0..10_000u32 {
            let raw = [i as u8];
            let encoded = BASE64.encode(raw);
            st.push_output("pty-replay", encoded, raw.len(), 1);
        }
        let max_expected = (16 * 1024) / (1 + REPLAY_ENTRY_OVERHEAD_BYTES);
        assert!(st.replay.len() <= max_expected, "replay len {} > {}", st.replay.len(), max_expected);
        assert!(st.replay.len() <= MAX_REPLAY_ENTRIES);
        assert!(st.replay_bytes <= st.replay_capacity_bytes);
        let exact_sum: usize = st.replay.iter().map(|e| e.accounted_bytes).sum();
        assert_eq!(st.replay_bytes, exact_sum);
    }
}
