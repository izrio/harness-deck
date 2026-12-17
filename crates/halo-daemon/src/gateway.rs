use bytes::Bytes;
use futures_util::TryStreamExt;
use halo_vault::SecretVault;
use http_body_util::{BodyExt, Full, StreamBody};
use hyper::body::{Frame, Incoming};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{Method, Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use std::sync::{Arc, RwLock};
use tokio::net::TcpListener;
use tokio::task::JoinHandle;

type BoxError = Box<dyn std::error::Error + Send + Sync>;
type GatewayBody = http_body_util::combinators::BoxBody<Bytes, BoxError>;

pub struct RunningGateway {
    pub origin: String,
    pub client_holder: Arc<RwLock<reqwest::Client>>,
    pub task: JoinHandle<()>,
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
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    let origin = format!("http://127.0.0.1:{}", addr.port());

    let client_holder = Arc::new(RwLock::new(build_http_client(None)?));
    let holder_loop = Arc::clone(&client_holder);

    let task = tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else {
                break;
            };
            let vault = Arc::clone(&vault);
            let holder = Arc::clone(&holder_loop);
            tokio::spawn(async move {
                let io = TokioIo::new(stream);
                let svc = service_fn(move |req| {
                    let client = holder.read().expect("gateway client lock poisoned").clone();
                    handle_request(req, Arc::clone(&vault), client)
                });
                let _ = http1::Builder::new().serve_connection(io, svc).await;
            });
        }
    });

    Ok(RunningGateway {
        origin,
        client_holder,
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

async fn handle_request(
    req: Request<Incoming>,
    vault: Arc<SecretVault>,
    client: reqwest::Client,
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

    // Copy client headers except hop-by-hop and auth headers (which gateway replaces).
    for (name, value) in req.headers() {
        let lower = name.as_str().to_ascii_lowercase();
        if HOP_BY_HOP.contains(&lower.as_str())
            || lower == "authorization"
            || lower == "x-api-key"
            || lower == route.auth_header.to_ascii_lowercase()
        {
            continue;
        }
        if let Ok(val_str) = value.to_str() {
            upstream_req = upstream_req.header(name.as_str(), val_str);
        }
    }

    // Inject the real secret exclusively on the outbound hop.
    upstream_req = upstream_req.header(route.auth_header.as_str(), route.header_value.as_str());

    let body_bytes = match req.into_body().collect().await {
        Ok(collected) => collected.to_bytes(),
        Err(err) => {
            return Ok(json_error(
                StatusCode::BAD_REQUEST,
                &format!("failed to read request body: {err}"),
            ));
        }
    };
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

    let stream = upstream_resp
        .bytes_stream()
        .map_ok(Frame::data)
        .map_err(|e| -> BoxError { Box::new(e) });
    let body = StreamBody::new(stream).boxed();

    Ok(builder.body(body).expect("valid upstream response"))
}
