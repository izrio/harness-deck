use crate::{build_child_env, SandboxError, SandboxSpawnRequest, SpawnedProcess};
use halo_protocol::{IsolationLevel, IsolationReport, PlatformCapabilities};
use std::collections::BTreeSet;
use std::ffi::CString;
use std::fs;
use std::io::Read;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::OnceLock;
use tokio::process::Command;

const LANDLOCK_CREATE_RULESET_VERSION: u32 = 1 << 0;
const LANDLOCK_RULE_PATH_BENEATH: u32 = 1;

const LL_EXECUTE: u64 = 1 << 0;
const LL_WRITE_FILE: u64 = 1 << 1;
const LL_READ_FILE: u64 = 1 << 2;
const LL_READ_DIR: u64 = 1 << 3;
const LL_REMOVE_DIR: u64 = 1 << 4;
const LL_REMOVE_FILE: u64 = 1 << 5;
const LL_MAKE_CHAR: u64 = 1 << 6;
const LL_MAKE_DIR: u64 = 1 << 7;
const LL_MAKE_REG: u64 = 1 << 8;
const LL_MAKE_SOCK: u64 = 1 << 9;
const LL_MAKE_FIFO: u64 = 1 << 10;
const LL_MAKE_BLOCK: u64 = 1 << 11;
const LL_MAKE_SYM: u64 = 1 << 12;
const LL_REFER: u64 = 1 << 13; // ABI >= 2
const LL_TRUNCATE: u64 = 1 << 14; // ABI >= 3

const LL_READ_EXEC_DIR: u64 = LL_EXECUTE | LL_READ_FILE | LL_READ_DIR;
const LL_FILE_ONLY_MASK: u64 = LL_EXECUTE | LL_WRITE_FILE | LL_READ_FILE | LL_TRUNCATE;

#[repr(C)]
struct LandlockRulesetAttr {
    handled_access_fs: u64,
}

#[repr(C, packed)]
struct LandlockPathBeneathAttr {
    allowed_access: u64,
    parent_fd: i32,
}

static MASK_DIR_COUNTER: AtomicU64 = AtomicU64::new(1);
static USER_MOUNT_NS_OK: OnceLock<bool> = OnceLock::new();

#[derive(Clone)]
struct PreparedMount {
    source: CString,
    target: CString,
    read_only: bool,
    remount_flags: libc::c_ulong,
}

pub fn detect_capabilities() -> PlatformCapabilities {
    PlatformCapabilities {
        os: std::env::consts::OS.to_string(),
        arch: std::env::consts::ARCH.to_string(),
        user_mount_ns: probe_user_mount_ns(),
        landlock: probe_landlock_abi().is_some(),
        seatbelt: false,
        job_object: false,
        process_group_kill: true,
    }
}

fn probe_landlock_abi() -> Option<i32> {
    // SAFETY: Read-only kernel probe; passes NULL ruleset attr with VERSION flag.
    let rc = unsafe {
        libc::syscall(
            libc::SYS_landlock_create_ruleset,
            std::ptr::null::<libc::c_void>(),
            0usize,
            LANDLOCK_CREATE_RULESET_VERSION,
        )
    };
    if rc >= 1 {
        Some(rc as i32)
    } else {
        None
    }
}

fn landlock_handled_fs_for_abi(abi: i32) -> u64 {
    let mut handled = LL_EXECUTE
        | LL_WRITE_FILE
        | LL_READ_FILE
        | LL_READ_DIR
        | LL_REMOVE_DIR
        | LL_REMOVE_FILE
        | LL_MAKE_CHAR
        | LL_MAKE_DIR
        | LL_MAKE_REG
        | LL_MAKE_SOCK
        | LL_MAKE_FIFO
        | LL_MAKE_BLOCK
        | LL_MAKE_SYM;
    if abi >= 2 {
        handled |= LL_REFER;
    }
    if abi >= 3 {
        handled |= LL_TRUNCATE;
    }
    handled
}

fn add_landlock_path_rule(ruleset_fd: i32, path: &Path, access: u64) {
    let Ok(meta) = fs::metadata(path) else {
        return;
    };
    let Ok(cpath) = CString::new(path.as_os_str().as_bytes()) else {
        return;
    };
    let fd = unsafe { libc::open(cpath.as_ptr(), libc::O_PATH | libc::O_CLOEXEC) };
    if fd < 0 {
        return;
    }
    let effective_access = if meta.is_dir() {
        access
    } else {
        access & LL_FILE_ONLY_MASK
    };
    if effective_access != 0 {
        let attr = LandlockPathBeneathAttr {
            allowed_access: effective_access,
            parent_fd: fd,
        };
        let _ = unsafe {
            libc::syscall(
                libc::SYS_landlock_add_rule,
                ruleset_fd,
                LANDLOCK_RULE_PATH_BENEATH,
                &attr as *const LandlockPathBeneathAttr,
                0u32,
            )
        };
    }
    unsafe {
        libc::close(fd);
    }
}

/// Build a Landlock ruleset FD in the parent process (does NOT restrict the parent).
///
/// Grants read+exec across `/` (sensitive paths are masked by mount-ns) and restricts
/// all filesystem writes strictly to workspace, config, temp, writable_paths, /dev devices,
/// and writable bind-mount sources.
fn prepare_landlock_ruleset(req: &SandboxSpawnRequest) -> Option<i32> {
    if req.isolation.level == IsolationLevel::Off {
        return None;
    }
    let abi = probe_landlock_abi()?;
    let handled_fs = landlock_handled_fs_for_abi(abi);
    let attr = LandlockRulesetAttr {
        handled_access_fs: handled_fs,
    };
    let ruleset_fd = unsafe {
        libc::syscall(
            libc::SYS_landlock_create_ruleset,
            &attr as *const LandlockRulesetAttr,
            std::mem::size_of::<LandlockRulesetAttr>(),
            0u32,
        )
    } as i32;
    if ruleset_fd < 0 {
        return None;
    }
    // SAFETY: `ruleset_fd` is a freshly created FD owned by this process; FD_CLOEXEC
    // prevents concurrent spawns on other threads from inheriting the ruleset FD.
    unsafe {
        if libc::fcntl(ruleset_fd, libc::F_SETFD, libc::FD_CLOEXEC) == -1 {
            libc::close(ruleset_fd);
            return None;
        }
    }

    // Allow read & execute globally (deny_read_paths are enforced via mount-ns masking).
    add_landlock_path_rule(ruleset_fd, Path::new("/"), LL_READ_EXEC_DIR & handled_fs);

    // Collect explicit writable roots.
    let mut writable_roots: BTreeSet<PathBuf> = BTreeSet::new();
    if let Some(ws) = &req.isolation.workspace_dir {
        writable_roots.insert(PathBuf::from(ws));
    } else {
        writable_roots.insert(req.cwd.clone());
    }
    if let Some(cfg) = &req.isolation.config_dir {
        writable_roots.insert(PathBuf::from(cfg));
    }
    if let Some(tmp) = &req.isolation.temp_dir {
        writable_roots.insert(PathBuf::from(tmp));
    }
    for p in &req.isolation.writable_paths {
        writable_roots.insert(PathBuf::from(p));
    }
    for bm in &req.isolation.bind_mounts {
        if !bm.read_only {
            writable_roots.insert(PathBuf::from(&bm.source));
            writable_roots.insert(PathBuf::from(&bm.target));
        }
    }

    // Essential pseudo-devices needed by Node/Python/shells.
    for dev in ["/dev/null", "/dev/zero", "/dev/tty", "/dev/ptmx", "/dev/pts", "/dev/shm"] {
        writable_roots.insert(PathBuf::from(dev));
    }

    // In `workspace` mode, keep `/tmp` writable unless user opted into `strict` mode.
    if req.isolation.level == IsolationLevel::Workspace {
        writable_roots.insert(PathBuf::from("/tmp"));
    }

    for root in writable_roots {
        add_landlock_path_rule(ruleset_fd, &root, handled_fs);
    }

    Some(ruleset_fd)
}

fn probe_user_mount_ns() -> bool {
    *USER_MOUNT_NS_OK.get_or_init(probe_user_mount_ns_uncached)
}

fn probe_user_mount_ns_uncached() -> bool {
    let uid = unsafe { libc::geteuid() };
    let gid = unsafe { libc::getegid() };
    let uid_map_buf = format!("{uid} {uid} 1\n").into_bytes();
    let gid_map_buf = format!("{gid} {gid} 1\n").into_bytes();
    let root_c = CString::new("/").expect("valid cstr");

    // SAFETY: Pre-allocated buffers before fork; child executes only async-signal-safe syscalls
    // and verifies the full user-ns + uid/gid map + mount sequence (Ubuntu 24.04 AppArmor allows
    // `unshare(CLONE_NEWUSER | CLONE_NEWNS)` to succeed but denies subsequent `mount()` with EACCES/EPERM).
    let pid = unsafe { libc::fork() };
    if pid < 0 {
        return false;
    }
    if pid == 0 {
        unsafe {
            if libc::unshare(libc::CLONE_NEWUSER | libc::CLONE_NEWNS) != 0 {
                libc::_exit(1);
            }
            if write_proc_file(b"/proc/self/setgroups\0", b"deny").is_err() {
                libc::_exit(2);
            }
            if write_proc_file(b"/proc/self/uid_map\0", &uid_map_buf).is_err() {
                libc::_exit(3);
            }
            if write_proc_file(b"/proc/self/gid_map\0", &gid_map_buf).is_err() {
                libc::_exit(4);
            }
            if libc::mount(
                std::ptr::null(),
                root_c.as_ptr(),
                std::ptr::null(),
                libc::MS_REC | libc::MS_PRIVATE,
                std::ptr::null(),
            ) != 0
            {
                libc::_exit(5);
            }
            libc::_exit(0);
        }
    }
    let mut status: libc::c_int = 0;
    loop {
        let w = unsafe { libc::waitpid(pid, &mut status, 0) };
        if w < 0 {
            let err = std::io::Error::last_os_error();
            if err.raw_os_error() == Some(libc::EINTR) {
                continue;
            }
            return false;
        }
        break;
    }
    libc::WIFEXITED(status) && libc::WEXITSTATUS(status) == 0
}

fn path_to_cstring(path: &Path) -> Result<CString, SandboxError> {
    CString::new(path.as_os_str().as_bytes())
        .map_err(|_| SandboxError::InvalidPath(path.display().to_string()))
}

fn read_vfs_mount_flags(path: &CString) -> libc::c_ulong {
    let mut st: libc::statvfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statvfs(path.as_ptr(), &mut st) } != 0 {
        return 0;
    }
    let mut flags: libc::c_ulong = 0;
    if (st.f_flag & libc::ST_NOSUID) != 0 {
        flags |= libc::MS_NOSUID;
    }
    if (st.f_flag & libc::ST_NODEV) != 0 {
        flags |= libc::MS_NODEV;
    }
    if (st.f_flag & libc::ST_NOEXEC) != 0 {
        flags |= libc::MS_NOEXEC;
    }
    if (st.f_flag & libc::ST_NOATIME) != 0 {
        flags |= libc::MS_NOATIME;
    }
    if (st.f_flag & libc::ST_NODIRATIME) != 0 {
        flags |= libc::MS_NODIRATIME;
    }
    // musl `libc` omits `ST_RELATIME` even though Linux `statvfs.f_flag` always uses 4096 (0x1000).
    const LINUX_ST_RELATIME: libc::c_ulong = 4096;
    if (st.f_flag & LINUX_ST_RELATIME) != 0 {
        flags |= libc::MS_RELATIME;
    }
    flags
}

fn prepare_private_mask_root() -> Result<PathBuf, SandboxError> {
    let euid = unsafe { libc::geteuid() };
    let root = PathBuf::from(format!("/tmp/halo-sandbox-uid-{euid}"));
    // Create atomically with mode 0700 so concurrent spawns never observe a transient 0755 dir.
    match fs::DirBuilder::new().mode(0o700).create(&root) {
        Ok(()) => {}
        Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
            let meta = fs::symlink_metadata(&root).map_err(|source| SandboxError::PreparePath {
                path: root.display().to_string(),
                source,
            })?;
            if !meta.file_type().is_dir()
                || meta.uid() != euid
                || meta.permissions().mode() & 0o777 != 0o700
            {
                return Err(SandboxError::PreparePath {
                    path: root.display().to_string(),
                    source: std::io::Error::new(
                        std::io::ErrorKind::PermissionDenied,
                        "insecure per-uid sandbox temp dir",
                    ),
                });
            }
        }
        Err(source) => {
            return Err(SandboxError::PreparePath {
                path: root.display().to_string(),
                source,
            })
        }
    }
    Ok(root)
}

fn random_mask_name() -> Result<String, SandboxError> {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut bytes = [0u8; 12];
    let mut urandom =
        fs::File::open("/dev/urandom").map_err(|source| SandboxError::PreparePath {
            path: "/dev/urandom".into(),
            source,
        })?;
    urandom
        .read_exact(&mut bytes)
        .map_err(|source| SandboxError::PreparePath {
            path: "/dev/urandom".into(),
            source,
        })?;
    let mut suffix = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        suffix.push(HEX[(b >> 4) as usize] as char);
        suffix.push(HEX[(b & 0x0f) as usize] as char);
    }
    let seq = MASK_DIR_COUNTER.fetch_add(1, Ordering::Relaxed);
    Ok(format!("halo-mask-{}-{seq}-{suffix}", std::process::id()))
}

fn create_empty_mask_dir() -> Result<PathBuf, SandboxError> {
    let root = prepare_private_mask_root()?;
    let dir = root.join(random_mask_name()?);
    // `create_dir` fails if the path already exists: never reuse an attacker-precreated dir.
    fs::create_dir(&dir).map_err(|source| SandboxError::PreparePath {
        path: dir.display().to_string(),
        source,
    })?;
    fs::set_permissions(&dir, fs::Permissions::from_mode(0o500)).map_err(|source| {
        SandboxError::PreparePath {
            path: dir.display().to_string(),
            source,
        }
    })?;
    Ok(dir)
}

fn ensure_mount_target(source: &Path, target: &Path) -> Result<(), SandboxError> {
    if target.exists() {
        return Ok(());
    }
    let meta = fs::metadata(source).map_err(|source_err| SandboxError::PreparePath {
        path: source.display().to_string(),
        source: source_err,
    })?;
    if meta.is_dir() {
        fs::create_dir_all(target).map_err(|source_err| SandboxError::PreparePath {
            path: target.display().to_string(),
            source: source_err,
        })?;
    } else {
        use std::os::unix::fs::OpenOptionsExt;
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent).map_err(|source_err| SandboxError::PreparePath {
                path: parent.display().to_string(),
                source: source_err,
            })?;
        }
        let file = fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(target)
            .map_err(|source_err| SandboxError::PreparePath {
                path: target.display().to_string(),
                source: source_err,
            })?;
        drop(file);
        fs::set_permissions(target, fs::Permissions::from_mode(0o600)).map_err(|source_err| {
            SandboxError::PreparePath {
                path: target.display().to_string(),
                source: source_err,
            }
        })?;
    }
    Ok(())
}

/// Async-signal-safe write of a pre-formatted buffer to a `/proc/self/*` file.
unsafe fn write_proc_file(path: &[u8], content: &[u8]) -> Result<(), i32> {
    let fd = libc::open(path.as_ptr() as *const libc::c_char, libc::O_WRONLY);
    if fd < 0 {
        return Err(std::io::Error::last_os_error().raw_os_error().unwrap_or(libc::EIO));
    }
    let written = libc::write(fd, content.as_ptr() as *const libc::c_void, content.len());
    let write_err = if written < 0 {
        Some(std::io::Error::last_os_error().raw_os_error().unwrap_or(libc::EIO))
    } else {
        None
    };
    libc::close(fd);
    if let Some(err) = write_err {
        return Err(err);
    }
    Ok(())
}

pub fn spawn_isolated(req: SandboxSpawnRequest) -> Result<SpawnedProcess, SandboxError> {
    let mut prepared_mounts: Vec<PreparedMount> = Vec::new();
    let mut cleanup = crate::CleanupGuard(Vec::new());

    let can_mount_ns = (!req.isolation.bind_mounts.is_empty()
        || !req.isolation.deny_read_paths.is_empty())
        && probe_user_mount_ns();

    let mut bind_mount_count = 0usize;
    let mut masked_path_count = 0usize;

    if can_mount_ns {
        for spec in &req.isolation.bind_mounts {
            let source_path = PathBuf::from(&spec.source);
            let target_path = PathBuf::from(&spec.target);
            ensure_mount_target(&source_path, &target_path)?;
            let source_c = path_to_cstring(&source_path)?;
            let target_c = path_to_cstring(&target_path)?;
            let remount_flags = read_vfs_mount_flags(&source_c);
            prepared_mounts.push(PreparedMount {
                source: source_c,
                target: target_c,
                read_only: spec.read_only,
                remount_flags,
            });
            bind_mount_count += 1;
        }

        let mut empty_mask_dir: Option<CString> = None;
        let dev_null = CString::new("/dev/null").expect("valid cstr");

        for deny in &req.isolation.deny_read_paths {
            let target_path = PathBuf::from(deny);
            let Ok(meta) = fs::metadata(&target_path) else {
                continue;
            };
            let target_c = path_to_cstring(&target_path)?;
            if meta.is_dir() {
                let mask_src = match &empty_mask_dir {
                    Some(existing) => existing.clone(),
                    None => {
                        let created = create_empty_mask_dir()?;
                        let c = path_to_cstring(&created)?;
                        cleanup.0.push(created);
                        empty_mask_dir = Some(c.clone());
                        c
                    }
                };
                let remount_flags = read_vfs_mount_flags(&mask_src);
                prepared_mounts.push(PreparedMount {
                    source: mask_src,
                    target: target_c,
                    read_only: true,
                    remount_flags,
                });
                masked_path_count += 1;
            } else {
                let remount_flags = read_vfs_mount_flags(&dev_null);
                prepared_mounts.push(PreparedMount {
                    source: dev_null.clone(),
                    target: target_c,
                    read_only: true,
                    remount_flags,
                });
                masked_path_count += 1;
            }
        }
    }

    let use_mount_ns = can_mount_ns && !prepared_mounts.is_empty();
    let landlock_fd = prepare_landlock_ruleset(&req);
    let landlock_applied = landlock_fd.is_some();

    let uid = unsafe { libc::geteuid() };
    let gid = unsafe { libc::getegid() };
    let uid_map_buf = format!("{uid} {uid} 1\n").into_bytes();
    let gid_map_buf = format!("{gid} {gid} 1\n").into_bytes();

    let env = build_child_env(&req.env, &req.isolation.strip_env_keys);

    let mut cmd = Command::new(&req.command);
    cmd.args(&req.args)
        .current_dir(&req.cwd)
        .env_clear()
        .envs(&env)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    // Pre-allocate static C strings outside `pre_exec` to keep `pre_exec` async-signal-safe.
    let root_c = CString::new("/").expect("valid cstr");

    // SAFETY: Only async-signal-safe libc syscalls are executed inside `pre_exec`.
    unsafe {
        cmd.pre_exec(move || {
            // Put child in its own process group so `kill_process_tree(-pid)` reaps all descendants.
            if libc::setpgid(0, 0) != 0 {
                return Err(std::io::Error::last_os_error());
            }
            // If halo-daemon itself dies unexpectedly, clean up supervised child automatically.
            let _ = libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL);

            // Step 1: Apply mount namespace before locking down privileges with Landlock.
            if use_mount_ns {
                if libc::unshare(libc::CLONE_NEWUSER | libc::CLONE_NEWNS) != 0 {
                    return Err(std::io::Error::last_os_error());
                }
                if let Err(code) = write_proc_file(b"/proc/self/setgroups\0", b"deny") {
                    return Err(std::io::Error::from_raw_os_error(code));
                }
                if let Err(code) = write_proc_file(b"/proc/self/uid_map\0", &uid_map_buf) {
                    return Err(std::io::Error::from_raw_os_error(code));
                }
                if let Err(code) = write_proc_file(b"/proc/self/gid_map\0", &gid_map_buf) {
                    return Err(std::io::Error::from_raw_os_error(code));
                }

                if libc::mount(
                    std::ptr::null(),
                    root_c.as_ptr(),
                    std::ptr::null(),
                    libc::MS_REC | libc::MS_PRIVATE,
                    std::ptr::null(),
                ) != 0
                {
                    return Err(std::io::Error::last_os_error());
                }

                for m in &prepared_mounts {
                    if libc::mount(
                        m.source.as_ptr(),
                        m.target.as_ptr(),
                        std::ptr::null(),
                        libc::MS_BIND,
                        std::ptr::null(),
                    ) != 0
                    {
                        return Err(std::io::Error::last_os_error());
                    }
                    if m.read_only
                        && libc::mount(
                            std::ptr::null(),
                            m.target.as_ptr(),
                            std::ptr::null(),
                            libc::MS_BIND | libc::MS_REMOUNT | libc::MS_RDONLY | m.remount_flags,
                            std::ptr::null(),
                        ) != 0
                    {
                        return Err(std::io::Error::last_os_error());
                    }
                }
            }

            // Step 2: Enforce kernel Landlock write allowlist.
            if let Some(fd) = landlock_fd {
                if libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0 {
                    let err = std::io::Error::last_os_error();
                    libc::close(fd);
                    return Err(err);
                }
                let rc = libc::syscall(libc::SYS_landlock_restrict_self, fd, 0u32);
                libc::close(fd);
                if rc != 0 {
                    return Err(std::io::Error::last_os_error());
                }
            }

            Ok(())
        });
    }

    let spawn_res = cmd.spawn();
    if let Some(fd) = landlock_fd {
        unsafe {
            libc::close(fd);
        }
    }
    let child = spawn_res?;
    let pid = child.id().unwrap_or(0);

    let report = IsolationReport {
        level: req.isolation.level,
        mount_ns_applied: use_mount_ns,
        landlock_applied,
        seatbelt_applied: false,
        job_object_applied: false,
        bind_mount_count,
        masked_path_count,
        gateway_route_count: req.isolation.gateway_bindings.len(),
    };

    Ok(SpawnedProcess {
        child,
        pid,
        report,
        cleanup,
    })
}

pub fn kill_process_tree(pid: u32, force: bool) -> std::io::Result<()> {
    if pid == 0 {
        return Ok(());
    }
    let sig = if force { libc::SIGKILL } else { libc::SIGTERM };
    // Negative PID signals the entire process group headed by `pid`.
    let rc = unsafe { libc::kill(-(pid as libc::pid_t), sig) };
    if rc != 0 {
        let err = std::io::Error::last_os_error();
        if err.raw_os_error() != Some(libc::ESRCH) {
            return Err(err);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use halo_protocol::{BindMountSpec, SessionIsolationSpec};
    use std::collections::BTreeMap;

    #[tokio::test]
    async fn concurrent_sessions_see_distinct_credentials_at_same_hardcoded_path() {
        if !probe_user_mount_ns() {
            return;
        }
        let base = std::env::temp_dir().join(format!("halo-sandbox-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&base).unwrap();

        let shared_target = base.join("antigravity-oauth-token");
        let acct_a_file = base.join("acct-a.token");
        let acct_b_file = base.join("acct-b.token");
        let secret_other_dir = base.join("other-account-dir");
        fs::create_dir_all(&secret_other_dir).unwrap();

        fs::write(&shared_target, "HOST-ORIGINAL-TOKEN").unwrap();
        fs::write(&acct_a_file, "ACCOUNT-ALPHA-TOKEN").unwrap();
        fs::write(&acct_b_file, "ACCOUNT-BETA-TOKEN").unwrap();
        fs::write(secret_other_dir.join("secret.txt"), "MUST-NOT-LEAK").unwrap();

        let spawn_reader = |src: &Path, deny_dir: &Path| {
            let script = format!(
                "cat {:?}; echo '|'; ls -A {:?}",
                shared_target.display(),
                deny_dir.display()
            );
            spawn_isolated(SandboxSpawnRequest {
                command: "/bin/sh".into(),
                args: vec!["-c".into(), script],
                cwd: base.clone(),
                env: BTreeMap::new(),
                isolation: SessionIsolationSpec {
                    level: IsolationLevel::Workspace,
                    workspace_dir: Some(base.display().to_string()),
                    bind_mounts: vec![BindMountSpec {
                        source: src.display().to_string(),
                        target: shared_target.display().to_string(),
                        read_only: true,
                    }],
                    deny_read_paths: vec![deny_dir.display().to_string()],
                    ..Default::default()
                },
                windows_verbatim_arguments: false,
            })
            .unwrap()
        };

        let proc_a = spawn_reader(&acct_a_file, &secret_other_dir);
        let proc_b = spawn_reader(&acct_b_file, &secret_other_dir);

        assert!(proc_a.report.mount_ns_applied);
        assert!(proc_b.report.mount_ns_applied);
        assert_eq!(proc_a.report.bind_mount_count, 1);
        assert_eq!(proc_a.report.masked_path_count, 1);

        let out_a = proc_a.child.wait_with_output().await.unwrap();
        let out_b = proc_b.child.wait_with_output().await.unwrap();

        let text_a = String::from_utf8_lossy(&out_a.stdout);
        let text_b = String::from_utf8_lossy(&out_b.stdout);

        assert_eq!(text_a.trim(), "ACCOUNT-ALPHA-TOKEN|");
        assert_eq!(text_b.trim(), "ACCOUNT-BETA-TOKEN|");

        // Host original file and masked directory must remain completely untouched.
        assert_eq!(fs::read_to_string(&shared_target).unwrap(), "HOST-ORIGINAL-TOKEN");
        assert_eq!(
            fs::read_to_string(secret_other_dir.join("secret.txt")).unwrap(),
            "MUST-NOT-LEAK"
        );

        let _ = fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn landlock_allows_workspace_writes_and_blocks_outside_writes() {
        if probe_landlock_abi().is_none() {
            return;
        }
        // Use a directory under user's HOME (outside /tmp) so `/tmp` allowlist doesn't overlap.
        let home = std::env::var_os("HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("/var/tmp"));
        let root = home.join(format!(".halo-landlock-test-{}", std::process::id()));
        let workspace = root.join("workspace");
        let outside = root.join("outside");
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&workspace).unwrap();
        fs::create_dir_all(&outside).unwrap();

        let inside_file = workspace.join("allowed.txt");
        let outside_file = outside.join("forbidden.txt");

        let script = format!(
            "echo ok > {:?} && echo INSIDE_OK; (echo nope > {:?} 2>/dev/null && echo OUTSIDE_LEAK || echo OUTSIDE_BLOCKED)",
            inside_file.display(),
            outside_file.display()
        );

        let proc = spawn_isolated(SandboxSpawnRequest {
            command: "/bin/sh".into(),
            args: vec!["-c".into(), script],
            cwd: workspace.clone(),
            env: BTreeMap::new(),
            isolation: SessionIsolationSpec {
                level: IsolationLevel::Strict,
                workspace_dir: Some(workspace.display().to_string()),
                ..Default::default()
            },
            windows_verbatim_arguments: false,
        })
        .unwrap();

        assert!(proc.report.landlock_applied);
        let out = proc.child.wait_with_output().await.unwrap();
        let stdout = String::from_utf8_lossy(&out.stdout);

        assert!(stdout.contains("INSIDE_OK"), "stdout was: {stdout}");
        assert!(stdout.contains("OUTSIDE_BLOCKED"), "stdout was: {stdout}");
        assert!(!stdout.contains("OUTSIDE_LEAK"), "stdout was: {stdout}");
        assert!(inside_file.exists());
        assert!(!outside_file.exists());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn ensure_mount_target_creates_placeholder_file_with_0600_mode() {
        let base = std::env::temp_dir().join(format!("halo-mount-target-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&base).unwrap();

        let source = base.join("source.token");
        let target = base.join("nested").join("target.token");
        fs::write(&source, "secret").unwrap();

        ensure_mount_target(&source, &target).unwrap();
        let mode = fs::metadata(&target).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);

        let _ = fs::remove_dir_all(&base);
    }
}
