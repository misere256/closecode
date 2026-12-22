//! The write-restricted token the command runs under, made from this process's own token as Codex's
//! `create_token_with_caps_from` makes it.

use crate::acl::Sid;
use std::ffi::c_void;
use windows_sys::Win32::Foundation::{CloseHandle, GENERIC_ALL, HANDLE, LocalFree};
use windows_sys::Win32::Security::Authorization::{
    EXPLICIT_ACCESS_W, GRANT_ACCESS, NO_MULTIPLE_TRUSTEE, SetEntriesInAclW, TRUSTEE_IS_SID, TRUSTEE_IS_UNKNOWN,
    TRUSTEE_W,
};
use windows_sys::Win32::Security::{
    ACL, CreateRestrictedToken, CreateWellKnownSid, GetTokenInformation, NO_INHERITANCE, PSID, SID_AND_ATTRIBUTES,
    SetTokenInformation, TOKEN_ADJUST_DEFAULT, TOKEN_ADJUST_PRIVILEGES, TOKEN_ADJUST_SESSIONID, TOKEN_ASSIGN_PRIMARY,
    TOKEN_DEFAULT_DACL, TOKEN_DUPLICATE, TOKEN_GROUPS, TOKEN_QUERY, TokenDefaultDacl, TokenGroups, WinWorldSid,
};
use windows_sys::Win32::Storage::FileSystem::READ_CONTROL;
use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

const DISABLE_MAX_PRIVILEGE: u32 = 0x01;
const LUA_TOKEN: u32 = 0x04;
const WRITE_RESTRICTED: u32 = 0x08;
const SE_GROUP_LOGON_ID: u32 = 0xC000_0000;
const SECURITY_MAX_SID_SIZE: usize = 68;

/// A token handle, closed with it.
pub struct Token(pub HANDLE);

impl Drop for Token {
    fn drop(&mut self) {
        // SAFETY: the handle is a token this process opened or made and still owns.
        unsafe { CloseHandle(self.0) };
    }
}

pub fn restricted(capabilities: &[&Sid]) -> Result<Token, String> {
    let mut own: HANDLE = std::ptr::null_mut();
    let access = TOKEN_DUPLICATE
        | TOKEN_QUERY
        | TOKEN_ASSIGN_PRIMARY
        | TOKEN_ADJUST_DEFAULT
        | TOKEN_ADJUST_SESSIONID
        | TOKEN_ADJUST_PRIVILEGES;
    // SAFETY: the current process pseudo-handle is always valid; `own` receives a handle closed by `Token`.
    if unsafe { OpenProcessToken(GetCurrentProcess(), access, &mut own) } == 0 {
        return Err(last("cannot open this process's token"));
    }
    let own = Token(own);
    let groups = token_groups(&own)?;
    let logon = logon_sid(&groups).ok_or("no logon SID in this process's token")?;
    let mut everyone = [0u8; SECURITY_MAX_SID_SIZE];
    let mut size = everyone.len() as u32;
    // SAFETY: `everyone` is a buffer of `size` bytes, enough for any SID.
    if unsafe { CreateWellKnownSid(WinWorldSid, std::ptr::null_mut(), everyone.as_mut_ptr().cast(), &mut size) } == 0 {
        return Err(last("cannot make the Everyone SID"));
    }
    let restricting: Vec<SID_AND_ATTRIBUTES> = capabilities
        .iter()
        .map(|sid| sid.as_ptr())
        .chain([logon, everyone.as_mut_ptr().cast()])
        .map(|sid| SID_AND_ATTRIBUTES { Sid: sid, Attributes: 0 })
        .collect();
    let mut restricted: HANDLE = std::ptr::null_mut();
    // SAFETY: every SID in `restricting` lives until this call returns (`groups`, `everyone`, the
    // capability SIDs); `restricted` receives a handle closed by `Token`.
    let made = unsafe {
        CreateRestrictedToken(
            own.0,
            DISABLE_MAX_PRIVILEGE | LUA_TOKEN | WRITE_RESTRICTED,
            0,
            std::ptr::null(),
            0,
            std::ptr::null(),
            restricting.len() as u32,
            restricting.as_ptr(),
            &mut restricted,
        )
    };
    if made == 0 {
        return Err(last("cannot make the restricted token"));
    }
    let restricted = Token(restricted);
    set_default_dacl(&restricted, logon)?;
    Ok(restricted)
}

/// The token's groups, in an 8-byte aligned buffer the logon SID points into.
fn token_groups(token: &Token) -> Result<Vec<u64>, String> {
    let mut size = 0u32;
    // SAFETY: a null buffer of length 0 asks for the size needed.
    unsafe { GetTokenInformation(token.0, TokenGroups, std::ptr::null_mut(), 0, &mut size) };
    let mut buffer = vec![0u64; (size as usize).div_ceil(8)];
    // SAFETY: `buffer` holds at least `size` bytes.
    if unsafe { GetTokenInformation(token.0, TokenGroups, buffer.as_mut_ptr().cast(), size, &mut size) } == 0 {
        return Err(last("cannot read this process's groups"));
    }
    Ok(buffer)
}

fn logon_sid(groups: &[u64]) -> Option<PSID> {
    // SAFETY: `groups` holds the TOKEN_GROUPS GetTokenInformation wrote, with `GroupCount` entries.
    unsafe {
        let groups = &*(groups.as_ptr() as *const TOKEN_GROUPS);
        std::slice::from_raw_parts(groups.Groups.as_ptr(), groups.GroupCount as usize)
            .iter()
            .find(|group| group.Attributes & SE_GROUP_LOGON_ID == SE_GROUP_LOGON_ID)
            .map(|group| group.Sid)
    }
}

/// Objects the command makes are its logon session's, with read-control for their owner.
fn set_default_dacl(token: &Token, logon: PSID) -> Result<(), String> {
    let owner_rights = Sid::parse("S-1-3-4")?;
    let entry = |sid: PSID, mask: u32| EXPLICIT_ACCESS_W {
        grfAccessPermissions: mask,
        grfAccessMode: GRANT_ACCESS,
        grfInheritance: NO_INHERITANCE,
        Trustee: TRUSTEE_W {
            pMultipleTrustee: std::ptr::null_mut(),
            MultipleTrusteeOperation: NO_MULTIPLE_TRUSTEE,
            TrusteeForm: TRUSTEE_IS_SID,
            TrusteeType: TRUSTEE_IS_UNKNOWN,
            ptstrName: sid.cast(),
        },
    };
    let entries = [entry(logon, GENERIC_ALL), entry(owner_rights.as_ptr(), READ_CONTROL)];
    let mut acl: *mut ACL = std::ptr::null_mut();
    // SAFETY: two entries are passed with their count; `acl` is freed below.
    let status = unsafe { SetEntriesInAclW(2, entries.as_ptr(), std::ptr::null(), &mut acl) };
    if status != 0 {
        return Err(format!("cannot build the token's default DACL (error {status})"));
    }
    let dacl = TOKEN_DEFAULT_DACL { DefaultDacl: acl };
    let size = std::mem::size_of::<TOKEN_DEFAULT_DACL>() as u32;
    // SAFETY: `dacl` is a live TOKEN_DEFAULT_DACL of the size passed.
    let set = unsafe { SetTokenInformation(token.0, TokenDefaultDacl, (&raw const dacl) as *const c_void, size) };
    // SAFETY: SetEntriesInAclW allocated `acl` with LocalAlloc.
    unsafe { LocalFree(acl.cast()) };
    if set == 0 {
        return Err(last("cannot set the token's default DACL"));
    }
    Ok(())
}

pub fn last(what: &str) -> String {
    format!("{what}: {}", std::io::Error::last_os_error())
}
