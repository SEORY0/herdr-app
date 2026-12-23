//! Keeping the machine from falling asleep by itself, with the system's own
//! tool. The tool ends with the daemon, however that ends. Closing the lid
//! still puts a laptop to sleep.

use std::io;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;

/// Whether this system has such a tool.
pub const SUPPORTED: bool = cfg!(any(target_os = "macos", target_os = "linux"));

#[derive(Default)]
pub struct Awake(Mutex<Option<Child>>);

impl Awake {
    /// Can be asked for the same thing again and again.
    pub fn hold(&self, on: bool) -> io::Result<()> {
        let mut tool = self.0.lock().unwrap();
        if let Some(running) = tool.as_mut()
            && running.try_wait()?.is_some()
        {
            *tool = None;
        }
        match (on, tool.as_mut()) {
            (true, None) => *tool = Some(start(command(std::process::id()))?),
            (false, Some(running)) => {
                end(running)?;
                *tool = None;
            }
            _ => {}
        }
        Ok(())
    }
}

impl Drop for Awake {
    fn drop(&mut self) {
        let _ = self.hold(false);
    }
}

/// Runs until the program `pid` ends.
fn command(pid: u32) -> Command {
    let pid = pid.to_string();
    if cfg!(target_os = "macos") {
        let mut command = Command::new("caffeinate");
        command.args(["-i", "-w", &pid]);
        return command;
    }
    let mut command = Command::new("systemd-inhibit");
    command.args(["--what=idle:sleep", "--who=Nightherd", "--why=Bots are working", "tail", "--pid", &pid, "-f", "/dev/null"]);
    command
}

fn start(mut command: Command) -> io::Result<Child> {
    command.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    // With what it starts, to end all of it.
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut command, 0);
    command.spawn()
}

fn end(tool: &mut Child) -> io::Result<()> {
    #[cfg(unix)]
    unsafe {
        libc::kill(-(tool.id() as i32), libc::SIGTERM);
    }
    #[cfg(not(unix))]
    tool.kill()?;
    tool.wait().map(drop)
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;

    #[test]
    fn holds_once_and_lets_go() {
        let awake = Awake::default();
        let id = |awake: &Awake| awake.0.lock().unwrap().as_ref().map(Child::id);
        awake.hold(false).unwrap();
        assert_eq!(id(&awake), None);
        awake.hold(true).unwrap();
        let first = id(&awake);
        awake.hold(true).unwrap();
        assert!(first.is_some() && id(&awake) == first);
        awake.hold(false).unwrap();
        assert_eq!(id(&awake), None);
        // Gone, not only forgotten.
        assert_eq!(unsafe { libc::kill(first.unwrap() as i32, 0) }, -1);
    }
}
