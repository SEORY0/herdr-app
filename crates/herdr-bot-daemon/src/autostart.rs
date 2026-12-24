//! Starting the daemon when the person logs in, by the system's own means: an
//! agent of launchd on macOS, a timer of the person's systemd on Linux. Both
//! run `core ensure` then and every few minutes, which does nothing while the
//! daemon is up. What routines do at which time stays the daemon's business.

use serde::Serialize;
use std::env;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

use crate::files::write_atomic;
use crate::paths::BotHome;
use crate::process;

/// How often it looks whether the daemon is still up.
const EVERY_S: u32 = 300;
const TOOL_TIMEOUT: Duration = Duration::from_secs(20);
/// Used instead of launchctl or systemctl, for tests.
const TOOL_VAR: &str = "HERDR_BOT_SERVICE_TOOL";
/// Which core the terminals are in, when it is not the usual one, and where
/// programs are found: the system starts it with a short PATH.
const PASSED_ON: [&str; 4] = ["PATH", "HC_SESSION", "XDG_STATE_HOME", "HERDR_BOT_HC"];

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Status {
    /// Whether this system has a way that is built.
    pub supported: bool,
    pub enabled: bool,
    /// The file that says so.
    pub path: Option<PathBuf>,
}

/// What the system is to run, and how it is told.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Plan {
    /// The first one is what `status` looks for.
    pub files: Vec<(PathBuf, String)>,
    /// Each may fail: there may be nothing to turn off yet.
    pub before: Vec<Vec<String>>,
    pub enable: Vec<Vec<String>>,
}

pub fn status(home: &BotHome) -> Status {
    let path = files(home).into_iter().next();
    Status { supported: path.is_some(), enabled: path.as_ref().is_some_and(|path| path.is_file()), path }
}

/// `exe` and `hc` are the ones to run at login.
pub fn plan(home: &BotHome, exe: &Path, hc: Option<&Path>) -> io::Result<Plan> {
    let text = |path: &Path| path.to_string_lossy().into_owned();
    let mut argv = vec![text(exe), "--home".into(), text(home.root())];
    if let Some(hc) = hc {
        argv.extend(["--hc".into(), text(hc)]);
    }
    argv.extend(["core", "ensure"].map(String::from));
    let vars: Vec<_> = PASSED_ON.iter().filter_map(|name| Some((*name, env::var(name).ok().filter(|v| !v.is_empty())?))).collect();
    let mut paths = files(home).into_iter();
    let name = name(home);
    if cfg!(target_os = "macos") {
        let path = paths.next().ok_or_else(no_home)?;
        let domain = format!("gui/{}", uid());
        return Ok(Plan {
            before: vec![words(&["bootout", &format!("{domain}/{name}")]), words(&["enable", &format!("{domain}/{name}")])],
            enable: vec![words(&["bootstrap", &domain, &text(&path)])],
            files: vec![(path, plist(&name, &argv, &vars))],
        });
    }
    if cfg!(target_os = "linux") {
        let (timer, service) = paths.next().zip(paths.next()).ok_or_else(no_home)?;
        let unit = format!("{name}.timer");
        return Ok(Plan {
            files: vec![(timer, timer_unit()), (service, service_unit(&argv, &vars))],
            before: vec![],
            enable: vec![words(&["--user", "daemon-reload"]), words(&["--user", "enable", "--now", &unit])],
        });
    }
    Err(io::Error::new(io::ErrorKind::Unsupported, "starting at login is not built for this system yet; run nightherd-botd core ensure from its own startup folder"))
}

pub fn enable(plan: &Plan) -> io::Result<()> {
    for (path, text) in &plan.files {
        if let Some(dir) = path.parent() {
            fs::create_dir_all(dir)?;
        }
        write_atomic(path, text.as_bytes())?;
    }
    for args in &plan.before {
        let _ = tool(args);
    }
    let told = plan.enable.iter().try_for_each(|args| tool(args));
    if told.is_err() {
        // On again only when the system knows of it.
        for (path, _) in &plan.files {
            let _ = fs::remove_file(path);
        }
    }
    told
}

/// Leaves a running daemon alone.
pub fn disable(home: &BotHome) -> io::Result<()> {
    let name = name(home);
    let off = match cfg!(target_os = "macos") {
        true => words(&["bootout", &format!("gui/{}/{name}", uid())]),
        false => words(&["--user", "disable", "--now", &format!("{name}.timer")]),
    };
    // It may be off already. Without the file it is so after the next login.
    let _ = tool(&off);
    for path in files(home) {
        match fs::remove_file(path) {
            Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(e),
            _ => {}
        }
    }
    if cfg!(target_os = "linux") {
        let _ = tool(&words(&["--user", "daemon-reload"]));
    }
    Ok(())
}

/// One for each home, like the daemon's own terminal.
fn name(home: &BotHome) -> String {
    format!("dev.nightherd.botd-{}", home.instance_id())
}

fn files(home: &BotHome) -> Vec<PathBuf> {
    let name = name(home);
    let user = env::var_os("HOME").filter(|home| !home.is_empty()).map(PathBuf::from);
    if cfg!(target_os = "macos") {
        return user.map(|user| user.join("Library/LaunchAgents").join(format!("{name}.plist"))).into_iter().collect();
    }
    if cfg!(target_os = "linux") {
        let config = env::var_os("XDG_CONFIG_HOME").filter(|dir| !dir.is_empty()).map(PathBuf::from);
        let units = config.or(user.map(|user| user.join(".config"))).map(|dir| dir.join("systemd/user"));
        return units.into_iter().flat_map(|dir| ["timer", "service"].map(|kind| dir.join(format!("{name}.{kind}")))).collect();
    }
    Vec::new()
}

fn tool(args: &[String]) -> io::Result<()> {
    let program = env::var_os(TOOL_VAR).filter(|v| !v.is_empty());
    let program = program.unwrap_or_else(|| if cfg!(target_os = "macos") { "launchctl" } else { "systemctl" }.into());
    let out = process::run(Command::new(&program).args(args), TOOL_TIMEOUT)?;
    if out.success {
        return Ok(());
    }
    let said = [out.stderr.trim(), out.stdout.trim()].into_iter().find(|text| !text.is_empty()).unwrap_or("it did not say why").to_owned();
    Err(io::Error::other(format!("{} {}: {said}", program.to_string_lossy(), args.join(" "))))
}

/// `AbandonProcessGroup`: launchd would end core and the daemon with the command that started them.
fn plist(name: &str, argv: &[String], vars: &[(&str, String)]) -> String {
    let string = |text: &str| format!("<string>{}</string>", escaped(text));
    let args: String = argv.iter().map(|arg| format!("\t\t{}\n", string(arg))).collect();
    let vars: String = vars.iter().map(|(key, value)| format!("\t\t<key>{key}</key>\n\t\t{}\n", string(value))).collect();
    let vars = if vars.is_empty() { vars } else { format!("\t<key>EnvironmentVariables</key>\n\t<dict>\n{vars}\t</dict>\n") };
    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
         <!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n\
         <plist version=\"1.0\">\n<dict>\n\
         \t<key>Label</key>\n\t{}\n\
         \t<key>ProgramArguments</key>\n\t<array>\n{args}\t</array>\n{vars}\
         \t<key>RunAtLoad</key>\n\t<true/>\n\
         \t<key>StartInterval</key>\n\t<integer>{EVERY_S}</integer>\n\
         \t<key>AbandonProcessGroup</key>\n\t<true/>\n\
         \t<key>ProcessType</key>\n\t<string>Background</string>\n\
         </dict>\n</plist>\n",
        string(name)
    )
}

fn escaped(text: &str) -> String {
    text.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}

/// `KillMode=process`: systemd, too, would end what the command started.
fn service_unit(argv: &[String], vars: &[(&str, String)]) -> String {
    let argv: Vec<_> = argv.iter().map(|arg| unit_word(arg)).collect();
    let vars: String = vars.iter().map(|(key, value)| format!("Environment={}\n", unit_word(&format!("{key}={value}")))).collect();
    format!("[Unit]\nDescription=Starts the Nightherd bots\n\n[Service]\nType=oneshot\nKillMode=process\n{vars}ExecStart={}\n", argv.join(" "))
}

fn timer_unit() -> String {
    format!("[Unit]\nDescription=Keeps the Nightherd bots up\n\n[Timer]\nOnStartupSec=10\nOnUnitInactiveSec={EVERY_S}\n\n[Install]\nWantedBy=timers.target\n")
}

fn unit_word(word: &str) -> String {
    format!("\"{}\"", word.replace('\\', "\\\\").replace('"', "\\\"").replace('%', "%%").replace('$', "$$"))
}

fn words(words: &[&str]) -> Vec<String> {
    words.iter().map(|word| word.to_string()).collect()
}

fn no_home() -> io::Error {
    io::Error::new(io::ErrorKind::NotFound, "cannot start at login: HOME is not set")
}

fn uid() -> u32 {
    #[cfg(unix)]
    return unsafe { libc::getuid() };
    #[cfg(not(unix))]
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    fn argv() -> Vec<String> {
        words(&["/opt/a & b/nightherd-botd", "--home", "/h/50% \"x\"", "core", "ensure"])
    }

    #[test]
    fn the_agent_of_launchd_keeps_what_it_started() {
        let text = plist("dev.nightherd.botd-1", &argv(), &[("HC_SESSION", "s<1>".into())]);
        for part in [
            "<string>/opt/a &amp; b/nightherd-botd</string>",
            "<key>HC_SESSION</key>\n\t\t<string>s&lt;1&gt;</string>",
            "<key>AbandonProcessGroup</key>\n\t<true/>",
            "<key>RunAtLoad</key>\n\t<true/>",
            "<integer>300</integer>",
        ] {
            assert!(text.contains(part), "{part}\n{text}");
        }
        assert!(!plist("x", &argv(), &[]).contains("EnvironmentVariables"));
        #[cfg(target_os = "macos")]
        {
            let tmp = tempfile::tempdir().unwrap();
            let file = tmp.path().join("a.plist");
            fs::write(&file, &text).unwrap();
            let out = process::run(Command::new("plutil").arg("-lint").arg(&file), TOOL_TIMEOUT).unwrap();
            assert!(out.success, "{}{}", out.stdout, out.stderr);
        }
    }

    #[test]
    fn the_units_of_systemd_quote_what_they_run() {
        let text = service_unit(&argv(), &[("HC_SESSION", "s".into())]);
        assert!(text.contains(r#"ExecStart="/opt/a & b/nightherd-botd" "--home" "/h/50%% \"x\"" "core" "ensure""#), "{text}");
        assert!(text.contains("Environment=\"HC_SESSION=s\"") && text.contains("KillMode=process"), "{text}");
        assert!(timer_unit().contains("OnUnitInactiveSec=300"));
    }
}
