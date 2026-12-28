//! On-device reversible privacy masking for `halo-daemon` gateway.
//!
//! Parity implementation with TypeScript `packages/extension/src/providers/privacyMasking.ts`:
//! - Pure-Rust RFC 6234 SHA-256 + RFC 2104/4231 HMAC-SHA256 (zero external crypto crates)
//! - Deterministic reversible placeholders (`{{SECRET_<10hex>}}`, `{{EMAIL_<10hex>}}`,
//!   `{{IP_<10hex>}}`, `{{TERM_<10hex>}}`) preserving upstream Prompt Cache across turns/restarts
//! - High-precision scanners (PEM private keys, JWT, `sk-`, GitHub, AWS `AKIA`, Google `AIza`,
//!   Slack `xox*`, `Bearer <token>`, key-value secret assignments, emails, non-loopback IPv4,
//!   longest-first case-sensitive custom terms, case-insensitive `neverMask` allowlist)
//! - Safe JSON payload traversal preserving structural keys (`model`, `role`, `type`, `id`, etc.)
//! - Chunk-boundary & UTF-8 safe `StreamingRestorer` with `json_string_safe` SSE escaping

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::borrow::{Borrow, Cow};
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::RwLock;
use zeroize::Zeroizing;

pub const MAX_PRIVACY_TERMS: usize = 200;
pub const DEFAULT_MAX_MAPPING_ENTRIES: usize = 4096;
const MAX_PLACEHOLDER_BUFFER_LEN: usize = 24;
const DEFAULT_SESSION_ID: &str = "";

const PLACEHOLDER_PREFIXES: [&str; 4] = ["SECRET_", "EMAIL_", "IP_", "TERM_"];

const PROTECTED_JSON_KEYS: &[&str] = &[
    "model",
    "role",
    "type",
    "id",
    "tool_use_id",
    "tool_call_id",
    "call_id",
    "name",
    "media_type",
    "mime_type",
    "mimeType",
    "stop_reason",
    "finish_reason",
    "object",
    "status",
    "signature",
    "encoding",
    "format",
    "anthropic_version",
    "previous_response_id",
    "service_tier",
    "tool_choice",
    "stop",
    "stop_sequences",
    "cache_control",
];

const PROTECTED_ROOT_KEYS: &[&str] = &["tools", "response_format"];

const SAFE_UNQUOTED_KV_VALUES: &[&str] = &[
    "true",
    "false",
    "null",
    "none",
    "nil",
    "undefined",
    "string",
    "number",
    "boolean",
    "object",
    "any",
    "unknown",
    "void",
    "never",
    "optional",
    "required",
    "redacted",
];

const KV_SECRET_SUFFIXES: &[&str] = &[
    "password",
    "passwd",
    "api_key",
    "api-key",
    "apikey",
    "secret_key",
    "secret-key",
    "secretkey",
    "secret",
    "access_token",
    "access-token",
    "accesstoken",
    "auth_token",
    "auth-token",
    "authtoken",
    "refresh_token",
    "refresh-token",
    "refreshtoken",
    "client_secret",
    "client-secret",
    "clientsecret",
    "private_key",
    "private-key",
    "privatekey",
];

// ────────────────────────────────────────────────────────────
// Pure-Rust RFC 6234 SHA-256 & RFC 2104 HMAC-SHA256
// ────────────────────────────────────────────────────────────

const SHA256_K: [u32; 64] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

const SHA256_H0: [u32; 8] = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
];

pub fn sha256(data: &[u8]) -> [u8; 32] {
    let mut h = SHA256_H0;
    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut padded = Vec::with_capacity((data.len() + 9).div_ceil(64) * 64);
    padded.extend_from_slice(data);
    padded.push(0x80);
    while padded.len() % 64 != 56 {
        padded.push(0x00);
    }
    padded.extend_from_slice(&bit_len.to_be_bytes());

    let mut w = [0u32; 64];
    for chunk in padded.as_chunks::<64>().0 {
        for (i, word) in chunk.as_chunks::<4>().0.iter().enumerate() {
            w[i] = u32::from_be_bytes(*word);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }

        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let t1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(SHA256_K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let t2 = s0.wrapping_add(maj);

            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(t1);
            d = c;
            c = b;
            b = a;
            a = t1.wrapping_add(t2);
        }

        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
        h[5] = h[5].wrapping_add(f);
        h[6] = h[6].wrapping_add(g);
        h[7] = h[7].wrapping_add(hh);
    }

    let mut out = [0u8; 32];
    for (i, word) in h.iter().enumerate() {
        out[i * 4..i * 4 + 4].copy_from_slice(&word.to_be_bytes());
    }
    out
}

pub fn hmac_sha256(key: &[u8], message: &[u8]) -> [u8; 32] {
    let mut k_block = [0u8; 64];
    if key.len() > 64 {
        let hashed = sha256(key);
        k_block[..32].copy_from_slice(&hashed);
    } else {
        k_block[..key.len()].copy_from_slice(key);
    }

    let mut inner = Vec::with_capacity(64 + message.len());
    for b in k_block {
        inner.push(b ^ 0x36);
    }
    inner.extend_from_slice(message);
    let inner_hash = sha256(&inner);

    let mut outer = Vec::with_capacity(64 + 32);
    for b in k_block {
        outer.push(b ^ 0x5c);
    }
    outer.extend_from_slice(&inner_hash);
    sha256(&outer)
}

fn hex_encode_lower(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

// ────────────────────────────────────────────────────────────
// Config & Mapping Store
// ────────────────────────────────────────────────────────────

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PrivacyMaskingConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default = "default_true")]
    pub mask_secrets: bool,
    #[serde(default)]
    pub mask_emails: bool,
    #[serde(default)]
    pub mask_ips: bool,
    #[serde(default)]
    pub custom_terms: Vec<String>,
    #[serde(default)]
    pub never_mask: Vec<String>,
}

impl Default for PrivacyMaskingConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            mask_secrets: true,
            mask_emails: false,
            mask_ips: false,
            custom_terms: Vec::new(),
            never_mask: Vec::new(),
        }
    }
}

impl PrivacyMaskingConfig {
    pub fn sanitized(mut self) -> Self {
        self.custom_terms = clean_term_list(self.custom_terms);
        self.never_mask = clean_term_list(self.never_mask);
        self
    }
}

fn clean_term_list(items: Vec<String>) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for raw in items {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let owned = trimmed.to_string();
        if seen.insert(owned.clone()) {
            out.push(owned);
            if out.len() >= MAX_PRIVACY_TERMS {
                break;
            }
        }
    }
    out
}

#[allow(dead_code)]
#[derive(Debug, Clone)]
pub struct MaskResult {
    pub text: String,
    pub masked_count: usize,
    pub mappings: HashMap<String, String>,
}

#[allow(dead_code)]
#[derive(Debug, Clone)]
pub struct MaskedJsonPayload {
    pub body: Vec<u8>,
    pub masked_count: usize,
    pub mappings: HashMap<String, String>,
}

#[derive(Clone, Eq, PartialEq)]
struct ZeroizingKey(Zeroizing<String>);

impl std::hash::Hash for ZeroizingKey {
    fn hash<H: std::hash::Hasher>(&self, state: &mut H) {
        self.0.as_str().hash(state);
    }
}

impl Borrow<str> for ZeroizingKey {
    fn borrow(&self) -> &str {
        self.0.as_str()
    }
}

fn placeholder_matches_kind(ph: &str, kind: &str) -> bool {
    ph.as_bytes()
        .strip_prefix(b"{{")
        .and_then(|rest| rest.strip_prefix(kind.as_bytes()))
        .is_some_and(|tail| tail.first() == Some(&b'_'))
}

struct MappingStore {
    max_entries: usize,
    next_gen: u64,
    placeholder_to_original: HashMap<String, (ZeroizingKey, u64)>,
    original_to_placeholder: HashMap<ZeroizingKey, String>,
    order: VecDeque<(String, u64)>,
}

impl MappingStore {
    fn new(max_entries: usize) -> Self {
        Self {
            max_entries: max_entries.max(1),
            next_gen: 0,
            placeholder_to_original: HashMap::new(),
            original_to_placeholder: HashMap::new(),
            order: VecDeque::new(),
        }
    }

    fn compact_order_if_needed(&mut self) {
        if self.order.len() > self.max_entries.saturating_mul(4) {
            let map = &self.placeholder_to_original;
            self.order
                .retain(|(p, g)| map.get(p).is_some_and(|(_, cur_g)| *cur_g == *g));
        }
    }

    fn lookup_placeholder(&self, kind: &str, original: &str) -> Option<(&str, bool)> {
        let ph = self.original_to_placeholder.get(original)?;
        if !placeholder_matches_kind(ph, kind) {
            return None;
        }
        let (_, entry_gen) = self.placeholder_to_original.get(ph)?;
        let is_fresh = self.next_gen.saturating_sub(*entry_gen) <= (self.max_entries / 4) as u64;
        Some((ph.as_str(), is_fresh))
    }

    fn touch(&mut self, placeholder: &str) {
        let Some((_, entry_gen)) = self.placeholder_to_original.get_mut(placeholder) else {
            return;
        };
        self.next_gen = self.next_gen.saturating_add(1);
        let g = self.next_gen;
        *entry_gen = g;
        self.order.push_back((placeholder.to_string(), g));
        self.compact_order_if_needed();
    }

    fn insert(&mut self, placeholder: String, original: String) {
        let orig_key = ZeroizingKey(Zeroizing::new(original));
        self.next_gen = self.next_gen.saturating_add(1);
        let g = self.next_gen;

        if let Some((prev_orig, prev_gen)) = self.placeholder_to_original.get_mut(&placeholder) {
            if prev_orig.0.as_str() != orig_key.0.as_str() {
                let old_key = prev_orig.clone();
                if self.original_to_placeholder.get(&old_key).is_some_and(|p| p == &placeholder) {
                    self.original_to_placeholder.remove(&old_key);
                }
                *prev_orig = orig_key.clone();
            }
            *prev_gen = g;
            self.original_to_placeholder
                .insert(orig_key, placeholder.clone());
            self.order.push_back((placeholder, g));
            self.compact_order_if_needed();
            return;
        }

        while self.placeholder_to_original.len() >= self.max_entries {
            let Some((oldest_ph, oldest_gen)) = self.order.pop_front() else {
                break;
            };
            let is_live = self
                .placeholder_to_original
                .get(&oldest_ph)
                .is_some_and(|(_, cur_g)| *cur_g == oldest_gen);
            if !is_live {
                continue;
            }
            if let Some((old_orig, _)) = self.placeholder_to_original.remove(&oldest_ph) {
                if self
                    .original_to_placeholder
                    .get(&old_orig)
                    .is_some_and(|p| p == &oldest_ph)
                {
                    self.original_to_placeholder.remove(&old_orig);
                }
            }
        }

        self.order.push_back((placeholder.clone(), g));
        self.original_to_placeholder
            .insert(orig_key.clone(), placeholder.clone());
        self.placeholder_to_original
            .insert(placeholder, (orig_key, g));
        self.compact_order_if_needed();
    }

    fn get(&self, placeholder: &str) -> Option<&str> {
        self.placeholder_to_original
            .get(placeholder)
            .map(|(s, _)| s.0.as_str())
    }

    #[cfg(test)]
    fn snapshot(&self) -> HashMap<String, String> {
        self.placeholder_to_original
            .iter()
            .map(|(k, (v, _))| (k.clone(), v.0.as_str().to_string()))
            .collect()
    }
}

// ────────────────────────────────────────────────────────────
// PrivacyMasker
// ────────────────────────────────────────────────────────────

pub struct PrivacyMasker {
    config: PrivacyMaskingConfig,
    hmac_key: Zeroizing<String>,
    never_mask_lower: HashSet<String>,
    sorted_custom_terms: Vec<String>,
    max_entries: usize,
    /// Per-session mapping stores; placeholders registered in one session are never
    /// discoverable or restorable from another session.
    stores: RwLock<HashMap<String, MappingStore>>,
}

impl PrivacyMasker {
    pub fn new(config: PrivacyMaskingConfig, hmac_key: impl Into<String>) -> Self {
        Self::with_capacity(config, hmac_key, DEFAULT_MAX_MAPPING_ENTRIES)
    }

    pub fn with_capacity(
        config: PrivacyMaskingConfig,
        hmac_key: impl Into<String>,
        max_entries: usize,
    ) -> Self {
        let config = config.sanitized();
        let never_mask_lower = config
            .never_mask
            .iter()
            .map(|t| t.to_ascii_lowercase())
            .collect();
        let mut sorted_custom_terms = config.custom_terms.clone();
        sorted_custom_terms.sort_by_key(|t| std::cmp::Reverse(t.len()));
        Self {
            config,
            hmac_key: Zeroizing::new(hmac_key.into()),
            never_mask_lower,
            sorted_custom_terms,
            max_entries: max_entries.max(1),
            stores: RwLock::new(HashMap::new()),
        }
    }

    pub fn is_enabled(&self) -> bool {
        self.config.enabled
    }

    /// Drop all stored placeholder mappings belonging to a revoked session.
    pub fn revoke_session(&self, session_id: &str) -> bool {
        self.stores
            .write()
            .expect("privacy mapping lock poisoned")
            .remove(session_id)
            .is_some()
    }

    pub fn placeholder_for(&self, kind: &str, value: &str) -> String {
        let mut msg = String::with_capacity(kind.len() + 1 + value.len());
        msg.push_str(kind);
        msg.push(':');
        msg.push_str(value);
        let mac = hmac_sha256(self.hmac_key.as_bytes(), msg.as_bytes());
        let short_hex = hex_encode_lower(&mac[..5]); // 5 bytes = 10 lowercase hex chars
        format!("{{{{{kind}_{short_hex}}}}}")
    }

    #[cfg(test)]
    pub fn snapshot_mappings(&self) -> HashMap<String, String> {
        self.stores
            .read()
            .expect("privacy mapping lock poisoned")
            .get(DEFAULT_SESSION_ID)
            .map(MappingStore::snapshot)
            .unwrap_or_default()
    }

    fn is_never_masked(&self, candidate: &str) -> bool {
        if candidate.is_empty() || is_exact_placeholder(candidate) {
            return true;
        }
        if self.never_mask_lower.is_empty() {
            return false;
        }
        self.never_mask_lower
            .contains(&candidate.to_ascii_lowercase())
    }

    fn register(
        &self,
        session_id: &str,
        kind: &str,
        value: &str,
        request_mappings: &mut HashMap<String, String>,
    ) -> String {
        // Fast path: check existing session mapping under read lock before computing HMAC.
        let hit = {
            let stores = self.stores.read().expect("privacy mapping lock poisoned");
            stores
                .get(session_id)
                .and_then(|store| store.lookup_placeholder(kind, value))
                .map(|(ph, is_fresh)| (ph.to_string(), is_fresh))
        };
        if let Some((placeholder, is_fresh)) = hit {
            if !is_fresh {
                let mut stores = self.stores.write().expect("privacy mapping lock poisoned");
                if let Some(store) = stores.get_mut(session_id) {
                    store.touch(&placeholder);
                }
            }
            request_mappings
                .entry(placeholder.clone())
                .or_insert_with(|| value.to_string());
            return placeholder;
        }

        let placeholder = self.placeholder_for(kind, value);
        {
            let mut stores = self.stores.write().expect("privacy mapping lock poisoned");
            let store = stores
                .entry(session_id.to_string())
                .or_insert_with(|| MappingStore::new(self.max_entries));
            store.insert(placeholder.clone(), value.to_string());
        }
        request_mappings.insert(placeholder.clone(), value.to_string());
        placeholder
    }

    fn collect_existing_placeholders(
        &self,
        session_id: &str,
        text: &str,
        request_mappings: &mut HashMap<String, String>,
    ) {
        if !text.contains("{{") {
            return;
        }
        let stores = self.stores.read().expect("privacy mapping lock poisoned");
        let Some(store) = stores.get(session_id) else {
            return;
        };
        let bytes = text.as_bytes();
        let mut i = 0;
        while i < bytes.len() {
            // Only inspect ASCII `{` bytes; they are always valid UTF-8 char boundaries,
            // so slicing `text[i..]` can never panic on multi-byte characters.
            if bytes[i] == b'{' {
                if let Some(len) = match_placeholder_at(text, i) {
                    let ph = &text[i..i + len];
                    if let Some(orig) = store.get(ph) {
                        request_mappings.insert(ph.to_string(), orig.to_string());
                    }
                    i += len;
                    continue;
                }
            }
            i += 1;
        }
    }

    fn apply_unmasked_segments<'a, F>(&self, text: &'a str, mut transform: F) -> Cow<'a, str>
    where
        F: FnMut(&'a str) -> Cow<'a, str>,
    {
        if !text.contains("{{") {
            return transform(text);
        }
        let mut out: Option<String> = None;
        let bytes = text.as_bytes();
        let mut seg_start = 0;
        let mut i = 0;
        while i < bytes.len() {
            if bytes[i] == b'{' {
                if let Some(len) = match_placeholder_at(text, i) {
                    if seg_start < i {
                        let replaced = transform(&text[seg_start..i]);
                        match replaced {
                            Cow::Borrowed(orig) => {
                                if let Some(buf) = out.as_mut() {
                                    buf.push_str(orig);
                                }
                            }
                            Cow::Owned(rep) => {
                                let buf = out.get_or_insert_with(|| {
                                    let mut s = String::with_capacity(text.len());
                                    s.push_str(&text[..seg_start]);
                                    s
                                });
                                buf.push_str(&rep);
                            }
                        }
                    }
                    if let Some(buf) = out.as_mut() {
                        buf.push_str(&text[i..i + len]);
                    }
                    i += len;
                    seg_start = i;
                    continue;
                }
            }
            i += 1;
        }
        if seg_start < text.len() {
            let replaced = transform(&text[seg_start..]);
            match replaced {
                Cow::Borrowed(orig) => {
                    if let Some(buf) = out.as_mut() {
                        buf.push_str(orig);
                    }
                }
                Cow::Owned(rep) => {
                    let buf = out.get_or_insert_with(|| {
                        let mut s = String::with_capacity(text.len());
                        s.push_str(&text[..seg_start]);
                        s
                    });
                    buf.push_str(&rep);
                }
            }
        }
        match out {
            None => Cow::Borrowed(text),
            Some(s) => Cow::Owned(s),
        }
    }

    fn apply_cow<'a, F>(&self, current: Cow<'a, str>, mut transform: F) -> Cow<'a, str>
    where
        F: for<'b> FnMut(&'b str) -> Cow<'b, str>,
    {
        match current {
            Cow::Borrowed(s) => self.apply_unmasked_segments(s, &mut transform),
            Cow::Owned(s) => match self.apply_unmasked_segments(&s, &mut transform) {
                Cow::Borrowed(_) => Cow::Owned(s),
                Cow::Owned(ns) => Cow::Owned(ns),
            },
        }
    }

    #[allow(dead_code)]
    pub fn mask_text(&self, text: &str) -> MaskResult {
        self.mask_text_for_session(DEFAULT_SESSION_ID, text)
    }

    /// Mask text using a session-scoped mapping store.
    pub fn mask_text_for_session(&self, session_id: &str, text: &str) -> MaskResult {
        let mut request_mappings = HashMap::new();
        let (masked, count) =
            self.mask_text_with_map(session_id, text, &mut request_mappings);
        MaskResult {
            text: masked.into_owned(),
            masked_count: count,
            mappings: request_mappings,
        }
    }

    fn mask_text_with_map<'a>(
        &self,
        session_id: &str,
        text: &'a str,
        request_mappings: &mut HashMap<String, String>,
    ) -> (Cow<'a, str>, usize) {
        if !self.config.enabled || text.is_empty() {
            return (Cow::Borrowed(text), 0);
        }
        self.collect_existing_placeholders(session_id, text, request_mappings);

        let mut current: Cow<'a, str> = Cow::Borrowed(text);
        let mut masked_count = 0usize;

        if self.config.mask_secrets {
            if current.contains("PRIVATE KEY-----") {
                current = self.apply_cow(current, |seg| {
                    self.mask_pem_blocks(session_id, seg, &mut masked_count, request_mappings)
                });
            }
            current = self.apply_cow(current, |seg| {
                self.mask_structured_secrets(session_id, seg, &mut masked_count, request_mappings)
            });
            current = self.apply_cow(current, |seg| {
                self.mask_bearer_tokens(session_id, seg, &mut masked_count, request_mappings)
            });
            current = self.apply_cow(current, |seg| {
                self.mask_kv_secrets(session_id, seg, &mut masked_count, request_mappings)
            });
        }

        if self.config.mask_emails && current.contains('@') {
            current = self.apply_cow(current, |seg| {
                self.mask_emails(session_id, seg, &mut masked_count, request_mappings)
            });
        }

        if self.config.mask_ips {
            current = self.apply_cow(current, |seg| {
                self.mask_ips(session_id, seg, &mut masked_count, request_mappings)
            });
        }

        if !self.sorted_custom_terms.is_empty() {
            current = self.apply_cow(current, |seg| {
                self.mask_custom_terms(session_id, seg, &mut masked_count, request_mappings)
            });
        }

        (current, masked_count)
    }

    fn mask_pem_blocks<'a>(
        &self,
        session_id: &str,
        seg: &'a str,
        count: &mut usize,
        request_mappings: &mut HashMap<String, String>,
    ) -> Cow<'a, str> {
        let mut out: Option<String> = None;
        let mut clean_start = 0usize;
        let mut pos = 0usize;
        while let Some(rel) = seg[pos..].find("-----BEGIN ") {
            let begin_pos = pos + rel;
            let after_begin = &seg[begin_pos..];
            let label_start = "-----BEGIN ".len();
            let header_end = after_begin[label_start..].find("-----");
            let mut matched = false;
            if let Some(rel_end) = header_end {
                let label = &after_begin[label_start..label_start + rel_end];
                if label.ends_with("PRIVATE KEY")
                    && label
                        .bytes()
                        .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b' ')
                {
                    let end_marker = format!("-----END {label}-----");
                    let body_offset = label_start + rel_end + "-----".len();
                    if let Some(end_rel) = after_begin[body_offset..].find(&end_marker) {
                        let block_len = body_offset + end_rel + end_marker.len();
                        let block = &after_begin[..block_len];
                        if !self.is_never_masked(block) {
                            let buf = out.get_or_insert_with(|| String::with_capacity(seg.len()));
                            buf.push_str(&seg[clean_start..begin_pos]);
                            *count += 1;
                            buf.push_str(&self.register(
                                session_id,
                                "SECRET",
                                block,
                                request_mappings,
                            ));
                            clean_start = begin_pos + block_len;
                        }
                        pos = begin_pos + block_len;
                        matched = true;
                    }
                }
            }
            if !matched {
                pos = begin_pos + "-----BEGIN ".len();
            }
        }
        match out {
            None => Cow::Borrowed(seg),
            Some(mut buf) => {
                buf.push_str(&seg[clean_start..]);
                Cow::Owned(buf)
            }
        }
    }

    fn mask_structured_secrets<'a>(
        &self,
        session_id: &str,
        seg: &'a str,
        count: &mut usize,
        request_mappings: &mut HashMap<String, String>,
    ) -> Cow<'a, str> {
        let bytes = seg.as_bytes();
        let mut out: Option<String> = None;
        let mut clean_start = 0usize;
        let mut i = 0;
        while i < bytes.len() {
            if let Some(len) = match_structured_secret_at(bytes, i) {
                let candidate = &seg[i..i + len];
                if !self.is_never_masked(candidate) {
                    let buf = out.get_or_insert_with(|| String::with_capacity(seg.len()));
                    buf.push_str(&seg[clean_start..i]);
                    *count += 1;
                    buf.push_str(&self.register(
                        session_id,
                        "SECRET",
                        candidate,
                        request_mappings,
                    ));
                    clean_start = i + len;
                }
                i += len;
                continue;
            }
            i += if bytes[i].is_ascii() {
                1
            } else {
                seg[i..].chars().next().unwrap().len_utf8()
            };
        }
        match out {
            None => Cow::Borrowed(seg),
            Some(mut buf) => {
                buf.push_str(&seg[clean_start..]);
                Cow::Owned(buf)
            }
        }
    }

    fn mask_bearer_tokens<'a>(
        &self,
        session_id: &str,
        seg: &'a str,
        count: &mut usize,
        request_mappings: &mut HashMap<String, String>,
    ) -> Cow<'a, str> {
        let bytes = seg.as_bytes();
        let mut out: Option<String> = None;
        let mut clean_start = 0usize;
        let mut i = 0;
        while i < bytes.len() {
            if i + 6 <= bytes.len()
                && bytes[i..i + 6].eq_ignore_ascii_case(b"bearer")
                && (i == 0 || !is_word_byte(bytes[i - 1]))
            {
                let mut ws = i + 6;
                while ws < bytes.len() && (bytes[ws] == b' ' || bytes[ws] == b'\t') {
                    ws += 1;
                }
                if ws > i + 6 {
                    let mut tok_end = ws;
                    while tok_end < bytes.len() && is_bearer_token_byte(bytes[tok_end]) {
                        tok_end += 1;
                    }
                    if tok_end - ws >= 8 {
                        let token = &seg[ws..tok_end];
                        if !self.is_never_masked(token) {
                            let buf = out.get_or_insert_with(|| String::with_capacity(seg.len()));
                            buf.push_str(&seg[clean_start..ws]);
                            *count += 1;
                            buf.push_str(&self.register(
                                session_id,
                                "SECRET",
                                token,
                                request_mappings,
                            ));
                            clean_start = tok_end;
                        }
                        i = tok_end;
                        continue;
                    }
                }
            }
            i += if bytes[i].is_ascii() {
                1
            } else {
                seg[i..].chars().next().unwrap().len_utf8()
            };
        }
        match out {
            None => Cow::Borrowed(seg),
            Some(mut buf) => {
                buf.push_str(&seg[clean_start..]);
                Cow::Owned(buf)
            }
        }
    }

    fn mask_kv_secrets<'a>(
        &self,
        session_id: &str,
        seg: &'a str,
        count: &mut usize,
        request_mappings: &mut HashMap<String, String>,
    ) -> Cow<'a, str> {
        let bytes = seg.as_bytes();
        let mut out: Option<String> = None;
        let mut clean_start = 0usize;
        let mut i = 0;
        while i < bytes.len() {
            if let Some(m) = match_kv_secret_at(bytes, i) {
                let val = &seg[m.val_start..m.val_end];
                let skip = val.starts_with('$')
                    || val.starts_with("{{")
                    || self.is_never_masked(val)
                    || (!m.quoted && is_safe_unquoted_kv_value(val));
                if !skip {
                    let buf = out.get_or_insert_with(|| String::with_capacity(seg.len()));
                    buf.push_str(&seg[clean_start..m.val_start]);
                    *count += 1;
                    buf.push_str(&self.register(session_id, "SECRET", val, request_mappings));
                    clean_start = m.val_end;
                }
                i = m.full_end;
                continue;
            }
            i += if bytes[i].is_ascii() {
                1
            } else {
                seg[i..].chars().next().unwrap().len_utf8()
            };
        }
        match out {
            None => Cow::Borrowed(seg),
            Some(mut buf) => {
                buf.push_str(&seg[clean_start..]);
                Cow::Owned(buf)
            }
        }
    }

    fn mask_emails<'a>(
        &self,
        session_id: &str,
        seg: &'a str,
        count: &mut usize,
        request_mappings: &mut HashMap<String, String>,
    ) -> Cow<'a, str> {
        let bytes = seg.as_bytes();
        let mut out: Option<String> = None;
        let mut clean_start = 0usize;
        let mut i = 0;
        while i < bytes.len() {
            if let Some(len) = match_email_at(bytes, i) {
                let candidate = &seg[i..i + len];
                if !self.is_never_masked(candidate) {
                    let buf = out.get_or_insert_with(|| String::with_capacity(seg.len()));
                    buf.push_str(&seg[clean_start..i]);
                    *count += 1;
                    buf.push_str(&self.register(
                        session_id,
                        "EMAIL",
                        candidate,
                        request_mappings,
                    ));
                    clean_start = i + len;
                }
                i += len;
                continue;
            }
            i += if bytes[i].is_ascii() {
                1
            } else {
                seg[i..].chars().next().unwrap().len_utf8()
            };
        }
        match out {
            None => Cow::Borrowed(seg),
            Some(mut buf) => {
                buf.push_str(&seg[clean_start..]);
                Cow::Owned(buf)
            }
        }
    }

    fn mask_ips<'a>(
        &self,
        session_id: &str,
        seg: &'a str,
        count: &mut usize,
        request_mappings: &mut HashMap<String, String>,
    ) -> Cow<'a, str> {
        let bytes = seg.as_bytes();
        let mut out: Option<String> = None;
        let mut clean_start = 0usize;
        let mut i = 0;
        while i < bytes.len() {
            if let Some(len) = match_ipv4_at(bytes, i) {
                let candidate = &seg[i..i + len];
                if candidate != "127.0.0.1"
                    && candidate != "0.0.0.0"
                    && !self.is_never_masked(candidate)
                {
                    let buf = out.get_or_insert_with(|| String::with_capacity(seg.len()));
                    buf.push_str(&seg[clean_start..i]);
                    *count += 1;
                    buf.push_str(&self.register(session_id, "IP", candidate, request_mappings));
                    clean_start = i + len;
                }
                i += len;
                continue;
            }
            i += if bytes[i].is_ascii() {
                1
            } else {
                seg[i..].chars().next().unwrap().len_utf8()
            };
        }
        match out {
            None => Cow::Borrowed(seg),
            Some(mut buf) => {
                buf.push_str(&seg[clean_start..]);
                Cow::Owned(buf)
            }
        }
    }

    fn mask_custom_terms<'a>(
        &self,
        session_id: &str,
        seg: &'a str,
        count: &mut usize,
        request_mappings: &mut HashMap<String, String>,
    ) -> Cow<'a, str> {
        let bytes = seg.as_bytes();
        let mut out: Option<String> = None;
        let mut clean_start = 0usize;
        let mut i = 0;
        while i < seg.len() {
            let mut matched_term: Option<&str> = None;
            for term in &self.sorted_custom_terms {
                if seg[i..].starts_with(term.as_str()) {
                    matched_term = Some(term.as_str());
                    break;
                }
            }
            if let Some(term) = matched_term {
                if !self.is_never_masked(term) {
                    let buf = out.get_or_insert_with(|| String::with_capacity(seg.len()));
                    buf.push_str(&seg[clean_start..i]);
                    *count += 1;
                    buf.push_str(&self.register(
                        session_id,
                        "TERM",
                        term,
                        request_mappings,
                    ));
                    clean_start = i + term.len();
                }
                i += term.len();
                continue;
            }
            i += if bytes[i].is_ascii() {
                1
            } else {
                seg[i..].chars().next().unwrap().len_utf8()
            };
        }
        match out {
            None => Cow::Borrowed(seg),
            Some(mut buf) => {
                buf.push_str(&seg[clean_start..]);
                Cow::Owned(buf)
            }
        }
    }

    #[allow(dead_code)]
    pub fn mask_json_bytes(&self, raw: &[u8]) -> MaskedJsonPayload {
        self.mask_json_bytes_for_session(DEFAULT_SESSION_ID, raw)
    }

    pub fn mask_json_bytes_for_session(
        &self,
        session_id: &str,
        raw: &[u8],
    ) -> MaskedJsonPayload {
        let (body, masked_count, mappings) =
            self.mask_json_bytes_for_session_opt(session_id, raw);
        MaskedJsonPayload {
            body: body.unwrap_or_else(|| raw.to_vec()),
            masked_count,
            mappings,
        }
    }

    /// Masks a JSON payload and returns `None` for the body bytes when unchanged,
    /// avoiding a redundant full-buffer copy on clean payloads.
    pub fn mask_json_bytes_for_session_opt(
        &self,
        session_id: &str,
        raw: &[u8],
    ) -> (Option<Vec<u8>>, usize, HashMap<String, String>) {
        if !self.config.enabled || raw.is_empty() {
            return (None, 0, HashMap::new());
        }
        let mut parsed: Value = match serde_json::from_slice(raw) {
            Ok(v) => v,
            Err(_) => {
                return (None, 0, HashMap::new());
            }
        };

        let mut request_mappings = HashMap::new();
        let mut total_masked = 0usize;
        self.walk_mask_json(
            session_id,
            &mut parsed,
            true,
            &mut total_masked,
            &mut request_mappings,
        );

        if total_masked == 0 {
            return (None, 0, request_mappings);
        }

        let body = serde_json::to_vec(&parsed).ok();
        (body, total_masked, request_mappings)
    }

    fn walk_mask_json(
        &self,
        session_id: &str,
        node: &mut Value,
        is_root: bool,
        total_masked: &mut usize,
        request_mappings: &mut HashMap<String, String>,
    ) {
        match node {
            Value::String(s) => {
                let (masked, count) =
                    self.mask_text_with_map(session_id, s, request_mappings);
                if count > 0 {
                    if let Cow::Owned(owned) = masked {
                        *s = owned;
                    }
                    *total_masked += count;
                }
            }
            Value::Array(items) => {
                for item in items {
                    self.walk_mask_json(
                        session_id,
                        item,
                        false,
                        total_masked,
                        request_mappings,
                    );
                }
            }
            Value::Object(map) => {
                let is_binary_media = map.contains_key("media_type")
                    || map.contains_key("mime_type")
                    || map.contains_key("mimeType")
                    || matches!(
                        map.get("type").and_then(Value::as_str),
                        Some("base64" | "image" | "audio" | "document")
                    );
                for (key, value) in map.iter_mut() {
                    if PROTECTED_JSON_KEYS.contains(&key.as_str())
                        || (is_root && PROTECTED_ROOT_KEYS.contains(&key.as_str()))
                        || (key == "data" && is_binary_media)
                    {
                        continue;
                    }
                    self.walk_mask_json(
                        session_id,
                        value,
                        false,
                        total_masked,
                        request_mappings,
                    );
                }
            }
            _ => {}
        }
    }

    #[cfg(test)]
    pub fn restore_text(
        &self,
        text: &str,
        extra_mappings: Option<&HashMap<String, String>>,
    ) -> String {
        if text.is_empty() || !text.contains("{{") {
            return text.to_string();
        }
        let stores = self.stores.read().expect("privacy mapping lock poisoned");
        let store = stores.get(DEFAULT_SESSION_ID);
        restore_placeholders_in_str(text, false, |ph| {
            extra_mappings
                .and_then(|m| m.get(ph))
                .map(String::as_str)
                .or_else(|| store.and_then(|s| s.get(ph)))
        })
    }

    /// Strictly restore placeholders using only the provided per-request mappings.
    /// Never falls back to any global/per-session mapping store.
    pub fn restore_text_only(
        &self,
        text: &str,
        mappings: &HashMap<String, String>,
    ) -> String {
        if text.is_empty() || !text.contains("{{") || mappings.is_empty() {
            return text.to_string();
        }
        restore_placeholders_in_str(text, false, |ph| mappings.get(ph).map(String::as_str))
    }

    #[cfg(test)]
    pub fn restore_json_bytes(
        &self,
        raw: &[u8],
        extra_mappings: Option<&HashMap<String, String>>,
    ) -> Vec<u8> {
        if raw.is_empty() || !raw.windows(2).any(|w| w == b"{{") {
            return raw.to_vec();
        }
        let mut parsed: Value = match serde_json::from_slice(raw) {
            Ok(v) => v,
            Err(_) => return raw.to_vec(),
        };
        let mut changed = false;
        self.walk_restore_json(&mut parsed, extra_mappings, &mut changed);
        if !changed {
            return raw.to_vec();
        }
        serde_json::to_vec(&parsed).unwrap_or_else(|_| raw.to_vec())
    }

    /// Strictly restore JSON placeholders using only the provided per-request mappings.
    /// Never falls back to any global/per-session mapping store.
    pub fn restore_json_bytes_only(
        &self,
        raw: &[u8],
        mappings: &HashMap<String, String>,
    ) -> Vec<u8> {
        if raw.is_empty()
            || mappings.is_empty()
            || !raw.windows(2).any(|w| w == b"{{")
        {
            return raw.to_vec();
        }
        let mut parsed: Value = match serde_json::from_slice(raw) {
            Ok(v) => v,
            Err(_) => return raw.to_vec(),
        };
        let mut changed = false;
        walk_restore_json_only(&mut parsed, mappings, &mut changed);
        if !changed {
            return raw.to_vec();
        }
        serde_json::to_vec(&parsed).unwrap_or_else(|_| raw.to_vec())
    }

    #[cfg(test)]
    fn walk_restore_json(
        &self,
        node: &mut Value,
        extra_mappings: Option<&HashMap<String, String>>,
        changed: &mut bool,
    ) {
        match node {
            Value::String(s) => {
                if s.contains("{{") {
                    let restored = self.restore_text(s, extra_mappings);
                    if restored != *s {
                        *s = restored;
                        *changed = true;
                    }
                }
            }
            Value::Array(items) => {
                for item in items {
                    self.walk_restore_json(item, extra_mappings, changed);
                }
            }
            Value::Object(map) => {
                for value in map.values_mut() {
                    self.walk_restore_json(value, extra_mappings, changed);
                }
            }
            _ => {}
        }
    }
}

fn walk_restore_json_only(
    node: &mut Value,
    mappings: &HashMap<String, String>,
    changed: &mut bool,
) {
    match node {
        Value::String(s) => {
            if s.contains("{{") {
                let restored = restore_placeholders_in_str(s, false, |ph| {
                    mappings.get(ph).map(String::as_str)
                });
                if restored != *s {
                    *s = restored;
                    *changed = true;
                }
            }
        }
        Value::Array(items) => {
            for item in items {
                walk_restore_json_only(item, mappings, changed);
            }
        }
        Value::Object(map) => {
            for value in map.values_mut() {
                walk_restore_json_only(value, mappings, changed);
            }
        }
        _ => {}
    }
}

// ────────────────────────────────────────────────────────────
// StreamingRestorer (chunk-boundary + UTF-8 + JSON-string safe)
// ────────────────────────────────────────────────────────────

pub struct StreamingRestorer {
    mappings: HashMap<String, String>,
    json_string_safe: bool,
    pending: String,
    utf8_pending: Vec<u8>,
}

impl StreamingRestorer {
    pub fn new(mappings: HashMap<String, String>, json_string_safe: bool) -> Self {
        Self {
            mappings,
            json_string_safe,
            pending: String::new(),
            utf8_pending: Vec::new(),
        }
    }

    pub fn push(&mut self, chunk: &str) -> String {
        if chunk.is_empty() {
            return String::new();
        }
        if self.mappings.is_empty()
            || (self.pending.is_empty() && !chunk.as_bytes().contains(&b'{'))
        {
            return chunk.to_string();
        }
        let mut combined = String::with_capacity(self.pending.len() + chunk.len());
        combined.push_str(&self.pending);
        combined.push_str(chunk);
        self.pending.clear();

        let split_at = find_trailing_prefix_start(&combined);
        let safe_part = &combined[..split_at];
        self.pending.push_str(&combined[split_at..]);

        if safe_part.is_empty() {
            String::new()
        } else {
            restore_placeholders_in_str(safe_part, self.json_string_safe, |ph| {
                self.mappings.get(ph).map(String::as_str)
            })
        }
    }

    pub fn flush(&mut self) -> String {
        if self.pending.is_empty() {
            return String::new();
        }
        let tail = std::mem::take(&mut self.pending);
        if self.mappings.is_empty() {
            return tail;
        }
        restore_placeholders_in_str(&tail, self.json_string_safe, |ph| {
            self.mappings.get(ph).map(String::as_str)
        })
    }

    /// Byte-oriented streaming helper preserving incomplete UTF-8 sequences across chunk boundaries.
    #[allow(dead_code)]
    pub fn push_bytes(&mut self, chunk: &[u8]) -> Vec<u8> {
        self.push_bytes_opt(chunk).unwrap_or_else(|| chunk.to_vec())
    }

    /// Zero-copy variant of `push_bytes`: returns `None` when the incoming chunk can be
    /// forwarded verbatim (no pending state and no `{` byte present).
    pub fn push_bytes_opt(&mut self, chunk: &[u8]) -> Option<Vec<u8>> {
        if chunk.is_empty() {
            return Some(Vec::new());
        }
        if self.mappings.is_empty()
            || (self.pending.is_empty()
                && self.utf8_pending.is_empty()
                && !chunk.contains(&b'{'))
        {
            return None;
        }

        let mut combined = Vec::with_capacity(self.utf8_pending.len() + chunk.len());
        combined.extend_from_slice(&self.utf8_pending);
        combined.extend_from_slice(chunk);
        self.utf8_pending.clear();

        let mut out = Vec::new();
        let mut offset = 0;
        while offset < combined.len() {
            match std::str::from_utf8(&combined[offset..]) {
                Ok(valid) => {
                    out.extend_from_slice(self.push(valid).as_bytes());
                    offset = combined.len();
                }
                Err(err) => {
                    let valid_len = err.valid_up_to();
                    if valid_len > 0 {
                        let valid = std::str::from_utf8(&combined[offset..offset + valid_len])
                            .expect("valid_up_to guarantees valid UTF-8");
                        out.extend_from_slice(self.push(valid).as_bytes());
                        offset += valid_len;
                    }
                    match err.error_len() {
                        Some(invalid_len) => {
                            // Flush pending placeholder prefix before emitting raw non-UTF-8 bytes.
                            out.extend_from_slice(self.flush().as_bytes());
                            out.extend_from_slice(&combined[offset..offset + invalid_len]);
                            offset += invalid_len;
                        }
                        None => {
                            // Incomplete UTF-8 character at tail: buffer until next chunk.
                            self.utf8_pending.extend_from_slice(&combined[offset..]);
                            break;
                        }
                    }
                }
            }
        }
        Some(out)
    }

    pub fn flush_bytes(&mut self) -> Vec<u8> {
        let mut out = self.flush().into_bytes();
        if !self.utf8_pending.is_empty() {
            out.extend_from_slice(&self.utf8_pending);
            self.utf8_pending.clear();
        }
        out
    }
}

// ────────────────────────────────────────────────────────────
// Low-level Scanners & Helpers
// ────────────────────────────────────────────────────────────

fn is_lower_hex_byte(b: u8) -> bool {
    b.is_ascii_digit() || (b'a'..=b'f').contains(&b)
}

fn is_word_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn is_token_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'-'
}

fn is_bearer_token_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'~' | b'+' | b'/' | b'=' | b'-')
}

fn is_email_local_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'%' | b'+' | b'-')
}

fn match_placeholder_at(text: &str, start: usize) -> Option<usize> {
    let slice = &text[start..];
    if !slice.starts_with("{{") {
        return None;
    }
    let rest = &slice[2..];
    for prefix in PLACEHOLDER_PREFIXES {
        if let Some(after_prefix) = rest.strip_prefix(prefix) {
            if after_prefix.len() >= 12
                && after_prefix.as_bytes()[..10]
                    .iter()
                    .all(|&b| is_lower_hex_byte(b))
                && &after_prefix.as_bytes()[10..12] == b"}}"
            {
                return Some(2 + prefix.len() + 12);
            }
        }
    }
    None
}

fn is_exact_placeholder(s: &str) -> bool {
    match_placeholder_at(s, 0) == Some(s.len())
}

fn is_placeholder_strict_prefix(s: &str) -> bool {
    if s.is_empty() || s.len() >= MAX_PLACEHOLDER_BUFFER_LEN {
        return false;
    }
    if s == "{" || s == "{{" {
        return true;
    }
    let Some(rest) = s.strip_prefix("{{") else {
        return false;
    };
    for prefix in PLACEHOLDER_PREFIXES {
        if prefix.starts_with(rest) {
            return true;
        }
        if let Some(tail) = rest.strip_prefix(prefix) {
            let bytes = tail.as_bytes();
            if bytes.len() <= 10 {
                return bytes.iter().all(|&b| is_lower_hex_byte(b));
            }
            if bytes.len() == 11 {
                return bytes[..10].iter().all(|&b| is_lower_hex_byte(b)) && bytes[10] == b'}';
            }
            return false;
        }
    }
    false
}

fn find_trailing_prefix_start(combined: &str) -> usize {
    let bytes = combined.as_bytes();
    let start_floor = bytes.len().saturating_sub(MAX_PLACEHOLDER_BUFFER_LEN - 1);
    for i in start_floor..bytes.len() {
        if bytes[i] == b'{' && is_placeholder_strict_prefix(&combined[i..]) {
            return i;
        }
    }
    bytes.len()
}

fn escape_json_string_content(value: &str) -> String {
    let serialized = serde_json::to_string(value).unwrap_or_else(|_| format!("\"{value}\""));
    serialized[1..serialized.len() - 1].to_string()
}

fn restore_placeholders_in_str<'a, F>(text: &str, json_string_safe: bool, lookup: F) -> String
where
    F: Fn(&str) -> Option<&'a str>,
{
    if !text.contains("{{") {
        return text.to_string();
    }
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'{' {
            if let Some(len) = match_placeholder_at(text, i) {
                let ph = &text[i..i + len];
                if let Some(orig) = lookup(ph) {
                    if json_string_safe {
                        out.push_str(&escape_json_string_content(orig));
                    } else {
                        out.push_str(orig);
                    }
                } else {
                    out.push_str(ph);
                }
                i += len;
                continue;
            }
        }
        let ch = text[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn match_structured_secret_at(bytes: &[u8], i: usize) -> Option<usize> {
    let prev = if i > 0 { Some(bytes[i - 1]) } else { None };
    let rem = &bytes[i..];

    // 1. JWT: eyJ[A-Za-z0-9_-]{10,}.eyJ[A-Za-z0-9_-]{10,}.[A-Za-z0-9_-]{10,}
    if rem.starts_with(b"eyJ") && !prev.is_some_and(is_token_char) {
        let mut p = 3;
        while p < rem.len() && is_token_char(rem[p]) {
            p += 1;
        }
        if p >= 13 && p + 4 < rem.len() && rem[p] == b'.' && rem[p + 1..].starts_with(b"eyJ") {
            let p2_start = p + 1;
            let mut p2 = p2_start + 3;
            while p2 < rem.len() && is_token_char(rem[p2]) {
                p2 += 1;
            }
            if p2 - p2_start >= 13 && p2 < rem.len() && rem[p2] == b'.' {
                let p3_start = p2 + 1;
                let mut p3 = p3_start;
                while p3 < rem.len() && is_token_char(rem[p3]) {
                    p3 += 1;
                }
                if p3 - p3_start >= 10 {
                    return Some(p3);
                }
            }
        }
    }

    // 2. OpenAI / Anthropic / DeepSeek `sk-...`
    if rem.starts_with(b"sk-") && !prev.is_some_and(is_token_char) {
        let mut p = 3;
        while p < rem.len() && is_token_char(rem[p]) {
            p += 1;
        }
        if p - 3 >= 16 {
            return Some(p);
        }
    }

    // 3. GitHub `gh[pousr]_...` or `github_pat_...`
    if !prev.is_some_and(is_word_byte) {
        if rem.len() >= 24
            && rem[0] == b'g'
            && rem[1] == b'h'
            && matches!(rem[2], b'p' | b'o' | b'u' | b's' | b'r')
            && rem[3] == b'_'
        {
            let mut p = 4;
            while p < rem.len() && is_word_byte(rem[p]) {
                p += 1;
            }
            if p - 4 >= 20 {
                return Some(p);
            }
        }
        if rem.starts_with(b"github_pat_") {
            let mut p = 11;
            while p < rem.len() && is_word_byte(rem[p]) {
                p += 1;
            }
            if p - 11 >= 20 {
                return Some(p);
            }
        }
    }

    // 4. AWS `AKIA[0-9A-Z]{16}`
    if rem.len() >= 20
        && rem.starts_with(b"AKIA")
        && !prev.is_some_and(|b| b.is_ascii_alphanumeric())
        && rem[4..20]
            .iter()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
        && !rem
            .get(20)
            .copied()
            .is_some_and(|b| b.is_ascii_alphanumeric())
    {
        return Some(20);
    }

    // 5. Google `AIza[0-9A-Za-z_-]{20,}`
    if rem.starts_with(b"AIza") && !prev.is_some_and(is_token_char) {
        let mut p = 4;
        while p < rem.len() && is_token_char(rem[p]) {
            p += 1;
        }
        if p - 4 >= 20 {
            return Some(p);
        }
    }

    // 6. Slack `xox[baprs]-[0-9A-Za-z-]{10,}`
    if rem.len() >= 15
        && rem[0] == b'x'
        && rem[1] == b'o'
        && rem[2] == b'x'
        && matches!(rem[3], b'b' | b'a' | b'p' | b'r' | b's')
        && rem[4] == b'-'
        && !prev.is_some_and(is_token_char)
    {
        let mut p = 5;
        while p < rem.len() && (rem[p].is_ascii_alphanumeric() || rem[p] == b'-') {
            p += 1;
        }
        if p - 5 >= 10 {
            return Some(p);
        }
    }

    None
}

struct KvMatch {
    val_start: usize,
    val_end: usize,
    full_end: usize,
    quoted: bool,
}

#[inline]
fn is_kv_key_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-')
}

#[inline]
fn ends_with_ignore_ascii_case(bytes: &[u8], suffix: &[u8]) -> bool {
    bytes.len() >= suffix.len()
        && bytes[bytes.len() - suffix.len()..].eq_ignore_ascii_case(suffix)
}

#[inline]
fn starts_with_ignore_ascii_case(bytes: &[u8], prefix: &[u8]) -> bool {
    bytes.len() >= prefix.len() && bytes[..prefix.len()].eq_ignore_ascii_case(prefix)
}

fn match_kv_secret_at(bytes: &[u8], i: usize) -> Option<KvMatch> {
    let mut p = i;
    let key_quote = if bytes[p] == b'"' || bytes[p] == b'\'' {
        let q = bytes[p];
        p += 1;
        Some(q)
    } else {
        if i > 0 && is_kv_key_byte(bytes[i - 1]) {
            return None;
        }
        None
    };

    let key_start = p;
    while p < bytes.len() && is_kv_key_byte(bytes[p]) {
        p += 1;
    }
    if p == key_start {
        return None;
    }
    let key_bytes = &bytes[key_start..p];
    if !KV_SECRET_SUFFIXES
        .iter()
        .any(|suffix| ends_with_ignore_ascii_case(key_bytes, suffix.as_bytes()))
    {
        return None;
    }

    if let Some(q) = key_quote {
        if p >= bytes.len() || bytes[p] != q {
            return None;
        }
        p += 1;
    }

    while p < bytes.len() && (bytes[p] == b' ' || bytes[p] == b'\t') {
        p += 1;
    }
    if p >= bytes.len() || (bytes[p] != b'=' && bytes[p] != b':') {
        return None;
    }
    p += 1;
    while p < bytes.len() && (bytes[p] == b' ' || bytes[p] == b'\t') {
        p += 1;
    }
    if p >= bytes.len() {
        return None;
    }

    if bytes[p] == b'"' || bytes[p] == b'\'' {
        let q = bytes[p];
        let val_start = p + 1;
        let mut q_end = val_start;
        while q_end < bytes.len()
            && bytes[q_end] != q
            && bytes[q_end] != b'\n'
            && bytes[q_end] != b'\r'
        {
            q_end += 1;
        }
        if q_end < bytes.len() && bytes[q_end] == q && q_end - val_start >= 4 {
            return Some(KvMatch {
                val_start,
                val_end: q_end,
                full_end: q_end + 1,
                quoted: true,
            });
        }
        return None;
    }

    let val_start = p;
    let mut v_end = val_start;
    while v_end < bytes.len() && is_unquoted_kv_value_byte(bytes[v_end]) {
        v_end += 1;
    }
    if v_end - val_start >= 4 {
        return Some(KvMatch {
            val_start,
            val_end: v_end,
            full_end: v_end,
            quoted: false,
        });
    }
    None
}

fn is_unquoted_kv_value_byte(b: u8) -> bool {
    !b.is_ascii_whitespace()
        && !matches!(
            b,
            b'\'' | b'"' | b',' | b';' | b'(' | b')' | b'{' | b'}' | b'[' | b']' | b'<' | b'>' | b'`' | b'&'
        )
}

fn is_safe_unquoted_kv_value(val: &str) -> bool {
    let vb = val.as_bytes();
    SAFE_UNQUOTED_KV_VALUES
        .iter()
        .any(|s| vb.eq_ignore_ascii_case(s.as_bytes()))
        || starts_with_ignore_ascii_case(vb, b"process.env.")
        || starts_with_ignore_ascii_case(vb, b"import.meta.env.")
        || starts_with_ignore_ascii_case(vb, b"os.environ")
        || starts_with_ignore_ascii_case(vb, b"env.")
}

fn match_email_at(bytes: &[u8], i: usize) -> Option<usize> {
    if i > 0 && is_email_local_byte(bytes[i - 1]) {
        return None;
    }
    if !is_email_local_byte(bytes[i]) || bytes[i] == b'.' {
        return None;
    }
    let mut p = i;
    while p < bytes.len() && is_email_local_byte(bytes[p]) {
        p += 1;
    }
    if p == i || bytes[p - 1] == b'.' || p >= bytes.len() || bytes[p] != b'@' {
        return None;
    }
    p += 1; // skip '@'

    let mut label_count = 0usize;
    let mut last_label_start;
    loop {
        let label_start = p;
        while p < bytes.len() && (bytes[p].is_ascii_alphanumeric() || bytes[p] == b'-') {
            p += 1;
        }
        if p == label_start {
            return None;
        }
        label_count += 1;
        last_label_start = label_start;
        if p < bytes.len() && bytes[p] == b'.' {
            // Only consume '.' if another valid label follows (preserve trailing sentence period).
            if p + 1 < bytes.len() && (bytes[p + 1].is_ascii_alphanumeric() || bytes[p + 1] == b'-')
            {
                p += 1;
                continue;
            }
        }
        break;
    }

    if label_count < 2 {
        return None;
    }
    let tld = &bytes[last_label_start..p];
    if tld.len() < 2 || !tld.iter().all(|b| b.is_ascii_alphabetic()) {
        return None;
    }
    if p < bytes.len() && is_token_char(bytes[p]) {
        return None;
    }
    Some(p - i)
}

fn parse_ipv4_octet(bytes: &[u8], start: usize) -> Option<usize> {
    if start >= bytes.len() || !bytes[start].is_ascii_digit() {
        return None;
    }
    let mut end = start;
    while end < bytes.len() && bytes[end].is_ascii_digit() && end - start < 3 {
        end += 1;
    }
    let slice = &bytes[start..end];
    if slice.len() > 1 && slice[0] == b'0' {
        return None;
    }
    let mut val: u16 = 0;
    for &b in slice {
        val = val * 10 + (b - b'0') as u16;
    }
    if val <= 255 {
        Some(end)
    } else {
        None
    }
}

fn is_ip_boundary_blocker(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-')
}

fn match_ipv4_at(bytes: &[u8], i: usize) -> Option<usize> {
    if !bytes[i].is_ascii_digit() {
        return None;
    }
    if i > 0 && is_ip_boundary_blocker(bytes[i - 1]) {
        return None;
    }
    let mut p = i;
    for idx in 0..4 {
        p = parse_ipv4_octet(bytes, p)?;
        if idx < 3 {
            if p >= bytes.len() || bytes[p] != b'.' {
                return None;
            }
            p += 1;
        }
    }
    if p < bytes.len() && is_ip_boundary_blocker(bytes[p]) {
        return None;
    }
    Some(p - i)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn enabled_config() -> PrivacyMaskingConfig {
        PrivacyMaskingConfig {
            enabled: true,
            mask_secrets: true,
            mask_emails: false,
            mask_ips: false,
            custom_terms: Vec::new(),
            never_mask: Vec::new(),
        }
    }

    #[test]
    fn rfc_sha256_and_hmac_vectors() {
        assert_eq!(
            hex_encode_lower(&sha256(b"")),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            hex_encode_lower(&sha256(b"abc")),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        // RFC 4231 Test Case 2
        assert_eq!(
            hex_encode_lower(&hmac_sha256(b"Jefe", b"what do ya want for nothing?")),
            "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
        );
    }

    #[test]
    fn deterministic_placeholder_matches_typescript_and_survives_restart() {
        let masker1 = PrivacyMasker::new(enabled_config(), "test-key-01");
        let masker2 = PrivacyMasker::new(enabled_config(), "test-key-01");

        let r1 = masker1.mask_text("Key sk-proj-1234567890abcdef!");
        let r2 = masker2.mask_text("Again sk-proj-1234567890abcdef!");

        // Bit-for-bit parity with TypeScript PrivacyMaskingEngine
        assert_eq!(r1.text, "Key {{SECRET_9a09dc4228}}!");
        assert_eq!(r2.text, "Again {{SECRET_9a09dc4228}}!");
        assert_eq!(r1.masked_count, 1);
        assert_eq!(
            masker1.restore_text(&r1.text, None),
            "Key sk-proj-1234567890abcdef!"
        );

        // Idempotent second pass
        let second = masker1.mask_text(&r1.text);
        assert_eq!(second.text, r1.text);
        assert_eq!(second.masked_count, 0);
    }

    #[test]
    fn masks_secrets_emails_ips_custom_terms_and_respects_never_mask() {
        let cfg = PrivacyMaskingConfig {
            enabled: true,
            mask_secrets: true,
            mask_emails: true,
            mask_ips: true,
            custom_terms: vec!["Acme".into(), "Acme Corp".into(), "SECRET".into()],
            never_mask: vec![
                "ALICE@example.com".into(),
                "10.0.0.1".into(),
                "sk-allow-1234567890abcdef".into(),
            ],
        };
        let masker = PrivacyMasker::new(cfg, "full-test-key");

        let pem = "-----BEGIN EC PRIVATE KEY-----\nMHcCAQEEI1234567890\n-----END EC PRIVATE KEY-----";
        let jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
        let input = format!(
            "pem={pem}\njwt={jwt}\ngh=ghp_1234567890abcdefghij1234567890abcd\naws=AKIAIOSFODNN7EXAMPLE\ngoog=AIzaSyD-1234567890abcdefGHIJKLMN\nslack=xoxb-1234567890-abcdef123456\nBearer opaque_tok_987654\npassword=mySecret99\napi_key=\"quoted_val_99\"\nmail=bob@corp.io allow=alice@example.com\nip=192.168.1.50 local=127.0.0.1 zero=0.0.0.0 allow_ip=10.0.0.1\nallow_sk=sk-allow-1234567890abcdef\ncompany=Acme Corp and Acme"
        );

        let res = masker.mask_text(&input);
        assert_eq!(res.masked_count, 13);
        assert!(!res.text.contains("MHcCAQEEI1234567890"));
        assert!(!res.text.contains("AKIAIOSFODNN7EXAMPLE"));
        assert!(!res.text.contains("opaque_tok_987654"));
        assert!(res.text.contains("Bearer {{SECRET_"));
        assert!(res.text.contains("password={{SECRET_"));
        assert!(res.text.contains("api_key=\"{{SECRET_"));
        assert!(!res.text.contains("bob@corp.io"));
        assert!(res.text.contains("alice@example.com"));
        assert!(!res.text.contains("192.168.1.50"));
        assert!(res.text.contains("127.0.0.1"));
        assert!(res.text.contains("0.0.0.0"));
        assert!(res.text.contains("10.0.0.1"));
        assert!(res.text.contains("sk-allow-1234567890abcdef"));
        assert!(!res.text.contains("Corp"));
        assert_eq!(masker.restore_text(&res.text, None), input);
    }

    #[test]
    fn masks_json_payload_without_mutating_structural_keys() {
        let masker = PrivacyMasker::new(enabled_config(), "json-key");
        let payload = serde_json::json!({
            "model": "sk-model-1234567890abcdef",
            "id": "sk-id-1234567890abcdef",
            "messages": [
                {
                    "role": "user",
                    "content": "My key is sk-proj-1234567890abcdef"
                },
                {
                    "role": "assistant",
                    "content": [
                        {
                            "type": "tool_use",
                            "id": "toolu_sk-1234567890abcdef",
                            "name": "sk-tool-1234567890abcdef",
                            "input": { "token": "AKIAIOSFODNN7EXAMPLE" }
                        }
                    ]
                }
            ]
        });
        let raw = serde_json::to_vec(&payload).unwrap();
        let masked = masker.mask_json_bytes(&raw);
        assert_eq!(masked.masked_count, 2);

        let parsed: Value = serde_json::from_slice(&masked.body).unwrap();
        assert_eq!(parsed["model"], "sk-model-1234567890abcdef");
        assert_eq!(parsed["id"], "sk-id-1234567890abcdef");
        assert_eq!(
            parsed["messages"][1]["content"][0]["name"],
            "sk-tool-1234567890abcdef"
        );
        let body_str = String::from_utf8(masked.body.clone()).unwrap();
        assert!(!body_str.contains("sk-proj-1234567890abcdef"));
        assert!(!body_str.contains("AKIAIOSFODNN7EXAMPLE"));

        let restored = masker.restore_json_bytes(&masked.body, Some(&masked.mappings));
        let restored_val: Value = serde_json::from_slice(&restored).unwrap();
        assert_eq!(restored_val, payload);
    }

    #[test]
    fn streaming_restorer_handles_split_chunks_utf8_and_json_escaped_pem() {
        let masker = PrivacyMasker::new(enabled_config(), "sse-key");
        let pem = "-----BEGIN RSA PRIVATE KEY-----\nLine1 \"quoted\" \\slash\\\n-----END RSA PRIVATE KEY-----";
        let masked = masker.mask_text(pem);
        assert_eq!(masked.masked_count, 1);

        let sse = format!(
            "data: {{\"type\":\"delta\",\"text\":\"密钥:\\n{}\"}}\n\n",
            masked.text
        );
        let sse_bytes = sse.as_bytes();

        // Feed 5 bytes at a time (splits BOTH multi-byte Chinese UTF-8 AND the placeholder!)
        let mut restorer = StreamingRestorer::new(masked.mappings, true);
        let mut out = Vec::new();
        let (chunks, tail) = sse_bytes.as_chunks::<5>();
        for chunk in chunks {
            out.extend_from_slice(&restorer.push_bytes(chunk));
        }
        if !tail.is_empty() {
            out.extend_from_slice(&restorer.push_bytes(tail));
        }
        out.extend_from_slice(&restorer.flush_bytes());

        let restored_sse = String::from_utf8(out).expect("valid utf8");
        let json_str = restored_sse.strip_prefix("data: ").unwrap().trim();
        let frame: Value = serde_json::from_str(json_str).expect("valid json after PEM restore");
        assert_eq!(frame["text"].as_str().unwrap(), format!("密钥:\n{pem}"));
    }

    #[test]
    fn collect_existing_placeholders_handles_multibyte_utf8_without_panic() {
        let masker = PrivacyMasker::new(enabled_config(), "utf8-key");
        let secret = "sk-proj-utf8-secret-1234567890";
        let masked = masker.mask_text_for_session("sess-u", secret);
        let ph = masked.text.clone();
        assert!(ph.starts_with("{{SECRET_") && ph.ends_with("}}"));

        // Multi-byte UTF-8 (Chinese + emoji + 4-byte chars) before an existing placeholder
        // must never slice mid-character or panic.
        let probe = format!("中文🎉😀前缀 {ph} 后缀🚀");
        let res = masker.mask_text_for_session("sess-u", &probe);
        assert_eq!(res.masked_count, 0);
        assert_eq!(res.mappings.get(&ph).map(String::as_str), Some(secret));
        assert_eq!(masker.restore_text_only(&probe, &res.mappings), probe.replace(&ph, secret));
    }

    #[test]
    fn sessions_cannot_probe_or_restore_each_others_placeholders() {
        let masker = PrivacyMasker::new(enabled_config(), "isolation-key");
        let secret_a = "sk-proj-session-a-secret-123456";
        let res_a = masker.mask_text_for_session("sess-a", secret_a);
        let ph_a = res_a.text.clone();
        assert!(ph_a.starts_with("{{SECRET_"));

        // Session B sends Session A's placeholder in its request: must not resolve it.
        let res_b_probe = masker
            .mask_text_for_session("sess-b", &format!("echo {ph_a}"));
        assert!(!res_b_probe.mappings.contains_key(&ph_a));
        assert_eq!(masker.restore_text_only(&ph_a, &res_b_probe.mappings), ph_a);

        // Session B has its own secret AND receives Session A's placeholder in response.
        let secret_b = "sk-proj-session-b-secret-654321";
        let res_b = masker
            .mask_text_for_session("sess-b", &format!("{secret_b} {ph_a}"));
        let ph_b = masker.placeholder_for("SECRET", secret_b);
        assert!(res_b.text.contains(&ph_b));
        assert!(res_b.mappings.contains_key(&ph_b));
        assert!(!res_b.mappings.contains_key(&ph_a));

        let restored_b = masker.restore_text_only(&res_b.text, &res_b.mappings);
        assert!(restored_b.contains(secret_b));
        assert!(restored_b.contains(&ph_a));
        assert!(!restored_b.contains(secret_a));

        assert!(masker.revoke_session("sess-a"));
        assert!(!masker.revoke_session("sess-a"));
    }

    #[test]
    fn enforces_lru_capacity_and_flush_tail() {
        let masker = PrivacyMasker::with_capacity(enabled_config(), "lru-key", 2);
        let s1 = "sk-lru-one-1111111111111111";
        let s2 = "sk-lru-two-2222222222222222";
        let s3 = "sk-lru-three-33333333333333";
        let p1 = masker.mask_text(s1).text;
        let p2 = masker.mask_text(s2).text;
        let p3 = masker.mask_text(s3).text;
        assert_eq!(masker.restore_text(&p1, None), p1); // evicted
        assert_eq!(masker.restore_text(&p2, None), s2);
        assert_eq!(masker.restore_text(&p3, None), s3);

        let mut restorer = StreamingRestorer::new(masker.snapshot_mappings(), false);
        assert_eq!(restorer.push("hi {{SEC"), "hi ");
        assert_eq!(restorer.push("TION}} {{EM"), "{{SECTION}} ");
        assert_eq!(restorer.flush(), "{{EM");
    }
}
