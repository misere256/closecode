//! Starts the command under the restricted token with this process's standard handles, in a job that
//! ends the command and its children if this process is ended, and waits for it.

use crate::acl::wide;
use crate::token::{Token, last};
use std::ffi::c_void;
use std::path::Path;
use windows_sys::Win32::Foundation::{HANDLE, HANDLE_FLAG_INHERIT, INVALID_HANDLE_VALUE, SetHandleInformation};
use windows_sys::Win32::System::Console::{GetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE};
use windows_sys::Win32::System::Environment::GetCommandLineW;
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation, SetInformationJobObject,
};
use windows_sys::Win32::System::Threading::{
    CREATE_SUSPENDED, CREATE_UNICODE_ENVIRONMENT, CreateProcessAsUserW, DeleteProcThreadAttributeList,
    EXTENDED_STARTUPINFO_PRESENT, GetExitCodeProcess, INFINITE, InitializeProcThreadAttributeList,
    LPPROC_THREAD_ATTRIBUTE_LIST, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, PROCESS_INFORMATION, ResumeThread,
    STARTF_USESTDHANDLES, STARTUPINFOEXW, TerminateProcess, UpdateProcThreadAttribute, WaitForSingleObject,
};

pub fn raw_command_line() -> String {
    // SAFETY: GetCommandLineW returns this process's NUL-terminated command line, alive for its lifetime.
    unsafe {
        let line = GetCommandLineW();
        let len = (0..).take_while(|&i| *line.add(i) != 0).count();
        String::from_utf16_lossy(std::slice::from_raw_parts(line, len))
    }
}

pub fn run(token: &Token, command: &str, cwd: &Path) -> Result<i32, String> {
    let handles = std_handles();
    let mut attributes = AttributeList::with_handles(&handles)?;
    let mut desktop = wide("winsta0\\default".as_ref());
    // SAFETY: an all-zero STARTUPINFOEXW is valid; the fields set below point to live data.
    let mut startup: STARTUPINFOEXW = unsafe { std::mem::zeroed() };
    startup.StartupInfo.cb = std::mem::size_of::<STARTUPINFOEXW>() as u32;
    // PowerShell fails to start under a restricted token without a desktop (Codex's `process.rs`).
    startup.StartupInfo.lpDesktop = desktop.as_mut_ptr();
    startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    startup.StartupInfo.hStdInput = handles[0];
    startup.StartupInfo.hStdOutput = handles[1];
    startup.StartupInfo.hStdError = handles[2];
    startup.lpAttributeList = attributes.as_ptr();

    let job = job()?;
    let mut line = wide(command.as_ref());
    let directory = wide(cwd.as_os_str());
    // SAFETY: an all-zero PROCESS_INFORMATION is valid output space.
    let mut process: PROCESS_INFORMATION = unsafe { std::mem::zeroed() };
    // SAFETY: `line` is a mutable NUL-terminated buffer, `directory` NUL-terminated, `startup` and its
    // attribute list alive; a null environment passes this process's environment on.
    let created = unsafe {
        CreateProcessAsUserW(
            token.0,
            std::ptr::null(),
            line.as_mut_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            1,
            CREATE_UNICODE_ENVIRONMENT | CREATE_SUSPENDED | EXTENDED_STARTUPINFO_PRESENT,
            std::ptr::null(),
            directory.as_ptr(),
            &startup.StartupInfo,
            &mut process,
        )
    };
    if created == 0 {
        return Err(last("cannot start the command"));
    }
    let child = Token(process.hProcess);
    let thread = Token(process.hThread);
    // SAFETY: both handles are live; a suspended process not in the job is ended before returning.
    unsafe {
        if AssignProcessToJobObject(job.0, child.0) == 0 {
            let error = last("cannot put the command in its job");
            TerminateProcess(child.0, 1);
            return Err(error);
        }
        ResumeThread(thread.0);
    }
    drop(thread);
    let mut code = 1u32;
    // SAFETY: `child` is the live process handle.
    unsafe {
        WaitForSingleObject(child.0, INFINITE);
        GetExitCodeProcess(child.0, &mut code);
    }
    // As Codex does after a normal exit, processes the command left running in the background stay:
    // only ending this process (stopping the command) ends them.
    keep_descendants(&job);
    drop(attributes);
    Ok(code as i32)
}

/// Standard input, output and error, inheritable, or null when this process has none.
fn std_handles() -> [HANDLE; 3] {
    [STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE].map(|which| {
        // SAFETY: GetStdHandle only reads this process's standard handles.
        let handle = unsafe { GetStdHandle(which) };
        if handle.is_null() || handle == INVALID_HANDLE_VALUE {
            return std::ptr::null_mut();
        }
        // SAFETY: `handle` is one of this process's live standard handles.
        unsafe { SetHandleInformation(handle, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT) };
        handle
    })
}

/// A process attribute list that lets the command inherit only the standard handles.
struct AttributeList {
    buffer: Vec<u64>,
    handles: Vec<HANDLE>,
}

impl AttributeList {
    fn with_handles(handles: &[HANDLE; 3]) -> Result<Self, String> {
        let mut unique: Vec<HANDLE> = Vec::new();
        for &handle in handles {
            if !handle.is_null() && !unique.contains(&handle) {
                unique.push(handle);
            }
        }
        let mut size = 0usize;
        // SAFETY: a null list asks for the size one attribute needs.
        unsafe { InitializeProcThreadAttributeList(std::ptr::null_mut(), 1, 0, &mut size) };
        let mut list = Self { buffer: vec![0u64; size.div_ceil(8)], handles: unique };
        // SAFETY: `buffer` holds at least `size` bytes.
        if unsafe { InitializeProcThreadAttributeList(list.as_ptr(), 1, 0, &mut size) } == 0 {
            return Err(last("cannot make the process attribute list"));
        }
        if !list.handles.is_empty() {
            // SAFETY: `handles` lives as long as the list, which outlives CreateProcessAsUserW.
            let updated = unsafe {
                UpdateProcThreadAttribute(
                    list.as_ptr(),
                    0,
                    PROC_THREAD_ATTRIBUTE_HANDLE_LIST as usize,
                    list.handles.as_ptr() as *const c_void,
                    list.handles.len() * std::mem::size_of::<HANDLE>(),
                    std::ptr::null_mut(),
                    std::ptr::null(),
                )
            };
            if updated == 0 {
                return Err(last("cannot limit the handles the command inherits"));
            }
        }
        Ok(list)
    }

    fn as_ptr(&mut self) -> LPPROC_THREAD_ATTRIBUTE_LIST {
        self.buffer.as_mut_ptr().cast()
    }
}

impl Drop for AttributeList {
    fn drop(&mut self) {
        // SAFETY: the list was initialized by InitializeProcThreadAttributeList.
        unsafe { DeleteProcThreadAttributeList(self.as_ptr()) };
    }
}

fn job() -> Result<Token, String> {
    // SAFETY: an unnamed job with default security; the handle is closed by `Token`.
    let job = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
    if job.is_null() {
        return Err(last("cannot make the command's job"));
    }
    let job = Token(job);
    set_limits(&job, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE)?;
    Ok(job)
}

fn keep_descendants(job: &Token) {
    // Failing only means the descendants end with the job, as they would have without this.
    set_limits(job, 0).ok();
}

fn set_limits(job: &Token, flags: u32) -> Result<(), String> {
    // SAFETY: an all-zero limit structure is valid; only its flags are set.
    let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
    info.BasicLimitInformation.LimitFlags = flags;
    let size = std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32;
    // SAFETY: `info` is a live structure of the size passed.
    let set = unsafe {
        SetInformationJobObject(job.0, JobObjectExtendedLimitInformation, (&raw const info) as *const c_void, size)
    };
    if set == 0 {
        return Err(last("cannot set the command's job limits"));
    }
    Ok(())
}

