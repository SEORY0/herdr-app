//! herdr-core through its `hc` command line. Everything that knows hc's
//! arguments, JSON and error kinds is in this file.
//!
//! | Call | Command |
//! | --- | --- |
//! | probe | `hc --version`, `hc server status --json` |
//! | find | `hc ls --json --label <key>=<value>` |
//! | get | `hc get --json <terminal>` |
//! | start | `hc run --json --bg [--keep] --no-parent --no-notify --cwd <dir> --label ... -- <argv>`, |
//! | | or with `--parent <terminal> [--outlive-parent]` |
//! | send | `hc send --json [--if idle] -- <terminal> <text>` |
//! | kill | `hc kill --json <terminal>` |

use serde_json::Value;
use std::env;
use std::ffi::OsString;
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Mutex, mpsc};
use std::time::{Duration, Instant};

use super::{CoreClient, CoreError, CoreInfo, Launch, Status, Terminal, TerminalRecord};

/// Long enough for hc to start a stopped core.
const CALL_TIMEOUT: Duration = Duration::from_secs(30);
/// hc holds a send for up to 60 s while a person has an unsent draft.
const SEND_TIMEOUT: Duration = Duration::from_secs(100);

/// Finds hc when first needed, so installing it later works without a restart.
pub struct HcCli {
    configured: Option<PathBuf>,
    found: Mutex<Option<CoreInfo>>,
}

impl HcCli {
    /// `configured` is used alone when given; otherwise hc is looked for on
    /// PATH and in the usual install places, like the desktop app does.
    pub fn new(configured: Option<PathBuf>) -> Self {
        Self {
            configured,
            found: Mutex::new(None),
        }
    }

    /// Uses `$HERDR_BOT_HC` when set.
    pub fn from_env() -> Self {
        let configured = env::var_os("HERDR_BOT_HC").filter(|v| !v.is_empty());
        Self::new(configured.map(PathBuf::from))
    }

    pub fn locate(&self) -> Result<CoreInfo, CoreError> {
        let mut found = self.found.lock().unwrap();
        if let Some(info) = found.as_ref().filter(|info| info.hc.is_file()) {
            return Ok(info.clone());
        }
        let candidates = match &self.configured {
            Some(path) => vec![path.clone()],
            None => candidates(),
        };
        *found = candidates.into_iter().find_map(|hc| {
            // Some window managers ship an unrelated `hc`.
            let out = run(&hc, &["--version".into()], CALL_TIMEOUT).ok()?;
            let version = out.stdout.trim().to_owned();
            (out.success && version.starts_with("hc ")).then_some(CoreInfo { hc, version })
        });
        found.clone().ok_or_else(|| {
            CoreError::Unavailable(match &self.configured {
                Some(path) => format!("{} is not herdr-core", path.display()),
                None => "herdr-core (hc) is not installed; set HERDR_BOT_HC if it is".into(),
            })
        })
    }

    fn call(&self, args: Vec<OsString>, timeout: Duration) -> Result<Value, CoreError> {
        let hc = self.locate()?.hc;
        match run(&hc, &args, timeout) {
            Ok(out) if out.success => serde_json::from_str(&out.stdout)
                .map_err(|e| CoreError::Failed(format!("hc answered something unexpected: {e}"))),
            Ok(out) => Err(refusal(&out.stderr)),
            Err(e) if e.kind() == io::ErrorKind::TimedOut => {
                Err(CoreError::Failed("hc did not answer in time".into()))
            }
            Err(e) => Err(CoreError::Unavailable(format!("cannot run hc: {e}"))),
        }
    }
}

impl CoreClient for HcCli {
    fn probe(&self) -> Result<CoreInfo, CoreError> {
        let info = self.locate()?;
        self.call(
            ["server", "status", "--json"].map(OsString::from).into(),
            CALL_TIMEOUT,
        )?;
        Ok(info)
    }

    fn find(&self, label: &str, value: &str) -> Result<Option<Terminal>, CoreError> {
        let args = ["ls", "--json", "--label", &format!("{label}={value}")];
        let list = self.call(args.map(OsString::from).into(), CALL_TIMEOUT)?;
        Ok(first_terminal(&list))
    }

    fn get(&self, address: &str) -> Result<Option<TerminalRecord>, CoreError> {
        let args = ["get", "--json", address].map(OsString::from);
        match self.call(args.into(), CALL_TIMEOUT) {
            Ok(terminal) => Ok(Some(record(&terminal))),
            // The kind that `not_found` has here.
            Err(CoreError::NotReady(_)) => Ok(None),
            Err(e) => Err(e),
        }
    }

    fn start(&self, launch: &Launch) -> Result<String, CoreError> {
        let started = self.call(run_args(launch), CALL_TIMEOUT)?;
        let address = started["address"].as_str().map(str::to_owned);
        address.ok_or_else(|| CoreError::Failed("hc run gave no address".into()))
    }

    fn send(&self, terminal: &Terminal, text: &str) -> Result<(), CoreError> {
        self.call(send_args(terminal, text), SEND_TIMEOUT).map(drop)
    }

    fn kill(&self, address: &str) -> Result<(), CoreError> {
        let args = ["kill", "--json", address].map(OsString::from);
        self.call(args.into(), CALL_TIMEOUT).map(drop)
    }
}

/// `hc run` for a launch. `--no-parent`: started from the daemon's own
/// terminal, bots would otherwise end with it.
pub fn run_args(launch: &Launch) -> Vec<OsString> {
    let mut args: Vec<OsString> = ["run", "--json", "--bg"].map(OsString::from).into();
    if launch.keep {
        args.push("--keep".into());
    }
    match &launch.parent {
        Some(parent) => {
            args.extend(["--parent".into(), parent.into()]);
            if launch.outlive_parent {
                args.push("--outlive-parent".into());
            }
        }
        None => args.push("--no-parent".into()),
    }
    args.extend(["--no-notify".into(), "--cwd".into(), launch.cwd.clone().into()]);
    for (key, value) in &launch.labels {
        args.extend(["--label".into(), format!("{key}={value}").into()]);
    }
    args.push("--".into());
    args.extend(launch.argv.iter().map(OsString::from));
    args
}

/// Core checks `--if idle` when it types, after waiting out a person's draft.
/// It has no such check for `done`, so there only `blocked` is refused.
fn send_args(terminal: &Terminal, text: &str) -> Vec<OsString> {
    let mut args = vec!["send", "--json"];
    if terminal.status == Status::Idle {
        args.extend(["--if", "idle"]);
    }
    args.extend(["--", &terminal.address, text]);
    args.into_iter().map(OsString::from).collect()
}

/// The first live terminal of `hc ls --json` on this machine (others are `machine/t7`).
fn first_terminal(list: &Value) -> Option<Terminal> {
    let mut terminals = list["terminals"].as_array()?.iter();
    terminals.find_map(|t| {
        let address = t["address"].as_str().filter(|a| !a.contains('/'))?;
        // `ls` gives the word alone; full records have an object.
        let word = t["status"].as_str().or_else(|| t["status"]["state"].as_str());
        (t["state"] == "live").then(|| Terminal {
            address: address.to_owned(),
            status: Status::from_word(word),
        })
    })
}

/// The parts of `hc get --json` that say whose a terminal is.
fn record(terminal: &Value) -> TerminalRecord {
    let labels = terminal["labels"].as_object().into_iter().flatten();
    TerminalRecord {
        labels: labels.filter_map(|(k, v)| Some((k.clone(), v.as_str()?.to_owned()))).collect(),
        parent: terminal["parent"].as_str().map(str::to_owned),
    }
}

/// hc's `{"error":{"kind","message","hint"}}` on stderr.
fn refusal(stderr: &str) -> CoreError {
    let error = stderr
        .lines()
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .find_map(|v| v.get("error").cloned())
        .unwrap_or_default();
    let message = match (error["message"].as_str(), error["hint"].as_str()) {
        (Some(message), Some(hint)) if !hint.is_empty() => format!("{message} ({hint})"),
        (Some(message), _) => message.to_owned(),
        _ => format!("hc failed: {}", stderr.trim()),
    };
    match error["kind"].as_str() {
        Some("unavailable" | "needs_update") => CoreError::Unavailable(message),
        Some("blocked" | "status_mismatch" | "finished" | "not_found") => {
            CoreError::NotReady(message)
        }
        _ => CoreError::Failed(message),
    }
}

/// Where the desktop app looks too (src/core_bin.rs).
fn candidates() -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = env::var_os("PATH")
        .map(|path| env::split_paths(&path).collect())
        .unwrap_or_default();
    let home = env::var_os("HOME").or_else(|| env::var_os("USERPROFILE"));
    let home = home.map(PathBuf::from).unwrap_or_default();
    if cfg!(windows) {
        let local = env::var_os("LOCALAPPDATA").map(PathBuf::from);
        let local = local.unwrap_or_else(|| home.join("AppData/Local"));
        dirs.push(local.join("Programs/herdr-core"));
    } else {
        dirs.extend([
            home.join(".local/bin"),
            "/opt/homebrew/bin".into(),
            "/usr/local/bin".into(),
            home.join(".local/share/mise/shims"),
            home.join(".nix-profile/bin"),
            "/run/current-system/sw/bin".into(),
        ]);
        if cfg!(target_os = "macos") {
            dirs.push(home.join(".local/share/herdr-core/current/Contents/MacOS"));
        }
    }
    dirs.push(home.join(".cargo/bin"));
    let names = ["herdr-core", "hc"].map(|name| format!("{name}{}", env::consts::EXE_SUFFIX));
    dirs.iter()
        .filter(|dir| dir.is_absolute())
        .flat_map(|dir| names.iter().map(|name| dir.join(name)))
        .filter(|path| path.is_file())
        .collect()
}

struct Output {
    success: bool,
    stdout: String,
    stderr: String,
}

/// Runs hc to its end, or ends it after `timeout`.
fn run(hc: &Path, args: &[OsString], timeout: Duration) -> io::Result<Output> {
    let mut command = Command::new(hc);
    command
        .args(args)
        // Inside a core terminal hc would tag messages as coming from the daemon's.
        .env_remove("HC_TERMINAL_ID")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // CREATE_NO_WINDOW: no console flashes up for each call.
        command.creation_flags(0x0800_0000);
    }
    let mut child = command.spawn()?;
    let stdout = drain(child.stdout.take());
    let stderr = drain(child.stderr.take());
    let deadline = Instant::now() + timeout;
    let status = loop {
        if let Some(status) = child.try_wait()? {
            break status;
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Err(io::ErrorKind::TimedOut.into());
        }
        std::thread::sleep(Duration::from_millis(10));
    };
    // A core that this call started may hold the pipes open: don't wait for their end forever.
    let text = |pipe: mpsc::Receiver<Vec<u8>>| {
        let mut bytes = Vec::new();
        while let Ok(chunk) = pipe.recv_timeout(Duration::from_millis(500)) {
            bytes.extend(chunk);
        }
        String::from_utf8_lossy(&bytes).into_owned()
    };
    Ok(Output {
        success: status.success(),
        stdout: text(stdout),
        stderr: text(stderr),
    })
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

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn terminal(status: Status) -> Terminal {
        Terminal {
            address: "t7".into(),
            status,
        }
    }

    #[test]
    fn run_args_keep_the_terminal_and_cut_the_parent() {
        let launch = Launch {
            argv: vec!["claude".into(), "--model".into(), "opus".into()],
            cwd: "/work".into(),
            labels: [("herdr.bot".to_owned(), "a".to_owned())].into(),
            keep: true,
            ..Default::default()
        };
        assert_eq!(
            run_args(&launch),
            [
                "run", "--json", "--bg", "--keep", "--no-parent", "--no-notify", "--cwd", "/work",
                "--label", "herdr.bot=a", "--", "claude", "--model", "opus"
            ]
        );
        let mut child = Launch { parent: Some("t3".into()), keep: false, labels: Default::default(), ..launch };
        assert_eq!(run_args(&child)[..8], ["run", "--json", "--bg", "--parent", "t3", "--no-notify", "--cwd", "/work"]);
        child.outlive_parent = true;
        assert_eq!(run_args(&child)[3..6], ["--parent", "t3", "--outlive-parent"]);
    }

    #[test]
    fn send_guards_idle_and_passes_text_verbatim() {
        assert_eq!(
            send_args(&terminal(Status::Idle), "--force\nx"),
            ["send", "--json", "--if", "idle", "--", "t7", "--force\nx"]
        );
        assert_eq!(
            send_args(&terminal(Status::Done), "hi"),
            ["send", "--json", "--", "t7", "hi"]
        );
    }

    #[test]
    fn ls_picks_a_live_terminal_here() {
        let list = json!({"terminals": [
            {"address": "vps/t1", "state": "live", "status": "idle"},
            {"address": "t2", "state": "finished"},
            {"address": "t7", "state": "live", "status": "idle"},
        ], "hidden_finished": 0});
        assert_eq!(first_terminal(&list), Some(terminal(Status::Idle)));
        let silent = json!({"terminals": [{"address": "t7", "state": "live"}]});
        assert_eq!(first_terminal(&silent), Some(terminal(Status::Unknown)));
        let record = json!({"terminals": [
            {"address": "t7", "state": "live", "status": {"state": "blocked"}}
        ]});
        assert_eq!(first_terminal(&record), Some(terminal(Status::Blocked)));
        assert_eq!(first_terminal(&json!({"terminals": []})), None);
    }

    #[test]
    fn error_kinds_say_whether_to_wait_or_count_a_failure() {
        let error = |kind: &str| {
            refusal(&json!({"error": {"kind": kind, "message": "m", "hint": "h"}}).to_string())
        };
        assert_eq!(error("blocked"), CoreError::NotReady("m (h)".into()));
        assert_eq!(error("status_mismatch"), CoreError::NotReady("m (h)".into()));
        assert_eq!(error("unavailable"), CoreError::Unavailable("m (h)".into()));
        assert_eq!(error("spawn_failed"), CoreError::Failed("m (h)".into()));
        assert_eq!(
            refusal("boom\n"),
            CoreError::Failed("hc failed: boom".into())
        );
    }

    #[test]
    fn a_missing_hc_is_unavailable() {
        let tmp = tempfile::tempdir().unwrap();
        let hc = HcCli::new(Some(tmp.path().join("hc")));
        assert!(matches!(hc.probe(), Err(CoreError::Unavailable(_))));
        let found = hc.find("herdr.bot", "a");
        assert!(matches!(found, Err(CoreError::Unavailable(_))));
    }

    /// The process plumbing, against a script that answers as hc does.
    #[cfg(unix)]
    #[test]
    fn talks_to_an_hc_process() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("hc");
        let script = r#"#!/bin/sh
printf '%s\n' "$@" >>"$0.log"
case "$1" in
  --version) echo "hc 0.1.23" ;;
  server) echo '{"pid":1}' ;;
  ls) echo '{"terminals":[{"address":"t3","state":"live","status":"idle"}]}' ;;
  run) echo '{"address":"t4","state":"live"}' ;;
  send) echo '{"error":{"kind":"blocked","message":"t3 is blocked","hint":""}}' >&2; exit 9 ;;
esac
"#;
        // Copied by another process: a write handle here could leak into a
        // child of a parallel test, and running the script would fail as busy.
        let source = tmp.path().join("source");
        std::fs::write(&source, script).unwrap();
        let copy = Command::new("cp").args([&source, &path]).status();
        assert!(copy.unwrap().success());
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        let hc = HcCli::new(Some(path.clone()));
        assert_eq!(hc.probe().unwrap().version, "hc 0.1.23");
        let found = hc.find("herdr.bot", "a").unwrap().unwrap();
        assert_eq!(found.address, "t3");
        let launch = Launch {
            argv: vec!["claude".into()],
            cwd: "/".into(),
            ..Default::default()
        };
        assert_eq!(hc.start(&launch).unwrap(), "t4");
        assert_eq!(
            hc.send(&found, "hello there"),
            Err(CoreError::NotReady("t3 is blocked".into()))
        );
        let log = std::fs::read_to_string(tmp.path().join("hc.log")).unwrap();
        assert!(log.contains("--label\nherdr.bot=a\n"), "{log}");
        assert!(log.ends_with("--if\nidle\n--\nt3\nhello there\n"), "{log}");
    }

    #[cfg(unix)]
    #[test]
    fn a_hanging_process_is_ended() {
        let started = Instant::now();
        let args = ["10".into()];
        let result = run(Path::new("/bin/sleep"), &args, Duration::from_millis(50));
        assert_eq!(result.err().unwrap().kind(), io::ErrorKind::TimedOut);
        assert!(started.elapsed() < Duration::from_secs(5));
    }
}
