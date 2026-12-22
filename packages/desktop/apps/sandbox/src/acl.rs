//! The ACEs that let a capability SID write in a root, or keep it from writing in a protected child.
//! Added once: a root that already has the ACE is left as it is, since setting a DACL walks the tree.

use std::ffi::c_void;
use std::os::windows::ffi::OsStrExt;
use std::path::Path;
use windows_sys::Win32::Foundation::{GENERIC_WRITE, LocalFree};
use windows_sys::Win32::Security::Authorization::{
    ConvertStringSidToSidW, DENY_ACCESS, EXPLICIT_ACCESS_W, GetNamedSecurityInfoW, NO_MULTIPLE_TRUSTEE,
    SE_FILE_OBJECT, SET_ACCESS, SetEntriesInAclW, SetNamedSecurityInfoW, TRUSTEE_IS_SID, TRUSTEE_IS_UNKNOWN,
    TRUSTEE_W,
};
use windows_sys::Win32::Security::{
    ACCESS_ALLOWED_ACE, ACE_HEADER, ACL, ACL_SIZE_INFORMATION, AclSizeInformation, CONTAINER_INHERIT_ACE,
    DACL_SECURITY_INFORMATION, EqualSid, GetAce, GetAclInformation, INHERITED_ACE, OBJECT_INHERIT_ACE, PSID,
};
use windows_sys::Win32::Storage::FileSystem::{
    DELETE, FILE_APPEND_DATA, FILE_DELETE_CHILD, FILE_GENERIC_EXECUTE, FILE_GENERIC_READ, FILE_GENERIC_WRITE,
    FILE_WRITE_ATTRIBUTES, FILE_WRITE_DATA, FILE_WRITE_EA,
};
use windows_sys::Win32::System::SystemServices::{ACCESS_ALLOWED_ACE_TYPE, ACCESS_DENIED_ACE_TYPE};

/// Codex's `WRITE_ALLOW_MASK`: no `FILE_DELETE_CHILD`, so a grant on a parent cannot delete a protected
/// child; `DELETE`, inherited by every descendant, deletes the others.
const ALLOW_WRITE: u32 = FILE_GENERIC_READ | FILE_GENERIC_WRITE | FILE_GENERIC_EXECUTE | DELETE;
const DENY_WRITE: u32 = FILE_GENERIC_WRITE
    | FILE_WRITE_DATA
    | FILE_APPEND_DATA
    | FILE_WRITE_EA
    | FILE_WRITE_ATTRIBUTES
    | GENERIC_WRITE
    | DELETE
    | FILE_DELETE_CHILD;

pub enum Kind {
    AllowWrite,
    DenyWrite,
}

/// A SID made from its string form, freed with it.
pub struct Sid(PSID);

impl Sid {
    pub fn parse(text: &str) -> Result<Self, String> {
        let wide = wide(text.as_ref());
        let mut sid: PSID = std::ptr::null_mut();
        // SAFETY: `wide` is NUL-terminated and `sid` receives a LocalAlloc'd SID freed in `Drop`.
        if unsafe { ConvertStringSidToSidW(wide.as_ptr(), &mut sid) } == 0 {
            return Err(format!("invalid SID {text}"));
        }
        Ok(Self(sid))
    }

    pub fn as_ptr(&self) -> PSID {
        self.0
    }
}

impl Drop for Sid {
    fn drop(&mut self) {
        // SAFETY: the SID came from ConvertStringSidToSidW, which allocates it with LocalAlloc.
        unsafe { LocalFree(self.0) };
    }
}

pub fn ensure(path: &Path, sid: &Sid, kind: Kind) -> Result<(), String> {
    let (mode, mask, ace_type) = match kind {
        Kind::AllowWrite => (SET_ACCESS, ALLOW_WRITE, ACCESS_ALLOWED_ACE_TYPE),
        Kind::DenyWrite => (DENY_ACCESS, DENY_WRITE, ACCESS_DENIED_ACE_TYPE),
    };
    let name = wide(path.as_os_str());
    let mut dacl: *mut ACL = std::ptr::null_mut();
    let mut descriptor: *mut c_void = std::ptr::null_mut();
    // SAFETY: `name` is NUL-terminated; `dacl` points into `descriptor`, which is freed below.
    let status = unsafe {
        GetNamedSecurityInfoW(
            name.as_ptr(),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            &mut dacl,
            std::ptr::null_mut(),
            &mut descriptor,
        )
    };
    if status != 0 {
        return Err(format!("cannot read the permissions of {} (error {status})", path.display()));
    }
    // A missing DACL already lets everyone do everything: replacing it would take access away.
    // SAFETY: `dacl` is either null or the DACL inside `descriptor`, alive until it is freed.
    let result = if dacl.is_null() || unsafe { has(dacl, sid.as_ptr(), ace_type, mask) } {
        Ok(())
    } else {
        // SAFETY: as above; `add` frees the ACL it makes.
        unsafe { add(&name, path, dacl, sid.as_ptr(), mode, mask) }
    };
    // SAFETY: `descriptor` was allocated by GetNamedSecurityInfoW with LocalAlloc.
    unsafe { LocalFree(descriptor) };
    result
}

/// Whether the DACL already has this explicit ACE for the SID, with at least this mask.
///
/// # Safety
/// `dacl` must point to a valid ACL and `sid` to a valid SID.
unsafe fn has(dacl: *mut ACL, sid: PSID, ace_type: u32, mask: u32) -> bool {
    // SAFETY: an all-zero ACL_SIZE_INFORMATION is valid plain data, filled in below.
    let mut info: ACL_SIZE_INFORMATION = unsafe { std::mem::zeroed() };
    let size = std::mem::size_of::<ACL_SIZE_INFORMATION>() as u32;
    // SAFETY: `info` is a live ACL_SIZE_INFORMATION of the size passed.
    if unsafe { GetAclInformation(dacl, (&raw mut info).cast(), size, AclSizeInformation) } == 0 {
        return false;
    }
    (0..info.AceCount).any(|index| {
        let mut ace: *mut c_void = std::ptr::null_mut();
        // SAFETY: `index` is below the ACL's ACE count; allowed and denied ACEs share one layout.
        unsafe {
            if GetAce(dacl, index, &mut ace) == 0 {
                return false;
            }
            let header = &*(ace as *const ACE_HEADER);
            if u32::from(header.AceType) != ace_type || u32::from(header.AceFlags) & INHERITED_ACE != 0 {
                return false;
            }
            let entry = &*(ace as *const ACCESS_ALLOWED_ACE);
            entry.Mask & mask == mask && EqualSid((&raw const entry.SidStart) as PSID, sid) != 0
        }
    })
}

/// Merges the ACE into the DACL and writes it back, which carries it down to every descendant.
///
/// # Safety
/// `dacl` must point to a valid ACL and `sid` to a valid SID.
unsafe fn add(name: &[u16], path: &Path, dacl: *mut ACL, sid: PSID, mode: i32, mask: u32) -> Result<(), String> {
    let entry = EXPLICIT_ACCESS_W {
        grfAccessPermissions: mask,
        grfAccessMode: mode,
        grfInheritance: CONTAINER_INHERIT_ACE | OBJECT_INHERIT_ACE,
        Trustee: TRUSTEE_W {
            pMultipleTrustee: std::ptr::null_mut(),
            MultipleTrusteeOperation: NO_MULTIPLE_TRUSTEE,
            TrusteeForm: TRUSTEE_IS_SID,
            TrusteeType: TRUSTEE_IS_UNKNOWN,
            ptstrName: sid.cast(),
        },
    };
    let mut merged: *mut ACL = std::ptr::null_mut();
    // SAFETY: one entry is passed with its count; `merged` is freed below.
    let status = unsafe { SetEntriesInAclW(1, &entry, dacl, &mut merged) };
    if status != 0 {
        return Err(format!("cannot build the permissions of {} (error {status})", path.display()));
    }
    // SAFETY: `name` is NUL-terminated and `merged` is the ACL just built.
    let status = unsafe {
        SetNamedSecurityInfoW(
            name.as_ptr(),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            merged,
            std::ptr::null_mut(),
        )
    };
    // SAFETY: SetEntriesInAclW allocated `merged` with LocalAlloc.
    unsafe { LocalFree(merged.cast()) };
    if status != 0 {
        return Err(format!("cannot change the permissions of {} (error {status})", path.display()));
    }
    Ok(())
}

pub fn wide(text: &std::ffi::OsStr) -> Vec<u16> {
    text.encode_wide().chain(std::iter::once(0)).collect()
}
