use crate::privacy::{PrivacyMasker, PrivacyMaskingConfig, StreamingRestorer};
use bytes::Bytes;
use futures_util::{stream, StreamExt};
use halo_vault::SecretVault;
use http_body_util::{BodyExt, Full, StreamBody};
use hyper::body::{Frame, Incoming};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{HeaderMap, Method, Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use std::collections::HashMap;
use std::sync::{Arc, RwLock};
use std::time::{SystemTime, UNIX_EPOCH};
use tokio::net::TcpListener;
use tokio::task::JoinHandle;

type BoxError = Box<dyn std::error::Error + Send + Sync>;
type GatewayBody = http_body_util::combinators::BoxBody<Bytes, BoxError>;

pub const PRIVACY_MASK_HEADER: &str = "x-halo-privacy-mask";

pub struct RunningGateway {
    pub origin: String,
    pub client_holder: Arc<RwLock<reqwest::Client>>,
    pub privacy_masker: Arc<RwLock<Option<Arc<PrivacyMasker>>>>,
    pub task: JoinHandle<()>,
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

pub fn build_http_client(http_proxy: Option<&str>) -> std::io::Result<reqwest::Client> {
    let mut builder = reqwest::Client::builder().no_gzip();
    if let Some(proxy_url) = http_proxy.map(str::trim).filter(|s| !s.is_empty()) {
        let proxy = reqwest::Proxy::all(proxy_url)
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidInput, e))?;
        builder = builder.proxy(proxy);
    }
    builder
        .build()
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))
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
    let holder_loop = Arc::clone(&client_holder);
    let privacy_loop = Arc::clone(&privacy_masker);

    let task = tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else {
                break;
            };
            let vault = Arc::clone(&vault);
            let holder = Arc::clone(&holder_loop);
            let privacy = Arc::clone(&privacy_loop);
            tokio::spawn(async move {
                let io = TokioIo::new(stream);
                let svc = service_fn(move |req| {
                    let client = holder.read().expect("gateway client lock poisoned").clone();
                    let masker = privacy
                        .read()
                        .expect("gateway privacy masker lock poisoned")
                        .clone();
                    handle_request(req, Arc::clone(&vault), client, masker)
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

/// Resolves the effective privacy masker for this request.
///
/// Security invariant: when host/gateway privacy masking is enabled, child requests are
/// NOT allowed to disable or weaken it via `x-halo-privacy-mask: off` or `{"enabled": false}`.
/// The header may only opt in to masking when the gateway has no active masker.
fn resolve_request_masker(
    headers: &HeaderMap,
    gateway_masker: Option<Arc<PrivacyMasker>>,
    session_id: &str,
) -> Option<Arc<PrivacyMasker>> {
    if let Some(enforced) = gateway_masker.filter(|m| m.is_enabled()) {
        return Some(enforced);
    }

    let Some(header_val) = headers
        .get(PRIVACY_MASK_HEADER)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return None;
    };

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
            let key = format!("halo-session:{session_id}");
            return Some(Arc::new(PrivacyMasker::new(cfg, key)));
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
) -> Result<Response<GatewayBody>, hyper::Error> {
    let path = req.uri().path().to_string();
    let query = req.uri().query().map(|q| format!("?{q}")).unwrap_or_default();

    let Some((token, sub_path)) = parse_session_route_path(&path) else {
        return Ok(json_error(StatusCode::NOT_FOUND, "invalid gateway route"));
    };

    let Some(route) = vault.resolve_route(token) else {
        return Ok(json_error(
            StatusCode::UNAUTHORIZED,
            "unknown or revoked session token",
        ));
    };

    let active_masker = resolve_request_masker(req.headers(), gateway_masker, &route.session_id);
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

    // Inject the real secret exclusively on the outbound hop.
    upstream_req = upstream_req.header(route.auth_header.as_str(), route.header_value.as_str());

    let mut body_bytes = match req.into_body().collect().await {
        Ok(collected) => collected.to_bytes(),
        Err(err) => {
            return Ok(json_error(
                StatusCode::BAD_REQUEST,
                &format!("failed to read request body: {err}"),
            ));
        }
    };

    let mut restore_mappings: Option<HashMap<String, String>> = None;
    if let Some(ref masker) = active_masker {
        if !body_bytes.is_empty() && looks_like_json(req_content_type.as_deref(), &body_bytes) {
            let masked = masker.mask_json_bytes(&body_bytes);
            if masked.masked_count > 0 {
                body_bytes = Bytes::from(masked.body);
            }
            if !masked.mappings.is_empty() {
                restore_mappings = Some(masked.mappings);
            }
        }
    }

    if !body_bytes.is_empty() {
        upstream_req = upstream_req.body(body_bytes);
    }

    let upstream_resp = match upstream_req.send().await {
        Ok(resp) => resp,
        Err(err) => {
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
                                let restored = restorer.push_bytes(&chunk);
                                if restored.is_empty() {
                                    continue;
                                }
                                return Some((
                                    Ok::<Frame<Bytes>, BoxError>(Frame::data(Bytes::from(restored))),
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
            match upstream_resp.bytes().await {
                Ok(raw_resp) => {
                    let restored = if resp_content_type.contains("json") {
                        masker.restore_json_bytes(&raw_resp, Some(&mappings))
                    } else {
                        match std::str::from_utf8(&raw_resp) {
                            Ok(txt) => masker.restore_text(txt, Some(&mappings)).into_bytes(),
                            Err(_) => raw_resp.to_vec(),
                        }
                    };
                    let body = Full::new(Bytes::from(restored))
                        .map_err(|never| -> BoxError { match never {} })
                        .boxed();
                    return Ok(builder.body(body).expect("valid restored response"));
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
