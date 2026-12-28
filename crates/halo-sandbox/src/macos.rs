use crate::{build_child_env, SandboxError, SandboxSpawnRequest, SpawnedProcess};
use halo_protocol::{IsolationLevel, IsolationReport, PlatformCapabilities};
use std::collections::BTreeSet;
use std::fs;
use std::path::Path;
use std::process::Stdio;
use tokio::process::Command;

pub fn detect_capabilities() -> PlatformCapabilities {
    PlatformCapabilities {
        os: std::env::consts::OS.to_string(),
        arch: std::env::consts::ARCH.to_string(),
        user_mount_ns: false,
        landlock: false,
        seatbelt: Path::new("/usr/bin/sandbox-exec").exists(),
        job_object: false,
        process_group_kill: true,
    }
}

fn escape_sbpl(path: &str) -> String {
    path.replace('\\', "\\\\").replace('"', "\\\"")
}

fn push_path_with_canonical(set: &mut BTreeSet<String>, raw: &str) {
    if raw.is_empty() {
        return;
    }
    set.insert(raw.to_string());
    if let Ok(canon) = fs::canonicalize(raw) {
        set.insert(canon.to_string_lossy().into_owned());
    }
}

fn build_seatbelt_profile(req: &SandboxSpawnRequest) -> String {
    let mut lines = vec![
        "(version 1)".to_string(),
        "(allow default)".to_string(),
        "(deny file-write*)".to_string(),
        "(allow file-write* (subpath \"/dev\"))".to_string(),
    ];

    // Restrict shared temp directory writes in `strict` mode (matching Linux Landlock).
    if req.isolation.level == IsolationLevel::Workspace {
        lines.push(
            "(allow file-write* (subpath \"/tmp\") (subpath \"/private/tmp\") (subpath \"/var/folders\") (subpath \"/private/var/folders\"))"
                .to_string(),
        );
    }

    let mut writable = BTreeSet::new();
    if let Some(ws) = &req.isolation.workspace_dir {
        push_path_with_canonical(&mut writable, ws);
    } else {
        push_path_with_canonical(&mut writable, &req.cwd.to_string_lossy());
    }
    if let Some(cfg) = &req.isolation.config_dir {
        push_path_with_canonical(&mut writable, cfg);
    }
    if let Some(tmp) = &req.isolation.temp_dir {
        push_path_with_canonical(&mut writable, tmp);
    }
    for p in &req.isolation.writable_paths {
        push_path_with_canonical(&mut writable, p);
    }

    for dir in writable {
        lines.push(format!("(allow file-write* (subpath \"{}\"))", escape_sbpl(&dir)));
    }

    let mut denied = BTreeSet::new();
    for deny in &req.isolation.deny_read_paths {
        push_path_with_canonical(&mut denied, deny);
    }
    for deny in denied {
        let escaped = escape_sbpl(&deny);
        lines.push(format!("(deny file-read* (subpath \"{escaped}\"))"));
        lines.push(format!("(deny file-write* (subpath \"{escaped}\"))"));
    }
    lines.join("\n")
}

pub fn spawn_isolated(req: SandboxSpawnRequest) -> Result<SpawnedProcess, SandboxError> {
    let env = build_child_env(&req.env, &req.isolation.strip_env_keys);
    let use_seatbelt = req.isolation.level != IsolationLevel::Off
        && Path::new("/usr/bin/sandbox-exec").exists();

    let mut cmd = if use_seatbelt {
        let profile = build_seatbelt_profile(&req);
        let mut c = Command::new("/usr/bin/sandbox-exec");
        c.arg("-p")
            .arg(profile)
            .arg("--")
            .arg(&req.command)
            .args(&req.args);
        c
    } else {
        let mut c = Command::new(&req.command);
        c.args(&req.args);
        c
    };

    cmd.current_dir(&req.cwd)
        .env_clear()
        .envs(&env)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    unsafe {
        cmd.pre_exec(|| {
            if libc::setpgid(0, 0) != 0 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }

    let child = cmd.spawn()?;
    let pid = child.id().unwrap_or(0);

    Ok(SpawnedProcess {
        child,
        pid,
        report: IsolationReport {
            level: req.isolation.level,
            mount_ns_applied: false,
            landlock_applied: false,
            seatbelt_applied: use_seatbelt,
            job_object_applied: false,
            bind_mount_count: 0,
            masked_path_count: if use_seatbelt {
                req.isolation.deny_read_paths.len()
            } else {
                0
            },
            gateway_route_count: req.isolation.gateway_bindings.len(),
        },
        cleanup: crate::CleanupGuard(Vec::new()),
    })
}

pub fn kill_process_tree(pid: u32, force: bool) -> std::io::Result<()> {
    if pid == 0 {
        return Ok(());
    }
    let sig = if force { libc::SIGKILL } else { libc::SIGTERM };
    let rc = unsafe { libc::kill(-(pid as libc::pid_t), sig) };
    if rc != 0 {
        let err = std::io::Error::last_os_error();
        if err.raw_os_error() != Some(libc::ESRCH) {
            return Err(err);
        }
    }
    Ok(())
}
