//! Crash-safe file replacement, append-only logs, and the single-writer lock.

use std::fs::{self, File, OpenOptions};
use std::io::{self, BufRead, BufReader, Write};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};

/// Replaces `path` whole: a reader or a crash sees the old or the new contents, never half.
pub fn write_atomic(path: &Path, contents: &[u8]) -> io::Result<()> {
    replace(path, contents, true)
}

/// The same for what can be made again at any time, so that nobody waits for the disk: a crash may leave it empty.
pub fn write_copy(path: &Path, contents: &[u8]) -> io::Result<()> {
    replace(path, contents, false)
}

fn replace(path: &Path, contents: &[u8], sync: bool) -> io::Result<()> {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let parent = path
        .parent()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "path has no parent"))?;
    let name = path.file_name().unwrap_or_default().to_string_lossy();
    let temp = parent.join(format!(
        ".{name}.{}-{}.tmp",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    ));
    let written = File::create(&temp)
        .and_then(|mut file| {
            file.write_all(contents)?;
            if sync { file.sync_all() } else { Ok(()) }
        })
        .and_then(|()| fs::rename(&temp, path));
    if written.is_err() {
        let _ = fs::remove_file(&temp);
        return written;
    }
    if sync {
        sync_dir(parent);
    }
    Ok(())
}

/// Makes a rename or a new name in `dir` durable. Windows cannot open folders this way.
pub fn sync_dir(dir: &Path) {
    #[cfg(unix)]
    if let Ok(dir) = File::open(dir) {
        let _ = dir.sync_all();
    }
    #[cfg(not(unix))]
    let _ = dir;
}

/// Adds one line to a log and syncs it. On an error the file is as it was.
pub fn append_line(path: &Path, line: &[u8]) -> io::Result<()> {
    let new = !path.exists();
    let mut file = OpenOptions::new().create(true).append(true).open(path)?;
    let before = file.metadata()?.len();
    let line = [line, b"\n"].concat();
    if let Err(e) = file.write_all(&line).and_then(|()| file.sync_data()) {
        let _ = file.set_len(before);
        return Err(e);
    }
    if let Some(dir) = path.parent().filter(|_| new) {
        sync_dir(dir);
    }
    Ok(())
}

/// Reads a log's lines; a missing log has none. A last line cut short by a
/// crash was never acknowledged and is dropped from the file. One that `read`
/// refuses is skipped.
pub fn read_lines(
    path: &Path,
    mut read: impl FnMut(&[u8]) -> serde_json::Result<()>,
) -> io::Result<()> {
    let file = match OpenOptions::new().read(true).write(true).open(path) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
        file => file?,
    };
    let mut reader = BufReader::new(&file);
    let (mut line, mut whole, mut number) = (Vec::new(), 0u64, 0);
    while reader.read_until(b'\n', &mut line)? > 0 {
        if line.last() != Some(&b'\n') {
            file.set_len(whole)?;
            file.sync_all()?;
            break;
        }
        whole += line.len() as u64;
        number += 1;
        if let Err(e) = read(&line) {
            eprintln!("nightherd-botd: skipping {}:{number}: {e}", path.display());
        }
        line.clear();
    }
    Ok(())
}

/// An exclusive lock between processes. The OS drops it when the holder exits, however it ends.
#[derive(Debug)]
pub struct FileLock {
    _file: File,
}

impl FileLock {
    /// `None` while another holder has it.
    pub fn try_acquire(path: &Path) -> io::Result<Option<Self>> {
        let mut options = OpenOptions::new();
        options.read(true).write(true).create(true).truncate(false);
        #[cfg(unix)]
        {
            use std::os::fd::AsRawFd;
            let file = options.open(path)?;
            if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } == 0 {
                return Ok(Some(Self { _file: file }));
            }
            let error = io::Error::last_os_error();
            if error.kind() == io::ErrorKind::WouldBlock {
                Ok(None)
            } else {
                Err(error)
            }
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            // Sharing nothing makes the open handle itself the lock.
            match options.share_mode(0).open(path) {
                Ok(file) => Ok(Some(Self { _file: file })),
                // ERROR_SHARING_VIOLATION
                Err(error) if error.raw_os_error() == Some(32) => Ok(None),
                Err(error) => Err(error),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn atomic_write_replaces_and_leaves_no_temp_files() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("a.json");
        write_atomic(&path, b"one").unwrap();
        write_atomic(&path, b"two").unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"two");
        assert_eq!(fs::read_dir(tmp.path()).unwrap().count(), 1);
    }

    #[test]
    fn lock_excludes_a_second_holder_until_dropped() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("lock");
        let held = FileLock::try_acquire(&path).unwrap().unwrap();
        assert!(FileLock::try_acquire(&path).unwrap().is_none());
        drop(held);
        assert!(FileLock::try_acquire(&path).unwrap().is_some());
    }
}
