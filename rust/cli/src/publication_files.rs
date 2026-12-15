//! Open documentation once; all metadata checks and reads use that same file.
use anyhow::{Result, ensure};
use std::{
    fs::File,
    path::{Component, Path},
};

pub(crate) fn open_documentation(cwd: &Path, path: &str) -> Result<File> {
    let path = Path::new(path);
    ensure!(
        !path.is_absolute()
            && path.components().all(|part| matches!(part, Component::Normal(_) | Component::CurDir)),
        "documentation must stay within the project"
    );
    let root = cwd.canonicalize()?;
    let file = open_local(&root, path)?;
    ensure!(
        file.metadata()?.is_file(),
        "documentation must be a regular file"
    );
    Ok(file)
}

#[cfg(unix)]
fn open_local(root: &Path, path: &Path) -> Result<File> {
    use std::{
        ffi::CString,
        os::{
            fd::{AsRawFd, FromRawFd},
            unix::{ffi::OsStrExt, fs::OpenOptionsExt},
        },
    };
    let mut parent = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_DIRECTORY | libc::O_CLOEXEC)
        .open(root)?;
    let parts: Vec<_> = path.components().filter_map(|part| match part {
        Component::Normal(value) => Some(value),
        _ => None,
    }).collect();
    ensure!(!parts.is_empty(), "documentation must be a regular file");
    for (index, part) in parts.iter().enumerate() {
        let name = CString::new(part.as_bytes())?;
        let flags = libc::O_RDONLY
            | libc::O_NOFOLLOW
            | libc::O_CLOEXEC
            | libc::O_NONBLOCK
            | if index + 1 < parts.len() { libc::O_DIRECTORY } else { 0 };
        // SAFETY: parent remains owned/open for the call; name is NUL terminated.
        // O_CREAT is absent, so no variadic mode argument is required.
        let fd = unsafe { libc::openat(parent.as_raw_fd(), name.as_ptr(), flags) };
        if fd < 0 {
            return Err(std::io::Error::last_os_error().into());
        }
        // SAFETY: openat returned a new descriptor; File takes sole ownership.
        parent = unsafe { File::from_raw_fd(fd) };
    }
    Ok(parent)
}

#[cfg(not(unix))]
fn open_local(root: &Path, path: &Path) -> Result<File> {
    // Portable fallback: compare the opened handle with path metadata, recheck
    // links and containment, and never reopen for reading. Ancestor/ABA races
    // cannot be completely excluded by the portable standard-library APIs.
    let candidate = root.join(path);
    let before = check_local(root, path)?;
    #[cfg(windows)]
    let file = {
        use std::os::windows::fs::OpenOptionsExt;
        // FILE_FLAG_OPEN_REPARSE_POINT: inspect the final link itself.
        std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(0x00200000)
            .open(&candidate)?
    };
    #[cfg(not(windows))]
    let file = File::open(&candidate)?;
    let opened = file.metadata()?;
    let after = check_local(root, path)?;
    ensure!(
        before.len() == opened.len() && after.len() == opened.len()
            && before.modified()? == opened.modified()? && after.modified()? == opened.modified()?,
        "documentation changed while opening"
    );
    Ok(file)
}

#[cfg(not(unix))]
fn check_local(root: &Path, path: &Path) -> Result<std::fs::Metadata> {
    let mut component = root.to_path_buf();
    for part in path.components() {
        component.push(part);
        ensure!(
            !std::fs::symlink_metadata(&component)?.file_type().is_symlink(),
            "documentation links are not allowed"
        );
    }
    ensure!(
        component.canonicalize()?.starts_with(root),
        "documentation must stay within the project"
    );
    Ok(std::fs::symlink_metadata(component)?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;

    #[test]
    fn replacement_after_open_does_not_change_read() -> Result<()> {
        let root = tempfile::tempdir()?;
        let path = root.path().join("doc.md");
        std::fs::write(&path, "original")?;
        let mut file = open_documentation(root.path(), "doc.md")?;
        std::fs::rename(&path, root.path().join("old.md"))?;
        std::fs::write(&path, "replacement")?;
        let mut text = String::new();
        file.read_to_string(&mut text)?;
        assert_eq!(text, "original");
        Ok(())
    }
}
