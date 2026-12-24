//! What the daemon needs from herdr-core, behind a trait so everything above
//! it runs without one. [`hc::HcCli`] is the real backend.

use serde::Serialize;
use std::collections::BTreeMap;
use std::fmt;
use std::path::PathBuf;

pub mod hc;
pub mod memory;

/// `herdr.bot=<id>` marks a bot's terminal.
pub const BOT_LABEL: &str = "herdr.bot";
/// `herdr.task=<id>` marks a subagent's terminal.
pub const TASK_LABEL: &str = "herdr.task";
/// Terminals a client starts begin as seen (docs/labels.md).
pub const SEEN_LABEL: &str = "herdr.seen";
/// `herdr.botd=<instance>` marks the daemon's own terminal.
pub const DAEMON_LABEL: &str = "herdr.botd";

/// The status word a terminal's program reports.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Status {
    Working,
    Blocked,
    Done,
    Idle,
    /// Needs a person, like `blocked`.
    Error,
    /// It reports nothing: still starting, not an agent, or a plain shell that
    /// core put in place of a lost program.
    Unknown,
}

impl Status {
    pub fn from_word(word: Option<&str>) -> Self {
        match word {
            Some("working") => Status::Working,
            Some("blocked") => Status::Blocked,
            Some("done") => Status::Done,
            Some("idle") => Status::Idle,
            Some("error") => Status::Error,
            _ => Status::Unknown,
        }
    }

    /// Whether typing a prompt now interrupts nothing.
    pub fn ready(self) -> bool {
        matches!(self, Status::Idle | Status::Done)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Terminal {
    pub address: String,
    pub status: Status,
}

/// More about one terminal: enough to tell whose it is.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TerminalRecord {
    pub labels: BTreeMap<String, String>,
    /// The terminal it was started from.
    pub parent: Option<String>,
    /// A plain shell waits in it with nothing running, as after a reboot: core
    /// keeps the terminal, but not the program.
    pub bare_shell: bool,
}

/// Whether this starts nothing but a shell.
pub fn is_bare_shell(argv: &[String]) -> bool {
    let Some((program, args)) = argv.split_first() else { return false };
    let name = program.rsplit(['/', '\\']).next().unwrap_or(program).trim_start_matches('-');
    let name = name.strip_suffix(".exe").unwrap_or(name);
    ["sh", "bash", "zsh", "fish", "dash", "ksh", "nu", "pwsh", "powershell", "cmd"].contains(&name)
        && args.iter().all(|arg| ["-l", "-i", "-li", "-il", "--login", "-NoLogo"].contains(&arg.as_str()))
}

/// A live terminal as [`CoreClient::watch`] shows it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Seen {
    pub address: String,
    pub status: Status,
    pub labels: BTreeMap<String, String>,
}

/// What happens to terminals.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CoreEvent {
    /// All there are, at the start and after some events were missed.
    Snapshot(Vec<Seen>),
    Started(Seen),
    Status { address: String, status: Status },
    /// All labels it has now.
    Labels { address: String, labels: BTreeMap<String, String> },
    Exited { address: String, reason: String, exit_code: Option<i64> },
    Removed { address: String },
}

/// A program to start in a terminal of its own.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Launch {
    pub argv: Vec<String>,
    pub cwd: PathBuf,
    pub labels: BTreeMap<String, String>,
    /// Core brings the terminal back after a crash or reboot.
    pub keep: bool,
    /// The terminal it belongs to, and ends with unless it outlives that.
    pub parent: Option<String>,
    pub outlive_parent: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct CoreInfo {
    pub hc: PathBuf,
    pub version: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CoreError {
    /// No hc, no running core, or it can't take the call now. Nothing happened.
    Unavailable(String),
    /// The terminal can't take a prompt now. Nothing was typed.
    NotReady(String),
    /// The call failed.
    Failed(String),
}

impl fmt::Display for CoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let (CoreError::Unavailable(message)
        | CoreError::NotReady(message)
        | CoreError::Failed(message)) = self;
        f.write_str(message)
    }
}

impl std::error::Error for CoreError {}

pub trait CoreClient: Send + Sync {
    /// Whether core can be reached, without starting it.
    fn probe(&self) -> Result<CoreInfo, CoreError>;
    /// The live terminal on this machine with this label.
    fn find(&self, label: &str, value: &str) -> Result<Option<Terminal>, CoreError>;
    /// One terminal by its address, also a finished one.
    fn get(&self, address: &str) -> Result<Option<TerminalRecord>, CoreError>;
    /// Starts a program and returns its terminal's address.
    fn start(&self, launch: &Launch) -> Result<String, CoreError>;
    /// Types `text` and submits it, unless the program is busy.
    fn send(&self, terminal: &Terminal, text: &str) -> Result<(), CoreError>;
    fn kill(&self, address: &str) -> Result<(), CoreError>;
    /// Passes on what happens until `each` returns `false` or core goes away.
    /// Now and then `each` gets nothing, so that it can end this.
    fn watch(&self, _each: &mut dyn FnMut(Option<CoreEvent>) -> bool) -> Result<(), CoreError> {
        Err(CoreError::Unavailable("this core tells of nothing".into()))
    }
}
