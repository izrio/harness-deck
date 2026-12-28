use crate::privacy::{hmac_sha256, PrivacyMasker, PrivacyMaskingConfig, StreamingRestorer};
use bytes::Bytes;
use futures_util::{stream, StreamExt};
use halo_vault::SecretVault;
use http_body_util::{BodyExt, Full, Limited, StreamBody};
use hyper::body::{Frame, Incoming};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{HeaderMap, Method, Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, RwLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::net::TcpListener;
use tokio::task::JoinHandle;
use zeroize::Zeroizing;

type BoxError = Box<dyn std::error::Error + Send + Sync>;
type GatewayBody = http_body_util::combinators::BoxBody<Bytes, BoxError>;

pub const PRIVACY_MASK_HEADER: &str = "x-halo-privacy-mask";
const MAX_REQUEST_BODY_BYTES: usize = 32 * 1024 * 1024;
const MAX_RESTORE_RESPONSE_BYTES: usize = 32 * 1024 * 1024;
const BLOCKING_PRIVACY_THRESHOLD_BYTES: usize = 4 * 1024;

type SessionMaskerMap = HashMap<String, (PrivacyMaskingConfig, Arc<PrivacyMasker>)>;

pub struct RunningGateway {
    pub origin: String,
    pub client_holder: Arc<RwLock<reqwest::Client>>,
    pub privacy_masker: Arc<RwLock<Option<Arc<PrivacyMasker>>>>,
    pub task: JoinHandle<()>,
    pub privacy_revoker: Arc<dyn Fn(&str) + Send + Sync>,
}

impl RunningGateway {
    #[allow(dead_code)]
    pub fn set_privacy_masker(&self, masker: Option<Arc<PrivacyMasker>>) {
        *self
            .privacy_masker
            .write()
            .expect("gateway privacy masker lock poisoned") = masker;
    }
}

const HOP_BY_HOP: &[&str] = &[
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailers",
    "transfer-encoding",
    "upgrade",
    "host",
    "content-length",
];

/// Returns `true` when an upstream HTTP status code is transient and safe for failover/retry.
#[allow(dead_code)]
pub fn is_retryable_status(status: StatusCode) -> bool {
    matches!(
        status.as_u16(),
        408 | 429 | 500 | 502 | 503 | 504 | 520 | 522 | 524 | 529
    )
}

/// Parses `Retry-After` (delta-seconds or IMF-fixdate) or `Retry-After-Ms` response headers
/// into a delay in whole seconds.
#[allow(dead_code)]
pub fn parse_retry_after_secs(headers: &HeaderMap) -> Option<u64> {
    if let Some(raw) = headers.get("retry-after").and_then(|v| v.to_str().ok()) {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            if let Ok(secs) = trimmed.parse::<u64>() {
                return Some(secs);
            }
            if let Ok(secs_f) = trimmed.parse::<f64>() {
                if secs_f.is_finite() && secs_f >= 0.0 {
                    return Some(secs_f.ceil() as u64);
                }
            }
            if let Some(target_unix) = parse_http_date_unix_secs(trimmed) {
                let now = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map(|d| d.as_secs())
                    .unwrap_or(0);
                return Some(target_unix.saturating_sub(now));
            }
        }
    }

    if let Some(raw_ms) = headers.get("retry-after-ms").and_then(|v| v.to_str().ok()) {
        let trimmed = raw_ms.trim();
        if let Ok(ms) = trimmed.parse::<u64>() {
            return Some(ms.div_ceil(1000));
        }
    }

    None
}

/// Minimal RFC 9110 IMF-fixdate parser (`Wed, 21 Oct 2015 07:28:00 GMT` -> Unix timestamp secs).
fn parse_http_date_unix_secs(s: &str) -> Option<u64> {
    let after_comma = s.split_once(',')?.1.trim();
    let parts: Vec<&str> = after_comma.split_whitespace().collect();
    if parts.len() != 5 || !parts[4].eq_ignore_ascii_case("GMT") {
        return None;
    }
    let day: u32 = parts[0].parse().ok()?;
    let month: u32 = match parts[1].to_ascii_lowercase().as_str() {
        "jan" => 1,
        "feb" => 2,
        "mar" => 3,
        "apr" => 4,
        "may" => 5,
        "jun" => 6,
        "jul" => 7,
        "aug" => 8,
        "sep" => 9,
        "oct" => 10,
        "nov" => 11,
        "dec" => 12,
        _ => return None,
    };
    let year: i64 = parts[2].parse().ok()?;
    let time_parts: Vec<&str> = parts[3].split(':').collect();
    if time_parts.len() != 3 {
        return None;
    }
    let hour: u64 = time_parts[0].parse().ok()?;
    let min: u64 = time_parts[1].parse().ok()?;
    let sec: u64 = time_parts[2].parse().ok()?;
    if day == 0 || day > 31 || hour > 23 || min > 59 || sec > 60 || year < 1970 {
        return None;
    }
    let days = days_from_civil(year, month, day)?;
    if days < 0 {
        return None;
    }
    Some((days as u64) * 86_400 + hour * 3600 + min * 60 + sec)
}

/// Howard Hinnant's civil-from-days inverse: days since 1970-01-01.
fn days_from_civil(year: i64, month: u32, day: u32) -> Option<i64> {
    let y = if month <= 2 { year - 1 } else { year };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let m = month as u64;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + (day as u64) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    Some(era * 146_097 + (doe as i64) - 719_468)
}

/// OS CSPRNG-seeded 256-bit secret, generated once per gateway daemon lifetime.
fn random_gateway_secret() -> Zeroizing<[u8; 32]> {
    halo_vault::generate_random_key()
}

fn derive_session_hmac_key(gateway_secret: &[u8; 32], session_id: &str) -> String {
    let mac = hmac_sha256(gateway_secret, session_id.as_bytes());
    let mut out = String::with_capacity(mac.len() * 2);
    for b in mac {
        use std::fmt::Write;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

pub fn build_http_client(http_proxy: Option<&str>) -> std::io::Result<reqwest::Client> {
    let mut builder = reqwest::Client::builder()
        .no_gzip()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(15));
    if let Some(proxy_url) = http_proxy.map(str::trim).filter(|s| !s.is_empty()) {
        let proxy = reqwest::Proxy::all(proxy_url)
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidInput, e))?;
        builder = builder.proxy(proxy);
    }
    builder.build().map_err(std::io::Error::other)
}

pub async fn start_gateway(vault: Arc<SecretVault>) -> std::io::Result<RunningGateway> {
    start_gateway_with_privacy(vault, None).await
}

pub async fn start_gateway_with_privacy(
    vault: Arc<SecretVault>,
    initial_privacy_masker: Option<Arc<PrivacyMasker>>,
) -> std::io::Result<RunningGateway> {
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    let origin = format!("http://127.0.0.1:{}", addr.port());

    let client_holder = Arc::new(RwLock::new(build_http_client(None)?));
    let privacy_masker = Arc::new(RwLock::new(initial_privacy_masker));
    let session_maskers: Arc<RwLock<SessionMaskerMap>> = Arc::new(RwLock::new(HashMap::new()));
    let gateway_secret = Arc::new(random_gateway_secret());

    let holder_loop = Arc::clone(&client_holder);
    let privacy_loop = Arc::clone(&privacy_masker);
    let session_maskers_loop = Arc::clone(&session_maskers);
    let secret_loop = Arc::clone(&gateway_secret);

    let privacy_revoker: Arc<dyn Fn(&str) + Send + Sync> = {
        let global = Arc::clone(&privacy_loop);
        let session_map = Arc::clone(&session_maskers_loop);
        Arc::new(move |session_id: &str| {
            if let Some(masker) = global
                .read()
                .expect("gateway privacy masker lock poisoned")
                .as_ref()
            {
                masker.revoke_session(session_id);
            }
            if let Some((_, masker)) = session_map
                .write()
                .expect("gateway session maskers lock poisoned")
                .remove(session_id)
            {
                masker.revoke_session(session_id);
            }
        })
    };

    let task = tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else {
                break;
            };
            let vault = Arc::clone(&vault);
            let holder = Arc::clone(&holder_loop);
            let privacy = Arc::clone(&privacy_loop);
            let session_maskers = Arc::clone(&session_maskers_loop);
            let gateway_secret = Arc::clone(&secret_loop);
            tokio::spawn(async move {
                let io = TokioIo::new(stream);
                let svc = service_fn(move |req| {
                    let client = holder.read().expect("gateway client lock poisoned").clone();
                    let masker = privacy
                        .read()
                        .expect("gateway privacy masker lock poisoned")
                        .clone();
                    let vault = Arc::clone(&vault);
                    let session_maskers = Arc::clone(&session_maskers);
                    let gateway_secret = Arc::clone(&gateway_secret);
                    async move {
                        handle_request(
                            req,
                            vault,
                            client,
                            masker,
                            &gateway_secret,
                            &session_maskers,
                        )
                        .await
                    }
                });
                let _ = http1::Builder::new().serve_connection(io, svc).await;
            });
        }
    });

    Ok(RunningGateway {
        origin,
        client_holder,
        privacy_masker,
        task,
        privacy_revoker,
    })
}

fn json_error(status: StatusCode, message: &str) -> Response<GatewayBody> {
    let payload = serde_json::json!({ "error": message }).to_string();
    let body = Full::new(Bytes::from(payload))
        .map_err(|never| -> BoxError { match never {} })
        .boxed();
    Response::builder()
        .status(status)
        .header("content-type", "application/json")
        .body(body)
        .expect("valid error response")
}

fn parse_session_route_path(path: &str) -> Option<(&str, &str)> {
    let rest = path.strip_prefix("/s/")?;
    match rest.find('/') {
        Some(idx) => {
            let token = &rest[..idx];
            let sub = &rest[idx..];
            if token.is_empty() {
                None
            } else {
                Some((token, sub))
            }
        }
        None => {
            if rest.is_empty() {
                None
            } else {
                Some((rest, "/"))
            }
        }
    }
}

/// Reject `..` segments (raw or percent-encoded), backslashes, NUL/control bytes, and
/// authority confusion before appending `sub_path` to a validated upstream base URL.
fn is_valid_sub_path(sub_path: &str) -> bool {
    if sub_path.is_empty() {
        return true;
    }
    if !sub_path.starts_with('/') || sub_path.starts_with("//") {
        return false;
    }
    if sub_path.contains('\\') || sub_path.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return false;
    }
    let lower = sub_path.to_ascii_lowercase();
    !lower.contains("..")
        && !lower.contains("%2e%2e")
        && !lower.contains(".%2e")
        && !lower.contains("%2e.")
        && !lower.contains("%252e")
}

/// Resolves the effective privacy masker for this request.
///
/// Security invariant: when host/gateway privacy masking is enabled, child requests are
/// NOT allowed to disable or weaken it via `x-halo-privacy-mask: off` or `{"enabled": false}`.
/// The header may only opt in to masking when the gateway has no active masker; in that case
/// the HMAC key is derived from an OS-seeded per-gateway secret mixed with `session_id`.
fn resolve_request_masker(
    headers: &HeaderMap,
    gateway_masker: Option<Arc<PrivacyMasker>>,
    session_id: &str,
    gateway_secret: &[u8; 32],
    session_maskers: &RwLock<SessionMaskerMap>,
) -> Option<Arc<PrivacyMasker>> {
    if let Some(enforced) = gateway_masker.filter(|m| m.is_enabled()) {
        return Some(enforced);
    }

    let header_val = headers
        .get(PRIVACY_MASK_HEADER)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())?;

    if matches!(
        header_val.to_ascii_lowercase().as_str(),
        "0" | "false" | "off" | "disabled"
    ) {
        return None;
    }

    if header_val.starts_with('{') {
        if let Ok(cfg) = serde_json::from_str::<PrivacyMaskingConfig>(header_val) {
            if !cfg.enabled {
                return None;
            }
            let sanitized = cfg.sanitized();
            // Fast path: reuse existing per-session masker under a read lock when config is unchanged.
            {
                let guard = session_maskers
                    .read()
                    .expect("gateway session maskers lock poisoned");
                if let Some((existing_cfg, masker)) = guard.get(session_id) {
                    if existing_cfg == &sanitized {
                        return Some(Arc::clone(masker));
                    }
                }
            }
            let mut guard = session_maskers
                .write()
                .expect("gateway session maskers lock poisoned");
            if let Some((existing_cfg, masker)) = guard.get(session_id) {
                if existing_cfg == &sanitized {
                    return Some(Arc::clone(masker));
                }
            }
            let masker = Arc::new(PrivacyMasker::new(
                sanitized.clone(),
                derive_session_hmac_key(gateway_secret, session_id),
            ));
            guard.insert(session_id.to_string(), (sanitized, Arc::clone(&masker)));
            return Some(masker);
        }
    }

    None
}

fn looks_like_json(content_type: Option<&str>, body: &[u8]) -> bool {
    if let Some(ct) = content_type {
        if ct.to_ascii_lowercase().contains("json") {
            return true;
        }
    }
    body.iter()
        .find(|b| !b.is_ascii_whitespace())
        .is_some_and(|&b| b == b'{' || b == b'[')
}

async fn handle_request(
    req: Request<Incoming>,
    vault: Arc<SecretVault>,
    client: reqwest::Client,
    gateway_masker: Option<Arc<PrivacyMasker>>,
    gateway_secret: &Zeroizing<[u8; 32]>,
    session_maskers: &RwLock<SessionMaskerMap>,
) -> Result<Response<GatewayBody>, hyper::Error> {
    let path = req.uri().path().to_string();
    let query = req.uri().query().map(|q| format!("?{q}")).unwrap_or_default();

    let Some((token, sub_path)) = parse_session_route_path(&path) else {
        return Ok(json_error(StatusCode::NOT_FOUND, "invalid gateway route"));
    };
    if !is_valid_sub_path(sub_path) {
        return Ok(json_error(StatusCode::BAD_REQUEST, "invalid sub_path"));
    }

    let Some(route) = vault.resolve_route(token) else {
        return Ok(json_error(
            StatusCode::UNAUTHORIZED,
            "unknown or revoked session token",
        ));
    };

    let active_masker = resolve_request_masker(
        req.headers(),
        gateway_masker,
        &route.session_id,
        gateway_secret,
        session_maskers,
    );
    let req_content_type = req
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);

    let target_url = format!("{}{}{}", route.upstream_base_url, sub_path, query);
    let method = match req.method() {
        &Method::GET => reqwest::Method::GET,
        &Method::POST => reqwest::Method::POST,
        &Method::PUT => reqwest::Method::PUT,
        &Method::DELETE => reqwest::Method::DELETE,
        &Method::PATCH => reqwest::Method::PATCH,
        &Method::HEAD => reqwest::Method::HEAD,
        &Method::OPTIONS => reqwest::Method::OPTIONS,
        other => reqwest::Method::from_bytes(other.as_str().as_bytes())
            .unwrap_or(reqwest::Method::GET),
    };

    let mut upstream_req = client.request(method, &target_url);

    // Copy client headers except hop-by-hop, internal control headers, and auth headers.
    for (name, value) in req.headers() {
        let lower = name.as_str().to_ascii_lowercase();
        if HOP_BY_HOP.contains(&lower.as_str())
            || lower == "authorization"
            || lower == "x-api-key"
            || lower == PRIVACY_MASK_HEADER
            || lower == route.auth_header.to_ascii_lowercase()
            || (active_masker.is_some() && lower == "accept-encoding")
        {
            continue;
        }
        if let Ok(val_str) = value.to_str() {
            upstream_req = upstream_req.header(name.as_str(), val_str);
        }
    }

    // Reject declared oversized payloads upfront before reading from the socket.
    let declared_content_length = req
        .headers()
        .get(hyper::header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<usize>().ok());
    if let Some(content_length) = declared_content_length {
        if content_length > MAX_REQUEST_BODY_BYTES {
            return Ok(json_error(
                StatusCode::PAYLOAD_TOO_LARGE,
                "request body too large",
            ));
        }
    }

    // Inject the real secret exclusively on the outbound hop.
    upstream_req = upstream_req.header(route.auth_header.as_str(), route.header_value.as_str());

    let mut restore_mappings: Option<HashMap<String, String>> = None;
    let body_too_large = Arc::new(AtomicBool::new(false));
    if let Some(ref masker) = active_masker {
        let mut body_bytes = match Limited::new(req.into_body(), MAX_REQUEST_BODY_BYTES)
            .collect()
            .await
        {
            Ok(collected) => collected.to_bytes(),
            Err(err) => {
                if err.downcast_ref::<http_body_util::LengthLimitError>().is_some() {
                    return Ok(json_error(
                        StatusCode::PAYLOAD_TOO_LARGE,
                        "request body too large",
                    ));
                }
                return Ok(json_error(
                    StatusCode::BAD_REQUEST,
                    &format!("failed to read request body: {err}"),
                ));
            }
        };

        if !body_bytes.is_empty() && looks_like_json(req_content_type.as_deref(), &body_bytes) {
            let (maybe_body, masked_count, mappings) =
                if body_bytes.len() > BLOCKING_PRIVACY_THRESHOLD_BYTES {
                    let masker_bg = Arc::clone(masker);
                    let session_id = route.session_id.clone();
                    let bytes_bg = body_bytes.clone();
                    match tokio::task::spawn_blocking(move || {
                        masker_bg.mask_json_bytes_for_session_opt(&session_id, &bytes_bg)
                    })
                    .await
                    {
                        Ok(res) => res,
                        Err(_) => {
                            return Ok(json_error(
                                StatusCode::INTERNAL_SERVER_ERROR,
                                "privacy masking task failed",
                            ));
                        }
                    }
                } else {
                    masker.mask_json_bytes_for_session_opt(&route.session_id, &body_bytes)
                };
            if masked_count > 0 {
                if let Some(new_body) = maybe_body {
                    body_bytes = Bytes::from(new_body);
                }
            }
            if !mappings.is_empty() {
                restore_mappings = Some(mappings);
            }
        }

        if !body_bytes.is_empty() {
            upstream_req = upstream_req.body(body_bytes);
        }
    } else if !matches!(req.method(), &Method::GET | &Method::HEAD)
        && declared_content_length != Some(0)
    {
        if let Some(content_length) = declared_content_length {
            upstream_req = upstream_req.header(hyper::header::CONTENT_LENGTH, content_length);
        }
        // Stream the request body directly to upstream without buffering up to 32 MiB in memory.
        let too_large_flag = Arc::clone(&body_too_large);
        let byte_stream = stream::unfold(
            (req.into_body(), 0usize),
            move |(mut body, mut seen)| {
                let too_large_flag = Arc::clone(&too_large_flag);
                async move {
                    loop {
                        match body.frame().await {
                            Some(Ok(frame)) => {
                                if let Ok(data) = frame.into_data() {
                                    seen = seen.saturating_add(data.len());
                                    if seen > MAX_REQUEST_BODY_BYTES {
                                        too_large_flag.store(true, Ordering::Relaxed);
                                        return Some((
                                            Err(std::io::Error::new(
                                                std::io::ErrorKind::InvalidData,
                                                "request body too large",
                                            )),
                                            (body, seen),
                                        ));
                                    }
                                    if data.is_empty() {
                                        continue;
                                    }
                                    return Some((Ok::<Bytes, std::io::Error>(data), (body, seen)));
                                }
                            }
                            Some(Err(err)) => {
                                return Some((Err(std::io::Error::other(err)), (body, seen)));
                            }
                            None => return None,
                        }
                    }
                }
            },
        );
        upstream_req = upstream_req.body(reqwest::Body::wrap_stream(byte_stream));
    }

    let upstream_resp = match upstream_req.send().await {
        Ok(resp) => resp,
        Err(err) => {
            if body_too_large.load(Ordering::Relaxed) {
                return Ok(json_error(
                    StatusCode::PAYLOAD_TOO_LARGE,
                    "request body too large",
                ));
            }
            let safe_msg = vault.redact(&err.to_string());
            return Ok(json_error(
                StatusCode::BAD_GATEWAY,
                &format!("upstream request failed: {safe_msg}"),
            ));
        }
    };

    let status = StatusCode::from_u16(upstream_resp.status().as_u16())
        .unwrap_or(StatusCode::BAD_GATEWAY);
    let resp_content_type = upstream_resp
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();

    let mut builder = Response::builder().status(status);
    for (name, value) in upstream_resp.headers() {
        let lower = name.as_str().to_ascii_lowercase();
        if HOP_BY_HOP.contains(&lower.as_str()) {
            continue;
        }
        if let Ok(val_str) = value.to_str() {
            builder = builder.header(name.as_str(), val_str);
        }
    }

    if let (Some(masker), Some(mappings)) = (active_masker, restore_mappings) {
        if resp_content_type.contains("text/event-stream") {
            let restorer = StreamingRestorer::new(mappings, true);
            let byte_stream = upstream_resp.bytes_stream();
            let restored_stream = stream::unfold(
                (byte_stream, restorer, false),
                |(mut upstream, mut restorer, done)| async move {
                    if done {
                        return None;
                    }
                    loop {
                        match upstream.next().await {
                            Some(Ok(chunk)) => {
                                let out_chunk = match restorer.push_bytes_opt(&chunk) {
                                    None => chunk,
                                    Some(restored) => {
                                        if restored.is_empty() {
                                            continue;
                                        }
                                        Bytes::from(restored)
                                    }
                                };
                                return Some((
                                    Ok::<Frame<Bytes>, BoxError>(Frame::data(out_chunk)),
                                    (upstream, restorer, false),
                                ));
                            }
                            Some(Err(err)) => {
                                return Some((
                                    Err::<Frame<Bytes>, BoxError>(Box::new(err)),
                                    (upstream, restorer, true),
                                ));
                            }
                            None => {
                                let tail = restorer.flush_bytes();
                                if tail.is_empty() {
                                    return None;
                                }
                                return Some((
                                    Ok::<Frame<Bytes>, BoxError>(Frame::data(Bytes::from(tail))),
                                    (upstream, restorer, true),
                                ));
                            }
                        }
                    }
                },
            );
            let body = BodyExt::boxed(StreamBody::new(restored_stream));
            return Ok(builder.body(body).expect("valid streaming response"));
        }

        if resp_content_type.contains("json") || resp_content_type.starts_with("text/") {
            let mut raw_resp = Vec::new();
            let mut byte_stream = upstream_resp.bytes_stream();
            while let Some(chunk_res) = byte_stream.next().await {
                match chunk_res {
                    Ok(chunk) => {
                        if raw_resp.len().saturating_add(chunk.len()) > MAX_RESTORE_RESPONSE_BYTES {
                            return Ok(json_error(
                                StatusCode::BAD_GATEWAY,
                                "upstream response too large to restore",
                            ));
                        }
                        raw_resp.extend_from_slice(&chunk);
                    }
                    Err(err) => {
                        let safe_msg = vault.redact(&err.to_string());
                        return Ok(json_error(
                            StatusCode::BAD_GATEWAY,
                            &format!("failed to read upstream response: {safe_msg}"),
                        ));
                    }
                }
            }
            let restored = if resp_content_type.contains("json") {
                if raw_resp.len() > BLOCKING_PRIVACY_THRESHOLD_BYTES {
                    let masker_bg = Arc::clone(&masker);
                    match tokio::task::spawn_blocking(move || {
                        masker_bg.restore_json_bytes_only(&raw_resp, &mappings)
                    })
                    .await
                    {
                        Ok(bytes) => bytes,
                        Err(_) => {
                            return Ok(json_error(
                                StatusCode::INTERNAL_SERVER_ERROR,
                                "privacy restoration task failed",
                            ));
                        }
                    }
                } else {
                    masker.restore_json_bytes_only(&raw_resp, &mappings)
                }
            } else if raw_resp.len() > BLOCKING_PRIVACY_THRESHOLD_BYTES {
                let masker_bg = Arc::clone(&masker);
                match tokio::task::spawn_blocking(move || match std::str::from_utf8(&raw_resp) {
                    Ok(txt) => masker_bg.restore_text_only(txt, &mappings).into_bytes(),
                    Err(_) => raw_resp,
                })
                .await
                {
                    Ok(bytes) => bytes,
                    Err(_) => {
                        return Ok(json_error(
                            StatusCode::INTERNAL_SERVER_ERROR,
                            "privacy restoration task failed",
                        ));
                    }
                }
            } else {
                match std::str::from_utf8(&raw_resp) {
                    Ok(txt) => masker.restore_text_only(txt, &mappings).into_bytes(),
                    Err(_) => raw_resp,
                }
            };
            let body = Full::new(Bytes::from(restored))
                .map_err(|never| -> BoxError { match never {} })
                .boxed();
            return Ok(builder.body(body).expect("valid restored response"));
        }
    }

    let stream = upstream_resp.bytes_stream().map(|res| match res {
        Ok(chunk) => Ok(Frame::data(chunk)),
        Err(err) => Err(Box::new(err) as BoxError),
    });
    let body = BodyExt::boxed(StreamBody::new(stream));

    Ok(builder.body(body).expect("valid upstream response"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[test]
    fn validates_sub_path_and_derives_session_key() {
        for good in ["/", "/v1/messages", "/v1/messages?x=1", "/a%2Fb"] {
            assert!(is_valid_sub_path(good), "expected valid: {good}");
        }
        for bad in [
            "/..",
            "/v1/../admin",
            "/%2e%2e/admin",
            "/%2E%2E/admin",
            "/.%2e/admin",
            "/%2e./admin",
            "/%252e%252e/admin",
            "/a\\b",
            "/a\0b",
            "/a\nb",
            "//evil.example",
        ] {
            assert!(!is_valid_sub_path(bad), "expected invalid: {bad}");
        }
        let secret = random_gateway_secret();
        let k1 = derive_session_hmac_key(&secret, "sess-1");
        let k2 = derive_session_hmac_key(&secret, "sess-1");
        let k3 = derive_session_hmac_key(&secret, "sess-2");
        assert_eq!(k1.len(), 64);
        assert_eq!(k1, k2);
        assert_ne!(k1, k3);
        assert_ne!(k1, "halo-session:sess-1");
    }

    #[tokio::test]
    async fn gateway_rejects_traversal_sub_path_and_oversized_request_body() {
        let vault = Arc::new(SecretVault::new());
        vault.put_secret("acct", "sk-real-key".into()).unwrap();
        let token = vault
            .mint_session_route("sess-cap", "acct", "http://127.0.0.1:9", "x-api-key", "")
            .unwrap();
        let gw = start_gateway(vault).await.unwrap();

        // Raw percent-encoded traversal on the wire must return 400 before touching upstream.
        // Use TcpStream so reqwest/url does not client-side normalize `/%2e%2e/` before sending.
        let addr = gw.origin.strip_prefix("http://").unwrap();
        let mut sock = tokio::net::TcpStream::connect(addr).await.unwrap();
        let raw_req = format!(
            "GET /s/{token}/%2e%2e/admin HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n\r\n"
        );
        sock.write_all(raw_req.as_bytes()).await.unwrap();
        let mut raw_resp = String::new();
        sock.read_to_string(&mut raw_resp).await.unwrap();
        assert!(
            raw_resp.starts_with("HTTP/1.1 400 "),
            "expected 400 Bad Request, got: {raw_resp}"
        );

        // Request body exceeding 32 MiB must return 413 Payload Too Large.
        // Send only headers with oversized Content-Length over TcpStream so the server's immediate
        // 413 + close never races with a 32 MiB client write causing TCP RST on Linux loopback.
        let mut big_sock = tokio::net::TcpStream::connect(addr).await.unwrap();
        let oversized_len = MAX_REQUEST_BODY_BYTES + 1;
        let big_req = format!(
            "POST /s/{token}/v1/messages HTTP/1.1\r\nHost: {addr}\r\nContent-Length: {oversized_len}\r\nConnection: close\r\n\r\n"
        );
        big_sock.write_all(big_req.as_bytes()).await.unwrap();
        let mut big_resp = String::new();
        big_sock.read_to_string(&mut big_resp).await.unwrap();
        assert!(
            big_resp.starts_with("HTTP/1.1 413 "),
            "expected 413 Payload Too Large, got: {big_resp}"
        );

        gw.task.abort();
    }

    #[test]
    fn retryable_status_classification() {
        for code in [408, 429, 500, 502, 503, 504, 520, 522, 524, 529] {
            let status = StatusCode::from_u16(code).unwrap();
            assert!(is_retryable_status(status), "expected {code} retryable");
        }
        for code in [200, 201, 301, 400, 401, 403, 404, 422] {
            let status = StatusCode::from_u16(code).unwrap();
            assert!(!is_retryable_status(status), "expected {code} non-retryable");
        }
    }

    #[test]
    fn parses_retry_after_headers() {
        let mut headers = HeaderMap::new();
        assert_eq!(parse_retry_after_secs(&headers), None);

        headers.insert("retry-after", "42".parse().unwrap());
        assert_eq!(parse_retry_after_secs(&headers), Some(42));

        headers.insert("retry-after", " 1.2 ".parse().unwrap());
        assert_eq!(parse_retry_after_secs(&headers), Some(2));

        // Past HTTP-date saturates to 0
        headers.insert("retry-after", "Wed, 21 Oct 2015 07:28:00 GMT".parse().unwrap());
        assert_eq!(parse_retry_after_secs(&headers), Some(0));

        // Far-future HTTP-date returns positive delta
        headers.insert("retry-after", "Fri, 01 Jan 2100 00:00:00 GMT".parse().unwrap());
        assert!(parse_retry_after_secs(&headers).unwrap() > 1_000_000);

        // Fallback to retry-after-ms when retry-after is absent
        headers.remove("retry-after");
        headers.insert("retry-after-ms", "1500".parse().unwrap());
        assert_eq!(parse_retry_after_secs(&headers), Some(2));
    }

    #[tokio::test]
    async fn gateway_masks_outbound_json_and_restores_sse_response() {
        let vault = Arc::new(SecretVault::new());
        vault
            .put_secret("acct:test", "sk-real-upstream-auth-key".into())
            .unwrap();

        let captured_req_body = Arc::new(RwLock::new(String::new()));
        let captured_clone = Arc::clone(&captured_req_body);

        let pem = "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAtest\n-----END RSA PRIVATE KEY-----";
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream_port = listener.local_addr().unwrap().port();

        let upstream = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = vec![0u8; 8192];
            let n = sock.read(&mut buf).await.unwrap();
            let raw = String::from_utf8_lossy(&buf[..n]).to_string();
            let body = raw.split_once("\r\n\r\n").map(|(_, b)| b).unwrap_or("");
            *captured_clone.write().unwrap() = body.to_string();

            let parsed: serde_json::Value = serde_json::from_str(body).unwrap();
            let masked_text = parsed["messages"][0]["content"].as_str().unwrap().to_string();
            let sse_payload = format!(
                "data: {{\"delta\":{{\"text\":\"Echo: {}\"}}}}\n\n",
                masked_text
            );
            let split_idx = sse_payload.find("{{SECRET_").unwrap() + 5;

            let headers = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n";
            sock.write_all(headers.as_bytes()).await.unwrap();
            let p1 = &sse_payload.as_bytes()[..split_idx];
            let p2 = &sse_payload.as_bytes()[split_idx..];
            sock.write_all(format!("{:x}\r\n", p1.len()).as_bytes())
                .await
                .unwrap();
            sock.write_all(p1).await.unwrap();
            sock.write_all(b"\r\n").await.unwrap();
            sock.flush().await.unwrap();

            sock.write_all(format!("{:x}\r\n", p2.len()).as_bytes())
                .await
                .unwrap();
            sock.write_all(p2).await.unwrap();
            sock.write_all(b"\r\n0\r\n\r\n").await.unwrap();
        });

        let token = vault
            .mint_session_route(
                "sess-privacy-1",
                "acct:test",
                format!("http://127.0.0.1:{upstream_port}"),
                "x-api-key",
                "",
            )
            .unwrap();

        let cfg = PrivacyMaskingConfig {
            enabled: true,
            mask_secrets: true,
            ..Default::default()
        };
        let masker = Arc::new(PrivacyMasker::new(cfg, "gw-test-hmac"));
        let gw = start_gateway_with_privacy(Arc::clone(&vault), Some(masker))
            .await
            .unwrap();

        let client = reqwest::Client::new();
        let req_payload = serde_json::json!({
            "model": "claude-3-5-sonnet",
            "messages": [{ "role": "user", "content": pem }]
        });
        let resp = client
            .post(format!("{}/s/{}/v1/messages", gw.origin, token))
            .header("content-type", "application/json")
            .body(serde_json::to_vec(&req_payload).unwrap())
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status().as_u16(), 200);
        let resp_text = resp.text().await.unwrap();

        upstream.await.unwrap();
        gw.task.abort();

        // Upstream never saw the real PEM private key
        let upstream_seen = captured_req_body.read().unwrap().clone();
        assert!(!upstream_seen.contains("MIIEowIBAAKCAQEAtest"));
        assert!(upstream_seen.contains("{{SECRET_"));

        // Client received valid JSON SSE frame with exact multi-line PEM restored
        let json_line = resp_text.strip_prefix("data: ").unwrap().trim();
        let frame: serde_json::Value = serde_json::from_str(json_line).unwrap();
        assert_eq!(frame["delta"]["text"].as_str().unwrap(), format!("Echo: {pem}"));
    }

    #[tokio::test]
    async fn gateway_restores_json_response_and_strips_bypass_header() {
        let vault = Arc::new(SecretVault::new());
        vault
            .put_secret("acct:test2", "sk-real-upstream-key-2".into())
            .unwrap();

        let captured_headers = Arc::new(RwLock::new(String::new()));
        let captured_body = Arc::new(RwLock::new(String::new()));
        let h_clone = Arc::clone(&captured_headers);
        let b_clone = Arc::clone(&captured_body);

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream_port = listener.local_addr().unwrap().port();
        let upstream = tokio::spawn(async move {
            for _ in 0..2 {
                let (mut sock, _) = listener.accept().await.unwrap();
                let mut buf = vec![0u8; 8192];
                let n = sock.read(&mut buf).await.unwrap();
                let raw = String::from_utf8_lossy(&buf[..n]).to_string();
                let (hdrs, body) = raw.split_once("\r\n\r\n").unwrap_or(("", ""));
                *h_clone.write().unwrap() = hdrs.to_string();
                *b_clone.write().unwrap() = body.to_string();

                let resp_body = body.to_string();
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    resp_body.len(),
                    resp_body
                );
                sock.write_all(resp.as_bytes()).await.unwrap();
            }
        });

        let token = vault
            .mint_session_route(
                "sess-privacy-2",
                "acct:test2",
                format!("http://127.0.0.1:{upstream_port}"),
                "x-api-key",
                "",
            )
            .unwrap();

        let masker = Arc::new(PrivacyMasker::new(
            PrivacyMaskingConfig {
                enabled: true,
                mask_secrets: true,
                ..Default::default()
            },
            "gw-json-key",
        ));
        let gw = start_gateway_with_privacy(Arc::clone(&vault), Some(masker))
            .await
            .unwrap();
        let client = reqwest::Client::new();
        let secret = "sk-proj-jsonsecret12345678";
        let req_payload = serde_json::json!({
            "model": "claude-3-5-sonnet",
            "messages": [{ "role": "user", "content": format!("Use {secret}") }]
        });

        // 1. Default masked JSON round-trip
        let resp1 = client
            .post(format!("{}/s/{}/v1/messages", gw.origin, token))
            .header("content-type", "application/json")
            .body(serde_json::to_vec(&req_payload).unwrap())
            .send()
            .await
            .unwrap();
        assert_eq!(resp1.status().as_u16(), 200);
        let body1: serde_json::Value = serde_json::from_slice(&resp1.bytes().await.unwrap()).unwrap();
        assert_eq!(body1["messages"][0]["content"], format!("Use {secret}"));
        assert!(!captured_body.read().unwrap().contains(secret));

        // 2. Per-request `x-halo-privacy-mask: off` MUST NOT bypass host-enforced masking AND is stripped before upstream
        let resp2 = client
            .post(format!("{}/s/{}/v1/messages", gw.origin, token))
            .header("content-type", "application/json")
            .header(PRIVACY_MASK_HEADER, "off")
            .body(serde_json::to_vec(&req_payload).unwrap())
            .send()
            .await
            .unwrap();
        assert_eq!(resp2.status().as_u16(), 200);
        assert!(!captured_body.read().unwrap().contains(secret));
        assert!(captured_body.read().unwrap().contains("{{SECRET_"));
        assert!(
            !captured_headers
                .read()
                .unwrap()
                .to_ascii_lowercase()
                .contains(PRIVACY_MASK_HEADER)
        );

        upstream.await.unwrap();
        gw.task.abort();
    }

    #[tokio::test]
    async fn gateway_does_not_leak_mappings_across_sessions() {
        let vault = Arc::new(SecretVault::new());
        vault.put_secret("acct:a", "sk-key-a".into()).unwrap();
        vault.put_secret("acct:b", "sk-key-b".into()).unwrap();

        let masker = Arc::new(PrivacyMasker::new(
            PrivacyMaskingConfig {
                enabled: true,
                mask_secrets: true,
                ..Default::default()
            },
            "gw-iso-key",
        ));
        let secret_a = "sk-proj-onlybelongstosessionA1234";
        let placeholder_a = masker.placeholder_for("SECRET", secret_a);
        let leaked_placeholder = placeholder_a.clone();

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream_port = listener.local_addr().unwrap().port();
        let upstream = tokio::spawn(async move {
            for i in 0..2 {
                let (mut sock, _) = listener.accept().await.unwrap();
                let mut buf = vec![0u8; 8192];
                let _ = sock.read(&mut buf).await.unwrap();
                let resp_body = if i == 0 {
                    serde_json::json!({ "echo": "ok-a" }).to_string()
                } else {
                    // Simulate upstream returning Session A's placeholder to Session B.
                    serde_json::json!({ "echo": leaked_placeholder }).to_string()
                };
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    resp_body.len(),
                    resp_body
                );
                sock.write_all(resp.as_bytes()).await.unwrap();
            }
        });

        let tok_a = vault
            .mint_session_route("sess-a", "acct:a", format!("http://127.0.0.1:{upstream_port}"), "x-api-key", "")
            .unwrap();
        let tok_b = vault
            .mint_session_route("sess-b", "acct:b", format!("http://127.0.0.1:{upstream_port}"), "x-api-key", "")
            .unwrap();

        let gw = start_gateway_with_privacy(Arc::clone(&vault), Some(masker))
            .await
            .unwrap();
        let client = reqwest::Client::new();

        // Session A sends a secret, populating the masker's internal store.
        let r_a = client
            .post(format!("{}/s/{}/v1/messages", gw.origin, tok_a))
            .header("content-type", "application/json")
            .body(serde_json::to_vec(&serde_json::json!({ "text": secret_a })).unwrap())
            .send()
            .await
            .unwrap();
        assert_eq!(r_a.status().as_u16(), 200);

        // Session B sends an unrelated request containing NO secrets or placeholders.
        let r_b = client
            .post(format!("{}/s/{}/v1/messages", gw.origin, tok_b))
            .header("content-type", "application/json")
            .body(serde_json::to_vec(&serde_json::json!({ "text": "hello from B" })).unwrap())
            .send()
            .await
            .unwrap();
        assert_eq!(r_b.status().as_u16(), 200);
        let text_b = r_b.text().await.unwrap();
        assert!(!text_b.contains(secret_a));
        assert!(text_b.contains(&placeholder_a));

        upstream.await.unwrap();
        gw.task.abort();
    }
}
