//! `herdr-botd`: serve the local control endpoint, print status, or print the version.

use std::env;
use std::process;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use herdr_bot_daemon::VERSION;
use herdr_bot_daemon::ipc::{self, Request};
use herdr_bot_daemon::paths::BotHome;

const HELP: &str = "\
herdr-botd: persistent bot daemon for the Herdr app fork.

Usage:
  herdr-botd serve      listen on the local control endpoint
  herdr-botd status     ask a running daemon for status
  herdr-botd version    print the daemon version
  herdr-botd --help

Home: $HERDR_BOT_HOME, else $HERDR_APP_HOME/bots, else ~/.config/herdr-app/bots.
";

fn main() {
    let mut args = env::args().skip(1);
    match args.next().as_deref() {
        None | Some("--help" | "-h" | "help") => {
            print!("{HELP}");
        }
        Some("version" | "--version" | "-V") => {
            println!("herdr-botd {VERSION}");
        }
        Some("serve") => {
            if let Err(e) = serve() {
                eprintln!("herdr-botd: {e}");
                process::exit(1);
            }
        }
        Some("status") => {
            if let Err(e) = status() {
                eprintln!("herdr-botd: {e}");
                process::exit(1);
            }
        }
        Some(other) => {
            eprintln!("herdr-botd: unknown argument {other:?}\n\n{HELP}");
            process::exit(2);
        }
    }
}

fn serve() -> Result<(), String> {
    let home = BotHome::resolve().map_err(|e| e.to_string())?;
    home.ensure().map_err(|e| e.to_string())?;
    let stop = Arc::new(AtomicBool::new(false));
    let flag = stop.clone();
    ctrlc_or_term(flag);
    eprintln!(
        "herdr-botd {VERSION} serving {}",
        ipc::Endpoint::for_home(&home).display()
    );
    ipc::serve(&home, stop).map_err(|e| e.to_string())
}

fn status() -> Result<(), String> {
    let home = BotHome::resolve().map_err(|e| e.to_string())?;
    match ipc::call(
        &home,
        &Request {
            op: "status".into(),
        },
    ) {
        Ok(response) => {
            println!("{}", serde_json::to_string_pretty(&response).unwrap());
            if response.ok {
                Ok(())
            } else {
                Err(response.error.unwrap_or_else(|| "status failed".into()))
            }
        }
        Err(e) => Err(format!(
            "daemon is not running at {}: {e}",
            ipc::Endpoint::for_home(&home).display()
        )),
    }
}

fn ctrlc_or_term(stop: Arc<AtomicBool>) {
    let _ = std::thread::Builder::new()
        .name("herdr-botd-stop".into())
        .spawn(move || {
            // Park until the process is killed; serve() also watches the flag for tests.
            loop {
                if stop.load(Ordering::Relaxed) {
                    break;
                }
                std::thread::sleep(std::time::Duration::from_secs(60));
            }
        });
}
