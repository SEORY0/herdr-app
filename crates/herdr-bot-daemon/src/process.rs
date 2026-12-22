//! Running a program to its end, for a limited time.

use std::io::{self, Read};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

pub struct Output {
    /// None when a signal ended it.
    pub code: Option<i32>,
    pub success: bool,
    pub stdout: String,
    pub stderr: String,
}

/// Ends the program after `timeout`, and fails with `TimedOut`.
pub fn run(command: &mut Command, timeout: Duration) -> io::Result<Output> {
    command.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    hide_console(command);
    let mut child = command.spawn()?;
    let stdout = drain(child.stdout.take());
    let stderr = drain(child.stderr.take());
    let deadline = Instant::now() + timeout;
    let status = loop {
        if let Some(status) = child.try_wait()? {
            break status;
        }
        if Instant::now() >= deadline {
            // All it started: on Unix, if it was put in a group of its own.
            #[cfg(unix)]
            unsafe {
                libc::kill(-(child.id() as i32), libc::SIGKILL);
            }
            #[cfg(windows)]
            {
                let mut tree = Command::new("taskkill");
                tree.args(["/T", "/F", "/PID", &child.id().to_string()]).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
                hide_console(&mut tree);
                let _ = tree.status();
            }
            let _ = child.kill();
            let _ = child.wait();
            return Err(io::ErrorKind::TimedOut.into());
        }
        std::thread::sleep(Duration::from_millis(10));
    };
    // Something that it started may hold the pipes open: don't wait for their end forever.
    let end = Instant::now() + Duration::from_secs(1);
    let text = |pipe: mpsc::Receiver<Vec<u8>>| {
        let mut bytes = Vec::new();
        // What is there already comes also after `end`.
        while let Ok(chunk) = pipe.recv_timeout(end.saturating_duration_since(Instant::now())) {
            bytes.extend(chunk);
            if Instant::now() >= end {
                break;
            }
        }
        String::from_utf8_lossy(&bytes).into_owned()
    };
    Ok(Output { code: status.code(), success: status.success(), stdout: text(stdout), stderr: text(stderr) })
}

/// On Windows no console flashes up for each call.
pub fn hide_console(command: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // CREATE_NO_WINDOW
        command.creation_flags(0x0800_0000);
    }
    #[cfg(not(windows))]
    let _ = command;
}

fn drain(pipe: Option<impl Read + Send + 'static>) -> mpsc::Receiver<Vec<u8>> {
    let (sender, receiver) = mpsc::channel();
    if let Some(mut pipe) = pipe {
        std::thread::spawn(move || {
            let mut buffer = [0; 8192];
            while let Ok(n @ 1..) = pipe.read(&mut buffer) {
                if sender.send(buffer[..n].to_vec()).is_err() {
                    break;
                }
            }
        });
    }
    receiver
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn what_it_leaves_behind_does_not_hold_it_up() {
        let started = Instant::now();
        let mut command = Command::new("sh");
        command.args(["-c", "echo first; (for i in $(seq 60); do echo more; sleep 0.1; done) & exit 3"]);
        let out = run(&mut command, Duration::from_secs(30)).unwrap();
        assert!(out.stdout.starts_with("first\n") && out.code == Some(3));
        assert!(started.elapsed() < Duration::from_secs(4));
    }
}
