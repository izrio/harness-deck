use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

pub const PROTOCOL_VERSION: u32 = 1;

/// JSON-RPC 2.0 request frame (NDJSON over UDS / loopback pipe).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RpcRequest {
    pub id: Value,
    pub method: String,
    #[serde(default)]
    pub params: Value,
}

/// JSON-RPC 2.0 response frame.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RpcResponse {
    pub id: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<RpcError>,
}

impl RpcResponse {
    pub fn ok(id: Value, result: Value) -> Self {
        Self {
            id,
            result: Some(result),
            error: None,
        }
    }

    pub fn err(id: Value, code: i32, message: impl Into<String>) -> Self {
        Self {
            id,
            result: None,
            error: Some(RpcError {
                code,
                message: message.into(),
            }),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RpcError {
    pub code: i32,
    pub message: String,
}

/// Server-pushed JSON-RPC notification (no `id`).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RpcNotification {
    pub method: String,
    pub params: Value,
}

/// Platform isolation capabilities probed at runtime.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PlatformCapabilities {
    pub os: String,
    pub arch: String,
    pub user_mount_ns: bool,
    pub landlock: bool,
    pub seatbelt: bool,
    pub job_object: bool,
    pub process_group_kill: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PingResult {
    pub version: String,
    pub protocol_version: u32,
    pub pid: u32,
    pub gateway_origin: String,
    pub capabilities: PlatformCapabilities,
}

/// Session sandbox strength level.
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum IsolationLevel {
    /// Only process group / Job Object supervision + explicit bind mounts / env overrides.
    Off,
    /// Restrict writes to workspace/config/temp and mask denied credential paths.
    #[default]
    Workspace,
    /// Same as Workspace plus stricter environment/network boundaries.
    Strict,
}

/// Bind-mount specification for per-session file or directory shadowing.
///
/// On Linux/WSL2, `source` is bind-mounted over `target` inside a private user+mount
/// namespace so concurrent sessions can see distinct credentials at the same hardcoded path
/// without modifying the host filesystem.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BindMountSpec {
    pub source: String,
    pub target: String,
    #[serde(default)]
    pub read_only: bool,
}

/// Credential gateway route attached to an isolated session.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SessionGatewayBinding {
    /// Vault secret key holding the real upstream API key / OAuth token.
    pub secret_id: String,
    /// Real upstream base URL, e.g. `https://api.anthropic.com` or `http://127.0.0.1:8080`.
    pub upstream_base_url: String,
    /// Header name used when injecting the real secret upstream (e.g. `authorization`, `x-api-key`).
    pub auth_header: String,
    /// Optional prefix before the secret value (e.g. `"Bearer "` for Authorization).
    #[serde(default)]
    pub auth_prefix: String,
    /// Env var name inside child process that receives the local gateway base URL.
    pub url_env_key: String,
    /// Optional env var name inside child process that receives the ephemeral session token.
    #[serde(default)]
    pub token_env_key: Option<String>,
}

/// Declarative isolation contract passed by the IDE host to `halo-daemon`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionIsolationSpec {
    #[serde(default)]
    pub level: IsolationLevel,
    #[serde(default)]
    pub backend_id: Option<String>,
    #[serde(default)]
    pub account_id: Option<String>,
    #[serde(default)]
    pub workspace_dir: Option<String>,
    #[serde(default)]
    pub config_dir: Option<String>,
    #[serde(default)]
    pub temp_dir: Option<String>,
    #[serde(default)]
    pub writable_paths: Vec<String>,
    /// Files or directories masked out inside the child's namespace (e.g. other accounts' creds).
    #[serde(default)]
    pub deny_read_paths: Vec<String>,
    /// Per-session bind mounts (e.g. L2 hardcoded credential paths).
    #[serde(default)]
    pub bind_mounts: Vec<BindMountSpec>,
    /// Sensitive host env keys explicitly stripped from the child process environment.
    #[serde(default)]
    pub strip_env_keys: Vec<String>,
    /// Optional zero-plaintext gateway routes minted exclusively for this session.
    #[serde(default)]
    pub gateway_bindings: Vec<SessionGatewayBinding>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpawnSessionParams {
    pub session_id: String,
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    pub cwd: String,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    #[serde(default)]
    pub isolation: SessionIsolationSpec,
    #[serde(default)]
    pub windows_verbatim_arguments: bool,
    #[serde(default = "default_replay_capacity")]
    pub replay_capacity_bytes: usize,
}

fn default_replay_capacity() -> usize {
    512 * 1024
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum SessionStatus {
    Running,
    Exited,
    Killed,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IsolationReport {
    pub level: IsolationLevel,
    pub mount_ns_applied: bool,
    pub landlock_applied: bool,
    pub seatbelt_applied: bool,
    pub job_object_applied: bool,
    pub bind_mount_count: usize,
    pub masked_path_count: usize,
    pub gateway_route_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionInfo {
    pub session_id: String,
    pub pid: u32,
    pub status: SessionStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    pub started_at_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exited_at_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub backend_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
    pub isolation: IsolationReport,
    pub last_seq: u64,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum OutputStream {
    Stdout,
    Stderr,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutputChunk {
    pub session_id: String,
    pub seq: u64,
    pub stream: OutputStream,
    pub data_base64: String,
    pub timestamp_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionExitEvent {
    pub session_id: String,
    pub status: SessionStatus,
    pub exit_code: Option<i32>,
    pub exited_at_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachSessionParams {
    pub session_id: String,
    #[serde(default)]
    pub after_seq: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachSessionResult {
    pub session: SessionInfo,
    pub replayed: Vec<OutputChunk>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteSessionParams {
    pub session_id: String,
    pub data_base64: String,
    #[serde(default)]
    pub close_stdin: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KillSessionParams {
    pub session_id: String,
    #[serde(default)]
    pub force: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultPutParams {
    pub secret_id: String,
    pub value: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultDeleteParams {
    pub secret_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetProxyParams {
    #[serde(default)]
    pub http_proxy: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpawnPtyParams {
    pub pty_id: String,
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    pub cwd: String,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    #[serde(default = "default_pty_cols")]
    pub cols: u16,
    #[serde(default = "default_pty_rows")]
    pub rows: u16,
    #[serde(default = "default_replay_capacity")]
    pub replay_capacity_bytes: usize,
}

fn default_pty_cols() -> u16 {
    100
}

fn default_pty_rows() -> u16 {
    28
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PtyInfo {
    pub pty_id: String,
    pub pid: u32,
    pub cols: u16,
    pub rows: u16,
    pub status: SessionStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    pub started_at_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exited_at_ms: Option<u64>,
    pub last_seq: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PtyOutputChunk {
    pub pty_id: String,
    pub seq: u64,
    pub data_base64: String,
    pub timestamp_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PtyExitEvent {
    pub pty_id: String,
    pub status: SessionStatus,
    pub exit_code: Option<i32>,
    pub exited_at_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachPtyParams {
    pub pty_id: String,
    #[serde(default)]
    pub after_seq: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachPtyResult {
    pub pty: PtyInfo,
    pub replayed: Vec<PtyOutputChunk>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WritePtyParams {
    pub pty_id: String,
    pub data_base64: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResizePtyParams {
    pub pty_id: String,
    pub cols: u16,
    pub rows: u16,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KillPtyParams {
    pub pty_id: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn spawn_session_params_round_trips_windows_verbatim_arguments() {
        let parsed: SpawnSessionParams = serde_json::from_str(
            r#"{"sessionId":"s1","command":"cmd.exe","args":["/d","/s","/c","\"zcode.cmd\""],"cwd":"C:\\ws","windowsVerbatimArguments":true}"#,
        )
        .expect("parse SpawnSessionParams");
        assert!(parsed.windows_verbatim_arguments);

        let default_parsed: SpawnSessionParams = serde_json::from_str(
            r#"{"sessionId":"s2","command":"zcode","cwd":"/tmp"}"#,
        )
        .expect("parse default SpawnSessionParams");
        assert!(!default_parsed.windows_verbatim_arguments);
    }
}
