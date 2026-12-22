use std::process::{Command, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::{Duration, Instant};

use herdr_bot_daemon::ipc::{self, Request};
use herdr_bot_daemon::paths::BotHome;

fn bin() -> Command {
    Command::new(env!("CARGO_BIN_EXE_herdr-botd"))
}

#[test]
fn version_and_help_print() {
    let version = bin().arg("version").output().unwrap();
    assert!(version.status.success());
    let text = String::from_utf8_lossy(&version.stdout);
    assert!(text.starts_with("herdr-botd "), "{text}");

    let help = bin().arg("--help").output().unwrap();
    assert!(help.status.success());
    let text = String::from_utf8_lossy(&help.stdout);
    assert!(text.contains("serve"));
    assert!(text.contains("status"));
}

#[test]
fn status_talks_to_a_running_daemon() {
    let tmp = tempfile::tempdir().unwrap();
    let home = BotHome::from_vars(Some(tmp.path().to_path_buf()), None, None, None).unwrap();
    home.ensure().unwrap();
    let stop = Arc::new(AtomicBool::new(false));
    let server_home = home.clone();
    let server_stop = stop.clone();
    let server = thread::spawn(move || ipc::serve(&server_home, server_stop));

    let start = Instant::now();
    loop {
        if ipc::call(&home, &Request { op: "ping".into() }).is_ok() {
            break;
        }
        if start.elapsed() > Duration::from_secs(3) {
            panic!("daemon did not start");
        }
        thread::sleep(Duration::from_millis(20));
    }

    let output = bin()
        .arg("status")
        .env("HERDR_BOT_HOME", tmp.path())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .unwrap();
    stop.store(true, Ordering::Relaxed);
    let finished = thread::spawn(move || server.join().unwrap());
    let start = Instant::now();
    while !finished.is_finished() {
        if start.elapsed() > Duration::from_secs(3) {
            panic!("daemon did not stop after the stop flag");
        }
        thread::sleep(Duration::from_millis(20));
    }
    finished.join().unwrap().unwrap();

    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let body: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(body["ok"], true);
    assert_eq!(body["home"], tmp.path().to_string_lossy().as_ref());
}
