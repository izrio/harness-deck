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
        // Acquire routes before secrets to match the lock order in `resolve_route` / `redact`.
        let mut routes = self.routes.write().expect("vault routes lock poisoned");
        let deleted = {
            let mut secrets = self.secrets.write().expect("vault secrets lock poisoned");
            secrets.remove(secret_id).is_some()
        };
        if deleted {
            routes.retain(|(_, route)| route.secret_id != secret_id);
        }
        deleted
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
        validate_upstream_base_url(&upstream)?;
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

    /// Revoke only the exact ephemeral tokens belonging to a specific spawn instance,
    /// leaving any newer spawn under the same `session_id` untouched.
    pub fn revoke_tokens(&self, tokens: &[String]) -> usize {
        if tokens.is_empty() {
            return 0;
        }
        let mut routes = self.routes.write().expect("vault routes lock poisoned");
        let before = routes.len();
        routes.retain(|(stored, _)| {
            !tokens
                .iter()
                .any(|tok| constant_time_eq(stored.as_bytes(), tok.as_bytes()))
        });
        before - routes.len()
    }

    /// Redact any known secret value or active ephemeral route token from diagnostic log strings.
    pub fn redact(&self, input: &str) -> String {
        let routes = self.routes.read().expect("vault routes lock poisoned");
        let secrets = self.secrets.read().expect("vault secrets lock poisoned");
        let mut values: Vec<&str> = secrets
            .values()
            .filter(|s| s.len() >= 6)
            .map(|s| s.as_str())
            .collect();
        values.extend(
            routes
                .iter()
                .filter(|(token, _)| token.len() >= 8)
                .map(|(token, _)| token.as_str()),
        );
        // Longest first so shorter substrings cannot break redaction of longer secrets.
        values.sort_by_key(|v| std::cmp::Reverse(v.len()));
        let mut out = input.to_string();
        for value in values {
            if out.contains(value) {
                out = out.replace(value, "[REDACTED]");
            }
        }
        out
    }
}

fn validate_upstream_base_url(url: &str) -> Result<(), VaultError> {
    let invalid = || VaultError::InvalidUpstreamUrl(url.to_string());
    let Some(rest) = url
        .strip_prefix("http://")
        .or_else(|| url.strip_prefix("https://"))
    else {
        return Err(invalid());
    };
    if rest.is_empty()
        || rest.contains('@')
        || rest.contains('?')
        || rest.contains('#')
        || rest.contains('\\')
        || rest.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return Err(invalid());
    }
    let authority = rest.split('/').next().unwrap_or("");
    if authority.is_empty() {
        return Err(invalid());
    }
    if let Some(after_bracket) = authority.strip_prefix('[') {
        let Some((ipv6_host, port_part)) = after_bracket.split_once(']') else {
            return Err(invalid());
        };
        if ipv6_host.is_empty() {
            return Err(invalid());
        }
        if !port_part.is_empty() {
            let Some(port) = port_part.strip_prefix(':') else {
                return Err(invalid());
            };
            if port.is_empty() || !port.bytes().all(|b| b.is_ascii_digit()) {
                return Err(invalid());
            }
        }
    } else if let Some((host, port)) = authority.rsplit_once(':') {
        if host.is_empty() || port.is_empty() || !port.bytes().all(|b| b.is_ascii_digit()) {
            return Err(invalid());
        }
    }
    Ok(())
}

/// Generate a cryptographically random 32-byte key scrubbed on drop.
pub fn generate_random_key() -> Zeroizing<[u8; 32]> {
    let mut bytes = Zeroizing::new([0u8; 32]);
    rand::thread_rng().fill_bytes(&mut *bytes);
    bytes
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
    let len_eq = std::hint::black_box(a.len() == b.len());
    let mut diff = 0u8;
    // Always scan the full maximum length with no early short-circuit on length mismatch.
    for i in 0..a.len().max(b.len()) {
        let x = a.get(i).copied().unwrap_or(0);
        let y = b.get(i).copied().unwrap_or(0);
        diff |= std::hint::black_box(x ^ y);
    }
    std::hint::black_box(len_eq && diff == 0)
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

    #[test]
    fn delete_secret_revokes_routes_and_prevents_token_resurrection() {
        let vault = SecretVault::new();
        vault.put_secret("acct:a", "sk-a-super-secret-value".into()).unwrap();
        vault.put_secret("acct:b", "sk-b-other-secret-value".into()).unwrap();

        let tok_a = vault
            .mint_session_route("sess-a", "acct:a", "https://api.a.test", "x-api-key", "")
            .unwrap();
        let tok_b = vault
            .mint_session_route("sess-b", "acct:b", "https://api.b.test", "x-api-key", "")
            .unwrap();
        assert!(vault.resolve_route(&tok_a).is_some());
        assert!(vault.resolve_route(&tok_b).is_some());

        assert!(vault.delete_secret("acct:a"));
        assert!(vault.resolve_route(&tok_a).is_none());
        assert!(vault.resolve_route(&tok_b).is_some());

        // Re-inserting under the same secret id must not resurrect the old token.
        vault.put_secret("acct:a", "sk-a-rotated-secret-value".into()).unwrap();
        assert!(vault.resolve_route(&tok_a).is_none());
        assert_eq!(
            vault.resolve_route(&tok_b).unwrap().header_value.as_str(),
            "sk-b-other-secret-value"
        );
    }

    #[test]
    fn redact_replaces_longest_overlapping_secrets_and_route_tokens() {
        let vault = SecretVault::new();
        let short = "sk-overlap-abc";
        let long = "sk-overlap-abc-longer-suffix";
        vault.put_secret("short", short.into()).unwrap();
        vault.put_secret("long", long.into()).unwrap();
        let token = vault
            .mint_session_route("sess", "long", "https://api.test", "x-api-key", "")
            .unwrap();

        let input = format!("leak {long} and {short} via {token}");
        let redacted = vault.redact(&input);
        assert!(!redacted.contains(long));
        assert!(!redacted.contains(short));
        assert!(!redacted.contains(&token));
        assert_eq!(redacted.matches("[REDACTED]").count(), 3);
    }

    #[test]
    fn validates_upstream_base_url_strictly() {
        let vault = SecretVault::new();
        vault.put_secret("ok", "sk-valid-secret-123".into()).unwrap();
        for good in [
            "http://127.0.0.1:8080",
            "https://api.example.com/v1/",
            "https://[::1]:8443/base",
        ] {
            assert!(
                vault
                    .mint_session_route("s1", "ok", good, "x-api-key", "")
                    .is_ok(),
                "expected valid upstream url: {good}"
            );
        }
        for bad in [
            "http://",
            "https://",
            "https://:8080",
            "https://[]",
            "https://[::1",
            "https://[::1]:abc",
            "https://api.example.com:abc",
            "https://user:pass@api.example.com",
            "https://api.example.com?key=1",
            "https://api.example.com#frag",
            "https://api.example.com/path with space",
            "https://api.example.com\n/path",
            "https://api.example.com\t/path",
            "https://api.example.com\\evil",
            "https://@api.example.com",
        ] {
            assert!(
                matches!(
                    vault.mint_session_route("s1", "ok", bad, "x-api-key", ""),
                    Err(VaultError::InvalidUpstreamUrl(_))
                ),
                "expected invalid upstream url: {bad}"
            );
        }
    }

    #[test]
    fn revoke_tokens_only_removes_target_spawn_instance_and_generates_random_keys() {
        let vault = SecretVault::new();
        vault.put_secret("acct", "sk-secret-value-123".into()).unwrap();

        let tok_old = vault
            .mint_session_route("sess-reuse", "acct", "https://api.test", "x-api-key", "")
            .unwrap();
        let tok_new = vault
            .mint_session_route("sess-reuse", "acct", "https://api.test", "x-api-key", "")
            .unwrap();

        assert_eq!(vault.revoke_tokens(std::slice::from_ref(&tok_old)), 1);
        assert!(vault.resolve_route(&tok_old).is_none());
        assert!(vault.resolve_route(&tok_new).is_some());
        assert_eq!(vault.revoke_tokens(&[]), 0);

        let k1 = generate_random_key();
        let k2 = generate_random_key();
        assert_ne!(&*k1, &*k2);
        assert_ne!(&*k1, &[0u8; 32]);
    }
}
