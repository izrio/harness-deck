use crate::{build_child_env, SandboxError, SandboxSpawnRequest, SpawnedProcess};
use halo_protocol::{IsolationReport, PlatformCapabilities};
use std::os::windows::io::AsRawHandle;
use std::os::windows::process::CommandExt as _;
use std::process::Stdio;
use tokio::process::Command;
use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
    SetInformationJobObject, TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;

pub struct JobHandle(HANDLE);

// SAFETY: Win32 Job Object handles are kernel handles safe to send across threads.
unsafe impl Send for JobHandle {}
unsafe impl Sync for JobHandle {}

impl JobHandle {
    pub fn terminate(&self) {
        unsafe {
            let _ = TerminateJobObject(self.0, 1);
        }
    }
}

impl Drop for JobHandle {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                let _ = CloseHandle(self.0);
            }
        }
    }
}

pub fn detect_capabilities() -> PlatformCapabilities {
    PlatformCapabilities {
        os: std::env::consts::OS.to_string(),
        arch: std::env::consts::ARCH.to_string(),
        user_mount_ns: false,
        landlock: false,
        seatbelt: false,
        job_object: true,
        process_group_kill: true,
    }
}

fn attach_job_object(process_handle: HANDLE) -> Option<JobHandle> {
    unsafe {
        let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        if job.is_null() {
            return None;
        }
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let ok = SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            &info as *const _ as *const _,
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        );
        if ok == 0 {
            let _ = CloseHandle(job);
            return None;
        }
        if AssignProcessToJobObject(job, process_handle) == 0 {
            let _ = CloseHandle(job);
            return None;
        }
        Some(JobHandle(job))
    }
}

pub fn spawn_isolated(req: SandboxSpawnRequest) -> Result<SpawnedProcess, SandboxError> {
    let env = build_child_env(&req.env, &req.isolation.strip_env_keys);
    let mut cmd = Command::new(&req.command);
    if req.windows_verbatim_arguments {
        for arg in &req.args {
            cmd.raw_arg(arg);
        }
    } else {
        cmd.args(&req.args);
    }
    cmd.current_dir(&req.cwd)
        .env_clear()
        .envs(&env)
        .creation_flags(CREATE_NO_WINDOW)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let child = cmd.spawn()?;
    let pid = child.id().unwrap_or(0);
    let job_handle = child
        .raw_handle()
        .and_then(|raw| attach_job_object(raw as HANDLE));
    let job_object_applied = job_handle.is_some();

    Ok(SpawnedProcess {
        child,
        pid,
        report: IsolationReport {
            level: req.isolation.level,
            mount_ns_applied: false,
            landlock_applied: false,
            seatbelt_applied: false,
            job_object_applied,
            bind_mount_count: 0,
            masked_path_count: 0,
            gateway_route_count: req.isolation.gateway_bindings.len(),
        },
        cleanup: crate::CleanupGuard(Vec::new()),
        job_handle,
    })
}

pub fn kill_process_tree(pid: u32, force: bool) -> std::io::Result<()> {
    if pid == 0 {
        return Ok(());
    }
    let pid_str = pid.to_string();
    let mut args = vec!["/T", "/PID", &pid_str];
    if force {
        args.insert(0, "/F");
    }
    let status = std::process::Command::new("taskkill")
        .args(args)
        .creation_flags(CREATE_NO_WINDOW)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()?;
    // Exit code 128 indicates the target process already exited / was not found.
    if status.success() || status.code() == Some(128) {
        Ok(())
    } else {
        Err(std::io::Error::other(format!(
            "taskkill failed for pid {pid} with status {status}"
        )))
    }
}
