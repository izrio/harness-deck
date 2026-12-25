use rand::RngCore;
use std::collections::HashMap;
use std::sync::RwLock;
use thiserror::Error;
use zeroize::Zeroizing;

#[derive(Debug, Error)]
pub enum VaultError {
    #[error("secret not found: {0}")]
    SecretNotFound(String),
    #[error("invalid secret id")]
    InvalidSecretId,
    #[error("invalid upstream url: {0}")]
    InvalidUpstreamUrl(String),
}

/// Per-session ephemeral route binding stored in memory.
#[derive(Debug, Clone)]
pub struct SessionGatewayRoute {
    pub session_id: String,
    pub secret_id: String,
    pub upstream_base_url: String,
    pub auth_header: String,
    pub auth_prefix: String,
}

/// Resolved upstream target + real secret returned only inside the local gateway process.
pub struct ResolvedGatewayRoute {
    pub session_id: String,
    pub upstream_base_url: String,
    pub auth_header: String,
    pub header_value: Zeroizing<String>,
}

/// In-memory zeroizing credential vault + per-session ephemeral token store.
///
/// Real upstream API keys and OAuth tokens stay strictly inside this struct
/// (scrubbed with `zeroize` on drop/overwrite) and are never placed into child
/// process environments or config files.
#[derive(Default)]
pub struct SecretVault {
    secrets: RwLock<HashMap<String, Zeroizing<String>>>,
    /// Active ephemeral session tokens paired with their gateway routes (constant-time scanned).
    routes: RwLock<Vec<(Zeroizing<String>, SessionGatewayRoute)>>,
}

impl SecretVault {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn put_secret(&self, secret_id: impl Into<String>, value: String) -> Result<(), VaultError> {
        let id = secret_id.into();
        if id.trim().is_empty() || id.len() > 256 {
            return Err(VaultError::InvalidSecretId);
        }
        let mut guard = self.secrets.write().expect("vault secrets lock poisoned");
        guard.insert(id, Zeroizing::new(value));
        Ok(())
    }

    pub fn delete_secret(&self, secret_id: &str) -> bool {
        let mut guard = self.secrets.write().expect("vault secrets lock poisoned");
        guard.remove(secret_id).is_some()
    }

    pub fn list_secret_ids(&self) -> Vec<String> {
        let guard = self.secrets.read().expect("vault secrets lock poisoned");
        let mut ids: Vec<String> = guard.keys().cloned().collect();
        ids.sort();
        ids
    }

    /// Mint an ephemeral per-session token (`sk-halo-s-...`) bound to a stored secret.
    pub fn mint_session_route(
        &self,
        session_id: impl Into<String>,
        secret_id: impl Into<String>,
        upstream_base_url: impl Into<String>,
        auth_header: impl Into<String>,
        auth_prefix: impl Into<String>,
    ) -> Result<String, VaultError> {
        let secret_id = secret_id.into();
        let upstream = upstream_base_url.into().trim_end_matches('/').to_string();
        if !(upstream.starts_with("http://") || upstream.starts_with("https://")) {
            return Err(VaultError::InvalidUpstreamUrl(upstream));
        }
        {
            let secrets = self.secrets.read().expect("vault secrets lock poisoned");
            if !secrets.contains_key(&secret_id) {
                return Err(VaultError::SecretNotFound(secret_id));
            }
        }

        let token = generate_ephemeral_token();
        let route = SessionGatewayRoute {
            session_id: session_id.into(),
            secret_id,
            upstream_base_url: upstream,
            auth_header: auth_header.into(),
            auth_prefix: auth_prefix.into(),
        };
        let mut routes = self.routes.write().expect("vault routes lock poisoned");
        routes.push((Zeroizing::new(token.clone()), route));
        Ok(token)
    }

    /// Resolve a presented ephemeral session token in constant time against all active tokens.
    pub fn resolve_route(&self, presented_token: &str) -> Option<ResolvedGatewayRoute> {
        let routes = self.routes.read().expect("vault routes lock poisoned");
        let mut matched: Option<SessionGatewayRoute> = None;
        for (stored_token, route) in routes.iter() {
            if constant_time_eq(stored_token.as_bytes(), presented_token.as_bytes()) {
                matched = Some(route.clone());
            }
        }
        let route = matched?;
        let secrets = self.secrets.read().expect("vault secrets lock poisoned");
        let secret = secrets.get(&route.secret_id)?;
        let header_value = Zeroizing::new(format!("{}{}", route.auth_prefix, secret.as_str()));
        Some(ResolvedGatewayRoute {
            session_id: route.session_id,
            upstream_base_url: route.upstream_base_url,
            auth_header: route.auth_header,
            header_value,
        })
    }

    /// Revoke all ephemeral gateway tokens minted for a session (called on session exit/kill).
    pub fn revoke_session(&self, session_id: &str) -> usize {
        let mut routes = self.routes.write().expect("vault routes lock poisoned");
        let before = routes.len();
        routes.retain(|(_, route)| route.session_id != session_id);
        before - routes.len()
    }

    /// Redact any known secret value from diagnostic log strings.
    pub fn redact(&self, input: &str) -> String {
        let secrets = self.secrets.read().expect("vault secrets lock poisoned");
        let mut out = input.to_string();
        for secret in secrets.values() {
            if secret.len() >= 6 && out.contains(secret.as_str()) {
                out = out.replace(secret.as_str(), "[REDACTED]");
            }
        }
        out
    }
}

/// Generate a cryptographically random hex token for IPC loopback authentication.
pub fn generate_auth_token() -> String {
    let mut bytes = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut bytes);
    let mut hex = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{:02x}", b);
    }
    hex
}

fn generate_ephemeral_token() -> String {
    let mut bytes = [0u8; 24];
    rand::thread_rng().fill_bytes(&mut bytes);
    let mut hex = String::with_capacity(bytes.len() * 2 + 10);
    hex.push_str("sk-halo-s-");
    for b in bytes {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{:02x}", b);
    }
    hex
}

pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mint_resolve_and_revoke_session_route() {
        let vault = SecretVault::new();
        vault
            .put_secret("acct:claude:work", "sk-ant-real-super-secret".into())
            .unwrap();

        let token = vault
            .mint_session_route(
                "sess-1",
                "acct:claude:work",
                "https://api.anthropic.com/",
                "x-api-key",
                "",
            )
            .unwrap();

        assert!(token.starts_with("sk-halo-s-"));
        assert!(!token.contains("sk-ant-real"));

        let resolved = vault.resolve_route(&token).expect("route should resolve");
        assert_eq!(resolved.session_id, "sess-1");
        assert_eq!(resolved.upstream_base_url, "https://api.anthropic.com");
        assert_eq!(resolved.auth_header, "x-api-key");
        assert_eq!(resolved.header_value.as_str(), "sk-ant-real-super-secret");

        assert!(vault.resolve_route("sk-halo-s-wrong").is_none());
        assert_eq!(
            vault.redact("leak sk-ant-real-super-secret here"),
            "leak [REDACTED] here"
        );

        assert_eq!(vault.revoke_session("sess-1"), 1);
        assert!(vault.resolve_route(&token).is_none());
    }

    #[test]
    fn validates_secret_id_and_upstream_url() {
        let vault = SecretVault::new();
        assert!(matches!(
            vault.put_secret("", "value".into()),
            Err(VaultError::InvalidSecretId)
        ));
        assert!(matches!(
            vault.put_secret("   ", "value".into()),
            Err(VaultError::InvalidSecretId)
        ));
        assert!(matches!(
            vault.put_secret("a".repeat(257), "value".into()),
            Err(VaultError::InvalidSecretId)
        ));

        vault
            .put_secret("ok", "sk-valid-secret-123".into())
            .unwrap();
        assert!(matches!(
            vault.mint_session_route("s1", "missing", "https://api.example.com", "x-api-key", ""),
            Err(VaultError::SecretNotFound(_))
        ));
        for bad_url in ["ftp://example.com", "file:///etc/passwd", "javascript:alert(1)", "example.com"] {
            assert!(matches!(
                vault.mint_session_route("s1", "ok", bad_url, "x-api-key", ""),
                Err(VaultError::InvalidUpstreamUrl(_))
            ));
        }
    }

    #[test]
    fn handles_overwrite_delete_list_and_per_session_revocation() {
        let vault = SecretVault::new();
        vault.put_secret("b", "secret-bbbbbb".into()).unwrap();
        vault.put_secret("a", "secret-aaaaaa".into()).unwrap();
        assert_eq!(vault.list_secret_ids(), vec!["a", "b"]);

        let tok_a = vault
            .mint_session_route("sess-a", "a", "https://api.a.test", "authorization", "Bearer ")
            .unwrap();
        let tok_b = vault
            .mint_session_route("sess-b", "b", "https://api.b.test", "x-api-key", "")
            .unwrap();

        // Overwriting secret updates resolved header value immediately.
        vault.put_secret("a", "secret-aaaaaa-v2".into()).unwrap();
        assert_eq!(
            vault.resolve_route(&tok_a).unwrap().header_value.as_str(),
            "Bearer secret-aaaaaa-v2"
        );

        // Revoking one session leaves the other session's route intact.
        assert_eq!(vault.revoke_session("sess-a"), 1);
        assert!(vault.resolve_route(&tok_a).is_none());
        assert!(vault.resolve_route(&tok_b).is_some());

        // Deleting a secret invalidates routes bound to it.
        assert!(vault.delete_secret("b"));
        assert!(!vault.delete_secret("b"));
        assert!(vault.resolve_route(&tok_b).is_none());
        assert_eq!(vault.list_secret_ids(), vec!["a"]);
    }

    #[test]
    fn redact_skips_short_secrets_and_auth_token_helpers_work() {
        let vault = SecretVault::new();
        vault.put_secret("short", "12345".into()).unwrap();
        vault.put_secret("long", "secret-token-xyz".into()).unwrap();
        assert_eq!(
            vault.redact("keep 12345 hide secret-token-xyz and secret-token-xyz"),
            "keep 12345 hide [REDACTED] and [REDACTED]"
        );

        let t1 = generate_auth_token();
        let t2 = generate_auth_token();
        assert_eq!(t1.len(), 64);
        assert!(t1.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()));
        assert_ne!(t1, t2);
        assert!(constant_time_eq(t1.as_bytes(), t1.as_bytes()));
        assert!(!constant_time_eq(t1.as_bytes(), t2.as_bytes()));
        assert!(!constant_time_eq(b"abc", b"abcd"));
    }
}
