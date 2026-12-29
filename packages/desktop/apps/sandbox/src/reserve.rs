//! Holds what the command may not touch for as long as it runs: nobody can delete or rename it meanwhile.

use std::fs::{File, OpenOptions};
use std::io::{Error, ErrorKind};
use std::os::windows::fs::OpenOptionsExt;
use std::path::Path;
use windows_sys::Win32::Foundation::ERROR_SHARING_VIOLATION;
use windows_sys::Win32::Storage::FileSystem::{
    DELETE, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_DELETE_ON_CLOSE, FILE_READ_DATA, FILE_SHARE_DELETE, FILE_SHARE_READ,
    FILE_SHARE_WRITE,
};

fn open(path: &Path, access: u32, share: u32, flags: u32) -> Result<File, Error> {
    OpenOptions::new()
        .access_mode(FILE_READ_DATA | access)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | share)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | flags)
        .open(path)
}

/// Holds a file or folder that exists.
pub fn keep(path: &Path) -> Result<File, String> {
    open(path, 0, 0, 0)
        .or_else(|error| {
            // Another command made it and will remove it. Its name stays taken until this handle closes too.
            if error.raw_os_error() != Some(ERROR_SHARING_VIOLATION.cast_signed()) {
                return Err(error);
            }
            open(path, 0, FILE_SHARE_DELETE, 0)
        })
        .map_err(|error| format!("cannot hold {}: {error}", path.display()))
}

/// Holds a folder, made when it is missing: Git does not list it while it is empty, and Windows removes it when this
/// process ends, even killed. One the user filled meanwhile stays. `None` when an earlier command's is on its way
/// out, held by one that still runs: the name can't be taken until then.
pub fn make(path: &Path) -> Result<Option<File>, String> {
    match std::fs::create_dir(path) {
        Ok(()) => open(path, DELETE, 0, FILE_FLAG_DELETE_ON_CLOSE)
            .map(Some)
            .map_err(|error| format!("cannot hold {}: {error}", path.display())),
        Err(error) if error.kind() == ErrorKind::AlreadyExists => keep(path).map(Some),
        Err(error) if error.kind() == ErrorKind::PermissionDenied => Ok(None),
        Err(error) => Err(format!("cannot reserve {}: {error}", path.display())),
    }
}
