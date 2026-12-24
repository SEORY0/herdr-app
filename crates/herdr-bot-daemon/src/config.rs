//! Per-bot `bot.json`: a versioned schema that still reads Phase 0 manifests.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::BTreeMap;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use crate::files::write_atomic;
use crate::mentions;
use crate::paths::{BotPaths, validate_bot_id};
use crate::replies::{CLAUDE, CODEX, GROK};
use crate::tasks::approves_itself;

/// The `bot.json` schema this build writes. Phase 0 files carry no version and read as 0.
pub const CONFIG_VERSION: u32 = 1;
pub const DEFAULT_HARNESS: &str = "claude";
pub const DEFAULT_REFLECT_EVERY: u32 = 20;
const MAX_ABOUT_CHARS: usize = 200;
/// Programs that can take a coding job. Only the first two can also be bots:
/// they report their answers by themselves.
pub const CODING_AGENTS: [&str; 3] = [CLAUDE, CODEX, GROK];
/// Labels bots cannot set: the daemon puts them on terminals itself, the
/// bots' and its own.
pub const RESERVED_LABELS: [&str; 4] = [
    crate::core::BOT_LABEL,
    crate::core::SEEN_LABEL,
    crate::core::DAEMON_LABEL,
    crate::core::TASK_LABEL,
];

/// On-disk identity and launch settings for one bot.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct BotConfig {
    #[serde(default)]
    pub version: u32,
    pub id: String,
    pub name: String,
    /// `claude`, `codex`, or any name when `command` says what to run.
    #[serde(default = "default_harness")]
    pub harness: String,
    /// The program and its arguments, used exactly as given instead of the harness's own.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// What it may do without asking the person first.
    #[serde(default)]
    pub autonomy: Autonomy,
    /// Where the harness starts; the bot's own directory when unset.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub working_directory: Option<PathBuf>,
    /// Extra labels for the bot's terminal.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub labels: BTreeMap<String, String>,
    /// What happens to changes the bot proposes to its memory.
    #[serde(default)]
    pub memory_updates: MemoryUpdates,
    /// After how many turns the bot is asked what is worth remembering; 0 for never.
    #[serde(default = "default_reflect_every")]
    pub reflect_every: u32,
    /// What it is for, in a line: for lists, and for the main bot, which passes
    /// work on by it. The bot itself is not told.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub about: Option<String>,
    /// The color it is shown in: a word the app knows, or `#rrggbb`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    /// The shape it is drawn in: a word the app knows. One that it doesn't know
    /// may come from a newer app, and stays.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shape: Option<String>,
    /// Which of the app's skills it has beside its own: ids of packs in `library`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub packs: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<String>,
    /// Fields this build doesn't know, kept when the file is rewritten.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MemoryUpdates {
    /// Each waits for the person.
    #[default]
    Review,
    /// Made at once, unless the guard finds something. New skills still wait.
    Auto,
    /// The bot proposes nothing and is not asked to.
    Off,
}

/// How far a bot goes before it asks the person, in its harness's own terms.
/// None of these makes it approve everything: that takes a `command`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Autonomy {
    /// As the harness starts by itself.
    #[default]
    Ask,
    /// It changes files where it works, and asks for the rest.
    Edits,
    /// The harness's own reviewer decides what the person has to see.
    Auto,
}

/// The Phase 0 name for [`BotConfig`].
pub type BotManifest = BotConfig;

fn default_harness() -> String {
    DEFAULT_HARNESS.into()
}

fn default_reflect_every() -> u32 {
    DEFAULT_REFLECT_EVERY
}

impl BotConfig {
    pub fn new(id: impl Into<String>, name: impl Into<String>) -> io::Result<Self> {
        let config = Self {
            version: CONFIG_VERSION,
            id: id.into(),
            name: name.into(),
            harness: default_harness(),
            command: None,
            model: None,
            autonomy: Autonomy::default(),
            working_directory: None,
            labels: BTreeMap::new(),
            memory_updates: MemoryUpdates::default(),
            reflect_every: DEFAULT_REFLECT_EVERY,
            about: None,
            color: None,
            shape: None,
            packs: Vec::new(),
            created_at: None,
            updated_at: None,
            extra: Map::new(),
        };
        validate_bot_id(&config.id)?;
        Ok(config)
    }

    /// Reads any version up to this build's and upgrades it in memory; the file
    /// changes on the next save.
    pub fn load(path: &Path) -> io::Result<Self> {
        let text = fs::read_to_string(path)?;
        let mut config: Self = serde_json::from_str(&text).map_err(invalid_data)?;
        if config.version > CONFIG_VERSION {
            return Err(invalid_data(format!(
                "{} has version {}; this nightherd-botd reads up to {CONFIG_VERSION}",
                path.display(),
                config.version
            )));
        }
        own_id(&config.id)?;
        config.version = CONFIG_VERSION;
        Ok(config)
    }

    pub fn save(&self, path: &Path) -> io::Result<()> {
        validate_bot_id(&self.id)?;
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        let mut text = serde_json::to_string_pretty(self).map_err(invalid_data)?;
        text.push('\n');
        write_atomic(path, text.as_bytes())
    }

    pub fn write_into(&self, paths: &BotPaths) -> io::Result<()> {
        if paths.id != self.id {
            return Err(invalid("manifest id does not match bot directory"));
        }
        paths.ensure_layout()?;
        self.save(&paths.manifest)
    }

    /// Whether the settings make sense together, before they are written.
    pub fn validate(&self) -> io::Result<()> {
        if self.command.is_none() && !is_known_harness(&self.harness) {
            return Err(invalid(format!(
                "unknown harness {:?}: use claude or codex, or give a command",
                self.harness
            )));
        }
        self.validate_job()
    }

    /// The same for a job, which more programs can do.
    pub fn validate_job(&self) -> io::Result<()> {
        own_id(&self.id)?;
        if self.name.trim().is_empty() || self.name.chars().any(char::is_control) {
            return Err(invalid("a bot needs a name of printable text"));
        }
        let program = self.command.as_ref().map(|command| command.first());
        if program.is_some_and(|program| program.is_none_or(|program| program.is_empty())) {
            return Err(invalid("command needs a program"));
        }
        self.argv()?;
        if self.command.is_some() && self.autonomy != Autonomy::Ask {
            return Err(invalid("a command has no levels of autonomy; it brings its own options"));
        }
        if self.about.as_ref().is_some_and(|about| about.chars().any(char::is_control) || about.chars().count() > MAX_ABOUT_CHARS) {
            return Err(invalid(format!("what a bot is for is one line of at most {MAX_ABOUT_CHARS} characters")));
        }
        if self.color.as_ref().is_some_and(|color| !is_color(color)) {
            return Err(invalid("a color is a word such as teal, or #rrggbb"));
        }
        if self.shape.as_ref().is_some_and(|shape| !is_word(shape)) {
            return Err(invalid("a shape is a word such as star"));
        }
        let dir = self.working_directory.as_ref();
        if let Some(dir) = dir.filter(|dir| !dir.is_absolute()) {
            return Err(invalid(format!(
                "working directory {} is not absolute",
                dir.display()
            )));
        }
        for (key, value) in &self.labels {
            if key.is_empty() || key.contains('=') || key.chars().any(char::is_control) {
                return Err(invalid(format!("invalid label name {key:?}")));
            }
            if value.is_empty() || value.chars().any(char::is_control) {
                return Err(invalid(format!("invalid value for label {key:?}")));
            }
            if RESERVED_LABELS.contains(&key.as_str()) {
                return Err(invalid(format!("label {key} belongs to the daemon")));
            }
        }
        Ok(())
    }

    /// What to run in the bot's terminal. A custom `command` is used as is, so
    /// `model` only reaches the harnesses whose flags are known.
    pub fn argv(&self) -> io::Result<Vec<String>> {
        if let Some(command) = &self.command {
            return Ok(command.clone());
        }
        let mut argv = harness_argv(&self.harness)
            .ok_or_else(|| invalid(format!("unknown program {:?}: use {}, or give a command", self.harness, CODING_AGENTS.join(", "))))?;
        if let Some(model) = &self.model {
            argv.extend(["--model".into(), model.clone()]);
        }
        argv.extend(autonomy_args(&self.harness, self.autonomy).iter().map(|arg| arg.to_string()));
        Ok(argv)
    }

    /// Whether it does things without asking the person first.
    pub fn unasked(&self) -> bool {
        self.autonomy != Autonomy::Ask || self.argv().is_ok_and(|argv| approves_itself(&argv))
    }
}

fn autonomy_args(harness: &str, autonomy: Autonomy) -> &'static [&'static str] {
    match (harness, autonomy) {
        (CLAUDE | GROK, Autonomy::Edits) => &["--permission-mode", "acceptEdits"],
        (CLAUDE | GROK, Autonomy::Auto) => &["--permission-mode", "auto"],
        (CODEX, Autonomy::Edits) => &["--sandbox", "workspace-write", "--ask-for-approval", "on-request"],
        (CODEX, Autonomy::Auto) => &["--approve-for-me"],
        _ => &[],
    }
}

fn is_color(color: &str) -> bool {
    match color.strip_prefix('#') {
        Some(hex) => hex.len() == 6 && hex.bytes().all(|b| b.is_ascii_hexdigit()),
        None => is_word(color),
    }
}

/// The name of something that only the app has a list of.
fn is_word(word: &str) -> bool {
    (1..=16).contains(&word.len()) && word.bytes().all(|b| b.is_ascii_lowercase())
}

/// Whether it can be told to report its answers by itself, as a bot has to.
pub fn is_known_harness(harness: &str) -> bool {
    [CLAUDE, CODEX].contains(&harness)
}

/// The same commands as the desktop app's `defaults/programs.json`.
fn harness_argv(harness: &str) -> Option<Vec<String>> {
    let argv: &[&str] = match harness {
        CLAUDE => &["claude"],
        CODEX => &["codex", "--no-daemon"],
        GROK => &["grok"],
        _ => return None,
    };
    Some(argv.iter().map(|arg| arg.to_string()).collect())
}

/// The names mentions use are no bot's: its messages would pass for the person's.
fn own_id(id: &str) -> io::Result<()> {
    validate_bot_id(id)?;
    if [mentions::USER, mentions::EVERYONE].contains(&id) {
        return Err(invalid(format!("a bot cannot be called {id:?}")));
    }
    Ok(())
}

fn invalid(message: impl Into<String>) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, message.into())
}

fn invalid_data(error: impl Into<Box<dyn std::error::Error + Send + Sync>>) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, error)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::paths::BotHome;

    #[test]
    fn config_round_trips_json() {
        let mut config = BotConfig::new("demo", "Demo").unwrap();
        config.harness = "codex".into();
        config.model = Some("gpt".into());
        config.labels.insert("team".into(), "core".into());
        config.created_at = Some("2026-12-22T00:00:00.000Z".into());
        let json = serde_json::to_string(&config).unwrap();
        assert_eq!(serde_json::from_str::<BotConfig>(&json).unwrap(), config);
    }

    #[test]
    fn manifest_save_and_load_from_bot_dir() {
        let tmp = tempfile::tempdir().unwrap();
        let home = BotHome::from_vars(Some(tmp.path().to_path_buf()), None, None, None).unwrap();
        let paths = home.bot("demo").unwrap();
        let manifest = BotManifest::new("demo", "Demo Bot").unwrap();
        manifest.write_into(&paths).unwrap();
        assert_eq!(BotManifest::load(&paths.manifest).unwrap(), manifest);
        assert!(paths.skills.is_dir());
    }

    #[test]
    fn phase_0_files_load_with_defaults_and_unknown_fields_survive() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("bot.json");
        fs::write(
            &path,
            r#"{"id":"demo","name":"Demo","created_at":"2026-12-22T00:00:00Z","room":"lobby"}"#,
        )
        .unwrap();
        let config = BotConfig::load(&path).unwrap();
        assert_eq!(config.version, CONFIG_VERSION);
        assert_eq!(config.harness, DEFAULT_HARNESS);
        assert_eq!(config.created_at.as_deref(), Some("2026-12-22T00:00:00Z"));
        config.validate().unwrap();
        config.save(&path).unwrap();
        let saved: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(saved["version"], CONFIG_VERSION);
        assert_eq!(saved["room"], "lobby");
    }

    #[test]
    fn newer_versions_are_refused() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("bot.json");
        fs::write(&path, r#"{"version":99,"id":"demo","name":"Demo"}"#).unwrap();
        let error = BotConfig::load(&path).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::InvalidData);
        assert!(error.to_string().contains("version 99"), "{error}");
    }

    #[test]
    fn argv_follows_the_harness_unless_a_command_is_given() {
        let mut config = BotConfig::new("demo", "Demo").unwrap();
        config.model = Some("opus".into());
        assert_eq!(config.argv().unwrap(), ["claude", "--model", "opus"]);
        config.harness = "codex".into();
        assert_eq!(
            config.argv().unwrap(),
            ["codex", "--no-daemon", "--model", "opus"]
        );
        config.harness = "mine".into();
        assert!(config.validate().is_err());
        config.command = Some(vec!["my-agent".into(), "--fast".into()]);
        config.validate().unwrap();
        assert_eq!(config.argv().unwrap(), ["my-agent", "--fast"]);
    }

    #[test]
    fn autonomy_is_said_in_the_harnesses_own_options() {
        let mut config = BotConfig::new("demo", "Demo").unwrap();
        let all = |config: &BotConfig| config.argv().unwrap()[1..].join(" ");
        config.autonomy = Autonomy::Edits;
        assert_eq!(all(&config), "--permission-mode acceptEdits");
        config.autonomy = Autonomy::Auto;
        assert_eq!(all(&config), "--permission-mode auto");
        assert!(!approves_itself(&config.argv().unwrap()));
        config.harness = "codex".into();
        assert_eq!(all(&config), "--no-daemon --approve-for-me");
        config.autonomy = Autonomy::Edits;
        assert_eq!(all(&config), "--no-daemon --sandbox workspace-write --ask-for-approval on-request");
        assert!(!approves_itself(&config.argv().unwrap()));
        config.validate().unwrap();
        // It takes jobs, but cannot be a bot.
        config.harness = "grok".into();
        assert_eq!(all(&config), "--permission-mode acceptEdits");
        assert!(config.validate().is_err());
        config.validate_job().unwrap();
        // Nobody knows how a program of the person's own is told.
        config.command = Some(vec!["my-agent".into()]);
        assert!(config.validate().is_err());
        config.autonomy = Autonomy::Ask;
        config.validate().unwrap();
    }

    #[test]
    fn bad_settings_are_rejected() {
        let good = BotConfig::new("demo", "Demo").unwrap();
        let bad: [fn(&mut BotConfig); 12] = [
            |c| c.name = " ".into(),
            |c| c.command = Some(vec![]),
            |c| c.working_directory = Some("relative/dir".into()),
            |c| drop(c.labels.insert("herdr.bot".into(), "other".into())),
            |c| drop(c.labels.insert("a=b".into(), "c".into())),
            |c| drop(c.labels.insert("a".into(), "".into())),
            |c| c.about = Some("two\nlines".into()),
            |c| c.color = Some("Teal;".into()),
            |c| c.color = Some("#12345".into()),
            |c| c.shape = Some("".into()),
            |c| c.shape = Some("../star".into()),
            |c| c.shape = Some("#c24f84".into()),
        ];
        for (i, change) in bad.iter().enumerate() {
            let mut config = good.clone();
            change(&mut config);
            assert!(config.validate().is_err(), "case {i}");
        }
    }
}
