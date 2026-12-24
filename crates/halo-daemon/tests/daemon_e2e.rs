#![cfg(unix)]

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, UnixStream};
use tokio::process::{Child, Command};

struct TestDaemon {
    child: Child,
    socket: PathBuf,
}

impl TestDaemon {
    async fn start(name: &str) -> Self {
        let bin = env!("CARGO_BIN_EXE_halo-daemon");
        let dir = std::env::temp_dir().join(format!("halo-e2e-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let socket = dir.join("daemon.sock");

        let mut child = Command::new(bin)
            .arg("serve")
            .arg("--socket")
            .arg(&socket)
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .expect("spawn halo-daemon");

        let stdout = child.stdout.take().unwrap();
        let mut reader = BufReader::new(stdout).lines();
        let ready_line = reader
            .next_line()
            .await
            .expect("read ready line")
            .expect("daemon exited before ready");
        let ready: Value = serde_json::from_str(&ready_line).expect("parse ready json");
        assert_eq!(ready["ready"], true);

        Self { child, socket }
    }

    async fn connect(&self) -> RpcClient {
        let stream = UnixStream::connect(&self.socket).await.expect("connect uds");
        let (r, w) = stream.into_split();
        RpcClient {
            reader: BufReader::new(r).lines(),
            writer: w,
            next_id: 1,
        }
    }
}

impl Drop for TestDaemon {
    fn drop(&mut self) {
        let _ = self.child.start_kill();
        if let Some(parent) = self.socket.parent() {
            let _ = std::fs::remove_dir_all(parent);
        }
    }
}

struct RpcClient {
    reader: tokio::io::Lines<BufReader<tokio::net::unix::OwnedReadHalf>>,
    writer: tokio::net::unix::OwnedWriteHalf,
    next_id: u64,
}

impl RpcClient {
    async fn call(&mut self, method: &str, params: Value) -> (Value, Vec<Value>) {
        let id = self.next_id;
        self.next_id += 1;
        let line = json!({ "id": id, "method": method, "params": params }).to_string();
        self.writer.write_all(line.as_bytes()).await.unwrap();
        self.writer.write_all(b"\n").await.unwrap();
        self.writer.flush().await.unwrap();

        let mut notifications = Vec::new();
        loop {
            let raw = self.reader.next_line().await.unwrap().expect("eof");
            let msg: Value = serde_json::from_str(&raw).unwrap();
            if msg.get("id").is_some() {
                assert_eq!(msg["id"], id);
                if let Some(err) = msg.get("error") {
                    panic!("RPC {method} failed: {err}");
                }
                return (msg["result"].clone(), notifications);
            }
            notifications.push(msg);
        }
    }

    async fn next_notification(&mut self) -> Value {
        let raw = self.reader.next_line().await.unwrap().expect("eof");
        serde_json::from_str(&raw).unwrap()
    }
}

#[tokio::test]
async fn zero_plaintext_vault_gateway_and_token_revocation() {
    let daemon = TestDaemon::start("vault-gw").await;

    // Spin up a tiny mock upstream HTTP server recording incoming request headers.
    let captured_auth = Arc::new(Mutex::new(String::new()));
    let captured_path = Arc::new(Mutex::new(String::new()));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let upstream_port = listener.local_addr().unwrap().port();
    let auth_clone = Arc::clone(&captured_auth);
    let path_clone = Arc::clone(&captured_path);
    let upstream_task = tokio::spawn(async move {
        if let Ok((mut sock, _)) = listener.accept().await {
            let mut buf = vec![0u8; 4096];
            let n = sock.read(&mut buf).await.unwrap_or(0);
            let req_text = String::from_utf8_lossy(&buf[..n]);
            if let Some(first_line) = req_text.lines().next() {
                *path_clone.lock().unwrap() = first_line.to_string();
            }
            for line in req_text.lines() {
                if let Some((k, v)) = line.split_once(':') {
                    if k.eq_ignore_ascii_case("x-api-key") {
                        *auth_clone.lock().unwrap() = v.trim().to_string();
                    }
                }
            }
            let body = r#"{"ok":true,"from":"mock-upstream"}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = sock.write_all(resp.as_bytes()).await;
        }
    });

    let mut client = daemon.connect().await;
    let (ping, _) = client.call("daemon.ping", json!({})).await;
    assert_eq!(ping["protocolVersion"], 1);

    // Put real secret ONLY in Rust vault (never passed to child env).
    let real_secret = "sk-ant-REAL-SECRET-NEVER-IN-CHILD-ENV";
    client
        .call(
            "vault.put",
            json!({ "secretId": "acct:claude:prod", "value": real_secret }),
        )
        .await;

    // Spawn an isolated session that:
    // 1. Verifies its own `env` does NOT contain `real_secret`
    // 2. Calls `$ANTHROPIC_BASE_URL/v1/messages` using curl or python3
    let script = r#"
if env | grep -q "REAL-SECRET"; then
  echo "LEAKED_SECRET"
  exit 9
fi
printf "TOKEN=%s\nURL=%s\n" "$ANTHROPIC_API_KEY" "$ANTHROPIC_BASE_URL"
curl -sS -H "x-api-key: $ANTHROPIC_API_KEY" "$ANTHROPIC_BASE_URL/v1/messages"
echo ""
"#;

    client
        .call(
            "session.spawn",
            json!({
                "sessionId": "sess-gw-1",
                "command": "/bin/sh",
                "args": ["-c", script],
                "cwd": "/tmp",
                "isolation": {
                    "level": "workspace",
                    "backendId": "claude",
                    "accountId": "prod",
                    "gatewayBindings": [{
                        "secretId": "acct:claude:prod",
                        "upstreamBaseUrl": format!("http://127.0.0.1:{upstream_port}"),
                        "authHeader": "x-api-key",
                        "authPrefix": "",
                        "urlEnvKey": "ANTHROPIC_BASE_URL",
                        "tokenEnvKey": "ANTHROPIC_API_KEY"
                    }]
                }
            }),
        )
        .await;

    let (attached, _) = client
        .call("session.attach", json!({ "sessionId": "sess-gw-1", "afterSeq": 0 }))
        .await;

    let mut combined = String::new();
    for c in attached["replayed"].as_array().unwrap() {
        let bytes = BASE64.decode(c["dataBase64"].as_str().unwrap()).unwrap();
        combined.push_str(&String::from_utf8_lossy(&bytes));
    }

    let mut exited = attached["session"]["status"] != "running";
    while !exited {
        let ev = client.next_notification().await;
        match ev["method"].as_str().unwrap() {
            "session.output" => {
                let bytes = BASE64
                    .decode(ev["params"]["dataBase64"].as_str().unwrap())
                    .unwrap();
                combined.push_str(&String::from_utf8_lossy(&bytes));
            }
            "session.exit" => {
                assert_eq!(ev["params"]["exitCode"], 0);
                exited = true;
            }
            _ => {}
        }
    }

    upstream_task.await.unwrap();
    assert!(!combined.contains(real_secret));
    assert!(combined.contains("sk-halo-s-"));
    assert!(combined.contains(r#""from":"mock-upstream""#));
    assert_eq!(captured_auth.lock().unwrap().as_str(), real_secret);
    assert!(captured_path.lock().unwrap().contains("/v1/messages"));

    // Extract the ephemeral URL and confirm the token is revoked immediately after session exit.
    let gw_url = combined
        .lines()
        .find_map(|l| l.strip_prefix("URL="))
        .expect("URL line present")
        .to_string();
    let revoked_resp = reqwest::get(format!("{gw_url}/v1/messages")).await.unwrap();
    assert_eq!(revoked_resp.status().as_u16(), 401);

    client.call("daemon.shutdown", json!({})).await;
}

#[tokio::test]
async fn session_survives_client_disconnect_and_replays_on_reattach() {
    let daemon = TestDaemon::start("reattach").await;

    // Client 1 spawns an interactive session that echoes lines from stdin.
    let mut client1 = daemon.connect().await;
    client1
        .call(
            "session.spawn",
            json!({
                "sessionId": "sess-live-1",
                "command": "/bin/sh",
                "args": ["-c", "echo FIRST_LINE; read line; echo SECOND:$line"],
                "cwd": "/tmp",
                "isolation": { "level": "off", "backendId": "dsh" }
            }),
        )
        .await;

    // Wait until FIRST_LINE has been emitted, then drop client1 (simulating IDE reload).
    let (att1, _) = client1
        .call("session.attach", json!({ "sessionId": "sess-live-1", "afterSeq": 0 }))
        .await;
    let mut got_first = att1["replayed"]
        .as_array()
        .unwrap()
        .iter()
        .any(|c| {
            String::from_utf8_lossy(&BASE64.decode(c["dataBase64"].as_str().unwrap()).unwrap())
                .contains("FIRST_LINE")
        });
    while !got_first {
        let ev = client1.next_notification().await;
        if ev["method"] == "session.output" {
            let txt = String::from_utf8_lossy(
                &BASE64
                    .decode(ev["params"]["dataBase64"].as_str().unwrap())
                    .unwrap(),
            )
            .to_string();
            if txt.contains("FIRST_LINE") {
                got_first = true;
            }
        }
    }
    drop(client1);

    // Client 2 (reloaded IDE host) connects, discovers the still-running session, and re-attaches!
    let mut client2 = daemon.connect().await;
    let (listed, _) = client2.call("session.list", json!({})).await;
    let sessions = listed["sessions"].as_array().unwrap();
    assert_eq!(sessions.len(), 1);
    assert_eq!(sessions[0]["sessionId"], "sess-live-1");
    assert_eq!(sessions[0]["status"], "running");

    let (att2, _) = client2
        .call("session.attach", json!({ "sessionId": "sess-live-1", "afterSeq": 0 }))
        .await;
    let mut all_text = String::new();
    for c in att2["replayed"].as_array().unwrap() {
        let bytes = BASE64.decode(c["dataBase64"].as_str().unwrap()).unwrap();
        all_text.push_str(&String::from_utf8_lossy(&bytes));
    }
    assert!(all_text.contains("FIRST_LINE"));

    // Send input from Client 2 and collect live output until exit.
    client2
        .call(
            "session.write",
            json!({
                "sessionId": "sess-live-1",
                "dataBase64": BASE64.encode("HELLO_AFTER_RELOAD\n"),
                "closeStdin": true
            }),
        )
        .await;

    loop {
        let ev = client2.next_notification().await;
        match ev["method"].as_str().unwrap() {
            "session.output" => {
                let bytes = BASE64
                    .decode(ev["params"]["dataBase64"].as_str().unwrap())
                    .unwrap();
                all_text.push_str(&String::from_utf8_lossy(&bytes));
            }
            "session.exit" => {
                assert_eq!(ev["params"]["exitCode"], 0);
                break;
            }
            _ => {}
        }
    }
    assert!(all_text.contains("SECOND:HELLO_AFTER_RELOAD"));

    client2.call("daemon.shutdown", json!({})).await;
}

#[tokio::test]
async fn kill_terminates_entire_process_tree() {
    let daemon = TestDaemon::start("kill-tree").await;
    let mut client = daemon.connect().await;

    // Spawn a shell that forks a grandchild `sleep 60` and prints the grandchild's PID.
    client
        .call(
            "session.spawn",
            json!({
                "sessionId": "sess-tree-1",
                "command": "/bin/sh",
                "args": ["-c", "sleep 60 & echo GPID=$!; wait"],
                "cwd": "/tmp",
                "isolation": { "level": "off" }
            }),
        )
        .await;

    let (att, _) = client
        .call("session.attach", json!({ "sessionId": "sess-tree-1", "afterSeq": 0 }))
        .await;
    let mut output = String::new();
    for c in att["replayed"].as_array().unwrap() {
        let bytes = BASE64.decode(c["dataBase64"].as_str().unwrap()).unwrap();
        output.push_str(&String::from_utf8_lossy(&bytes));
    }
    while !output.contains("GPID=") {
        let ev = client.next_notification().await;
        if ev["method"] == "session.output" {
            let bytes = BASE64
                .decode(ev["params"]["dataBase64"].as_str().unwrap())
                .unwrap();
            output.push_str(&String::from_utf8_lossy(&bytes));
        }
    }
    let gpid: i32 = output
        .lines()
        .find_map(|l| l.strip_prefix("GPID="))
        .unwrap()
        .trim()
        .parse()
        .unwrap();

    client
        .call("session.kill", json!({ "sessionId": "sess-tree-1", "force": true }))
        .await;

    // Wait for session exit notification.
    loop {
        let ev = client.next_notification().await;
        if ev["method"] == "session.exit" {
            break;
        }
    }

    // Verify grandchild process no longer exists (kill(gpid, 0) fails with ESRCH).
    // After SIGKILL to the process group, the kernel/init may take a few milliseconds to finish
    // tearing down and reaping the orphaned grandchild even after the direct child exits.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
    let mut rc = unsafe { libc::kill(gpid, 0) };
    while rc == 0 && std::time::Instant::now() < deadline {
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        rc = unsafe { libc::kill(gpid, 0) };
    }
    assert_eq!(rc, -1, "grandchild process {gpid} should have been reaped");

    client.call("daemon.shutdown", json!({})).await;
}

#[tokio::test]
async fn pty_survives_reconnect_and_supports_resize() {
    let daemon = TestDaemon::start("pty-live").await;
    let mut client1 = daemon.connect().await;

    client1
        .call(
            "pty.spawn",
            json!({
                "ptyId": "pty-1",
                "command": "/bin/sh",
                "args": ["-c", "echo PTY_READY; read line; stty size; echo GOT:$line"],
                "cwd": "/tmp",
                "cols": 80,
                "rows": 24
            }),
        )
        .await;

    let (att1, _) = client1
        .call("pty.attach", json!({ "ptyId": "pty-1", "afterSeq": 0 }))
        .await;
    let mut seen_ready = att1["replayed"].as_array().unwrap().iter().any(|c| {
        String::from_utf8_lossy(&BASE64.decode(c["dataBase64"].as_str().unwrap()).unwrap())
            .contains("PTY_READY")
    });
    while !seen_ready {
        let ev = client1.next_notification().await;
        if ev["method"] == "pty.output" {
            let txt = String::from_utf8_lossy(
                &BASE64
                    .decode(ev["params"]["dataBase64"].as_str().unwrap())
                    .unwrap(),
            )
            .to_string();
            if txt.contains("PTY_READY") {
                seen_ready = true;
            }
        }
    }
    drop(client1);

    // Second client reconnects, resizes PTY, writes input, and verifies replayed + live output.
    let mut client2 = daemon.connect().await;
    let (listed, _) = client2.call("pty.list", json!({})).await;
    assert_eq!(listed["ptys"].as_array().unwrap().len(), 1);

    client2
        .call("pty.resize", json!({ "ptyId": "pty-1", "cols": 110, "rows": 35 }))
        .await;

    let (att2, _) = client2
        .call("pty.attach", json!({ "ptyId": "pty-1", "afterSeq": 0 }))
        .await;
    let mut full = String::new();
    for c in att2["replayed"].as_array().unwrap() {
        let bytes = BASE64.decode(c["dataBase64"].as_str().unwrap()).unwrap();
        full.push_str(&String::from_utf8_lossy(&bytes));
    }
    assert!(full.contains("PTY_READY"));

    client2
        .call(
            "pty.write",
            json!({ "ptyId": "pty-1", "dataBase64": BASE64.encode("FROM_REATTACH\n") }),
        )
        .await;

    loop {
        let ev = client2.next_notification().await;
        match ev["method"].as_str().unwrap() {
            "pty.output" => {
                let bytes = BASE64
                    .decode(ev["params"]["dataBase64"].as_str().unwrap())
                    .unwrap();
                full.push_str(&String::from_utf8_lossy(&bytes));
            }
            "pty.exit" => break,
            _ => {}
        }
    }

    assert!(full.contains("35 110"), "expected resized stty size 35 110, got: {full}");
    assert!(full.contains("GOT:FROM_REATTACH"), "got: {full}");

    client2.call("daemon.shutdown", json!({})).await;
}
