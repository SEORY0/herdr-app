//! Keeping `nightherd-botd serve` up in a herdr-core terminal of its own.
//!
//! hc is not a service manager. A program it runs outlives the window, and
//! `--keep` holds on to the terminal after a crash or reboot, but what comes
//! back there is a shell, not the daemon. So [`ensure`] can be run again at any
//! time: it asks the daemon itself whether it is there, and replaces a terminal
//! labelled as the daemon's that nobody answers from.

use serde::Serialize;
use std::path::Path;
use std::thread;
use std::time::{Duration, Instant};

use crate::core::{CoreClient, CoreError, DAEMON_LABEL, Launch};
use crate::ipc;
use crate::paths::BotHome;
use crate::store::Store;

/// How long a daemon gets to answer after its start.
pub const START_WAIT: Duration = Duration::from_secs(10);

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Ensured {
    /// Whether this call started it.
    pub started: bool,
    /// Its terminal; null when it runs outside core.
    pub terminal: Option<String>,
}

/// The daemon's launch. Core gives programs its own environment, not the
/// caller's, so the home and hc go in as arguments.
pub fn launch(home: &BotHome, exe: &Path, hc: Option<&Path>) -> Launch {
    let text = |path: &Path| path.to_string_lossy().into_owned();
    let mut argv = vec![text(exe), "--home".into(), text(home.root())];
    if let Some(hc) = hc {
        argv.extend(["--hc".into(), text(hc)]);
    }
    argv.push("serve".into());
    Launch {
        argv,
        cwd: home.root().to_path_buf(),
        labels: [(DAEMON_LABEL.to_owned(), home.instance_id())].into(),
        keep: true,
        ..Default::default()
    }
}

/// Returns once the daemon answers. `restart` replaces a running one, e.g.
/// after an update; only one in a core terminal can be.
pub fn ensure(
    home: &BotHome,
    core: &dyn CoreClient,
    launch: &Launch,
    restart: bool,
    wait: Duration,
) -> Result<Ensured, CoreError> {
    let running = ipc::daemon_running(home);
    let found = match core.find(DAEMON_LABEL, &home.instance_id()) {
        Ok(found) => found.map(|t| t.address),
        // Up without core: nothing to do.
        Err(CoreError::Unavailable(_)) if running && !restart => None,
        Err(e) => return Err(e),
    };
    if running && !restart {
        return Ok(Ensured {
            started: false,
            terminal: found,
        });
    }
    match found {
        None if running => {
            let message = "the daemon runs outside herdr-core; stop it where it was started";
            return Err(CoreError::Failed(message.into()));
        }
        // Another caller may have started it just now.
        Some(address) if !restart && answers(home, wait.min(Duration::from_secs(3))) => {
            return Ok(Ensured {
                started: false,
                terminal: Some(address),
            });
        }
        Some(address) => core.kill(&address)?,
        None => {}
    }
    home.ensure().map_err(|e| CoreError::Failed(e.to_string()))?;
    let address = core.start(launch)?;
    if !comes_up(home, wait) {
        return Err(CoreError::Failed(format!(
            "started the daemon in {address}, but it does not answer; see hc read {address}"
        )));
    }
    Ok(Ensured {
        started: true,
        terminal: Some(address),
    })
}

/// Like [`answers`], but a new daemon first waits for a command that owns the
/// store, and so does this.
fn comes_up(home: &BotHome, wait: Duration) -> bool {
    let limit = Instant::now() + ipc::STORE_WAIT;
    loop {
        let busy = Store::in_use(home);
        if answers(home, wait) {
            return true;
        }
        // Freed only during this round: the daemon gets another one.
        if Instant::now() >= limit || !(busy || Store::in_use(home)) {
            return false;
        }
    }
}

fn answers(home: &BotHome, wait: Duration) -> bool {
    let deadline = Instant::now() + wait;
    while !ipc::daemon_running(home) {
        if Instant::now() >= deadline {
            return false;
        }
        thread::sleep(Duration::from_millis(50));
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::memory::MemoryCore;
    use crate::service::{Service, ServiceOptions};
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};

    const SHORT: Duration = Duration::from_millis(100);

    #[test]
    fn replaces_a_daemon_terminal_nobody_answers_from() {
        let tmp = tempfile::tempdir().unwrap();
        let home = BotHome::at(tmp.path()).unwrap();
        let core = MemoryCore::default();
        let launch = launch(&home, Path::new("/bin/nightherd-botd"), Some(Path::new("/bin/hc")));
        assert_eq!(launch.argv[1], "--home");
        assert_eq!(launch.argv[3..], ["--hc", "/bin/hc", "serve"]);
        for expected in ["t1", "t2"] {
            let error = ensure(&home, &core, &launch, false, SHORT).unwrap_err();
            assert!(error.to_string().contains("does not answer"), "{error}");
            let state = core.state();
            assert_eq!(state.terminals.keys().collect::<Vec<_>>(), [expected]);
        }
    }

    #[test]
    fn waits_for_a_daemon_that_waits_for_the_store() {
        let tmp = tempfile::tempdir().unwrap();
        let home = BotHome::at(tmp.path()).unwrap();
        let command = Store::try_open(&home, 0).unwrap().unwrap();
        let core = Arc::new(MemoryCore::default());
        let stop = Arc::new(AtomicBool::new(false));
        let server = {
            let (home, core, stop) = (home.clone(), core.clone(), stop.clone());
            thread::spawn(move || ipc::serve(&home, core, stop))
        };
        let done = thread::spawn(move || {
            thread::sleep(Duration::from_millis(1200));
            drop(command);
        });
        let launch = launch(&home, Path::new("/bin/nightherd-botd"), None);
        let ensured = ensure(&home, &*core, &launch, false, Duration::from_millis(500)).unwrap();
        assert!(ensured.started);
        done.join().unwrap();
        stop.store(true, Ordering::Relaxed);
        server.join().unwrap().unwrap();
    }

    #[test]
    fn leaves_a_running_daemon_alone() {
        let tmp = tempfile::tempdir().unwrap();
        let home = BotHome::at(tmp.path()).unwrap();
        let core = Arc::new(MemoryCore::default());
        let service = Service::open(&home, core.clone(), ServiceOptions::default()).unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let server = {
            let stop = stop.clone();
            thread::spawn(move || ipc::serve_service(Arc::new(service), stop))
        };
        assert!(answers(&home, Duration::from_secs(5)));
        let launch = launch(&home, Path::new("/bin/nightherd-botd"), None);
        let ensured = ensure(&home, &*core, &launch, false, SHORT).unwrap();
        assert_eq!((ensured.started, ensured.terminal), (false, None));
        let outside = ensure(&home, &*core, &launch, true, SHORT).unwrap_err();
        assert!(outside.to_string().contains("outside"), "{outside}");
        assert_eq!(core.state().started, 0);
        stop.store(true, Ordering::Relaxed);
        server.join().unwrap().unwrap();
    }
}
