use halo_protocol::{IsolationReport, PlatformCapabilities, SessionIsolationSpec};
use std::collections::BTreeMap;
use std::path::PathBuf;
use thiserror::Error;
use tokio::process::Child;

#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "windows")]
mod windows;

#[derive(Debug, Error)]
pub enum SandboxError {
    #[error("failed to prepare isolation path '{path}': {source}")]
    PreparePath {
        path: String,
        #[source]
        source: std::io::Error,
    },
    #[error("failed to spawn isolated process: {0}")]
    Spawn(#[from] std::io::Error),
    #[error("invalid path containing interior NUL byte: {0}")]
    InvalidPath(String),
}

/// Request passed to platform sandbox spawner.
pub struct SandboxSpawnRequest {
    pub command: String,
    pub args: Vec<String>,
    pub cwd: PathBuf,
    pub env: BTreeMap<String, String>,
    pub isolation: SessionIsolationSpec,
    pub windows_verbatim_arguments: bool,
}

/// RAII guard that removes temporary mask directories when dropped.
pub struct CleanupGuard(pub Vec<PathBuf>);

impl Drop for CleanupGuard {
    fn drop(&mut self) {
        for dir in &self.0 {
            let _ = std::fs::remove_dir_all(dir);
        }
    }
}

/// Handle to a spawned isolated child process plus cleanup resources.
pub struct SpawnedProcess {
    pub child: Child,
    pub pid: u32,
    pub report: IsolationReport,
    /// Temporary empty mask directories cleaned up after process exit.
    pub cleanup: CleanupGuard,
    #[cfg(target_os = "windows")]
    pub job_handle: Option<windows::JobHandle>,
}

/// Detect available OS isolation primitives on the current host.
pub fn detect_capabilities() -> PlatformCapabilities {
    #[cfg(target_os = "linux")]
    {
        linux::detect_capabilities()
    }
    #[cfg(target_os = "macos")]
    {
        macos::detect_capabilities()
    }
    #[cfg(target_os = "windows")]
    {
        windows::detect_capabilities()
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
    {
        PlatformCapabilities {
            os: std::env::consts::OS.to_string(),
            arch: std::env::consts::ARCH.to_string(),
            ..Default::default()
        }
    }
}

/// Build the final sanitized environment for the child process.
pub fn build_child_env(
    requested: &BTreeMap<String, String>,
    strip_env_keys: &[String],
) -> BTreeMap<String, String> {
    build_child_env_from_base(
        std::env::vars().collect(),
        requested,
        strip_env_keys,
        cfg!(target_os = "windows"),
    )
}

fn build_child_env_from_base(
    mut env: BTreeMap<String, String>,
    requested: &BTreeMap<String, String>,
    strip_env_keys: &[String],
    case_insensitive: bool,
) -> BTreeMap<String, String> {
    if case_insensitive {
        env.retain(|k, _| !strip_env_keys.iter().any(|s| k.eq_ignore_ascii_case(s)));
        for (k, v) in requested {
            env.retain(|existing, _| !existing.eq_ignore_ascii_case(k));
            env.insert(k.clone(), v.clone());
        }
    } else {
        for key in strip_env_keys {
            env.remove(key);
        }
        for (k, v) in requested {
            env.insert(k.clone(), v.clone());
        }
    }
    env
}

/// Spawn a child process inside the strongest supported isolation for this platform.
pub fn spawn_isolated(req: SandboxSpawnRequest) -> Result<SpawnedProcess, SandboxError> {
    #[cfg(target_os = "linux")]
    {
        linux::spawn_isolated(req)
    }
    #[cfg(target_os = "macos")]
    {
        macos::spawn_isolated(req)
    }
    #[cfg(target_os = "windows")]
    {
        windows::spawn_isolated(req)
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
    {
        Err(SandboxError::Spawn(std::io::Error::new(
            std::io::ErrorKind::Unsupported,
            "unsupported platform",
        )))
    }
}

/// Terminate an entire process tree (process group on Unix, Job Object / taskkill on Windows).
pub fn kill_process_tree(pid: u32, force: bool) -> std::io::Result<()> {
    #[cfg(target_os = "linux")]
    {
        linux::kill_process_tree(pid, force)
    }
    #[cfg(target_os = "macos")]
    {
        macos::kill_process_tree(pid, force)
    }
    #[cfg(target_os = "windows")]
    {
        windows::kill_process_tree(pid, force)
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
    {
        let _ = (pid, force);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn build_child_env_strips_inherited_keys_and_preserves_explicit_overrides() {
        let strip_key = "HALO_TEST_STRIP_KEY_991";
        let override_key = "HALO_TEST_OVERRIDE_KEY_992";
        std::env::set_var(strip_key, "host-secret");
        std::env::set_var(override_key, "host-old");

        let mut requested = BTreeMap::new();
        requested.insert(override_key.to_string(), "ephemeral-token".to_string());
        requested.insert("HALO_TEST_NEW_KEY_993".to_string(), "value".to_string());

        let env = build_child_env(
            &requested,
            &[strip_key.to_string(), override_key.to_string()],
        );

        std::env::remove_var(strip_key);
        std::env::remove_var(override_key);

        assert!(!env.contains_key(strip_key));
        assert_eq!(env.get(override_key).map(String::as_str), Some("ephemeral-token"));
        assert_eq!(env.get("HALO_TEST_NEW_KEY_993").map(String::as_str), Some("value"));
    }

    #[test]
    fn build_child_env_replaces_and_strips_case_insensitively_on_windows() {
        let mut base = BTreeMap::new();
        base.insert("Path".to_string(), "C:\\Windows\\System32".to_string());
        base.insert("Api_Key".to_string(), "secret".to_string());

        let mut requested = BTreeMap::new();
        requested.insert("PATH".to_string(), "C:\\Users\\demo\\npm;C:\\Windows\\System32".to_string());

        let env = build_child_env_from_base(base, &requested, &["API_KEY".to_string()], true);
        assert!(!env.contains_key("Path"));
        assert!(!env.contains_key("Api_Key"));
        assert_eq!(
            env.get("PATH").map(String::as_str),
            Some("C:\\Users\\demo\\npm;C:\\Windows\\System32")
        );
    }
}
