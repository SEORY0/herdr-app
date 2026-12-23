//! What the person set for the daemon itself and for all bots, in `<home>/.state/settings.json`.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::fs;
use std::io;
use std::path::{Component, Path, PathBuf};

use crate::config::{Autonomy, CODING_AGENTS};
use crate::files::write_atomic;
use crate::paths::BotHome;
use crate::store::create_private_dir;

const FILE: &str = "settings.json";

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Settings {
    #[serde(default)]
    pub keep_awake: KeepAwake,
    /// The bot the person talks to first. It knows the others, and passes work on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub primary: Option<String>,
    #[serde(default)]
    pub coding: Coding,
    /// Fields this build doesn't know, kept when the file is rewritten.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

/// Who does the coding work that bots hand over, and how far they go.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Coding {
    /// One of [`CODING_AGENTS`]; the bot's own program when unset.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
    /// What it may do without asking, in one of `projects`. Anywhere else it asks.
    #[serde(default)]
    pub autonomy: Autonomy,
    #[serde(default)]
    pub projects: Vec<PathBuf>,
    /// The skills it is told to work with: ids of packs in `library`.
    #[serde(default)]
    pub packs: Vec<String>,
    /// Whether bots may send work on `projects` to the cloud of Claude Code.
    #[serde(default)]
    pub cloud: bool,
}

impl Coding {
    /// `bots` is their home: what is in there says how far each of them may go.
    pub fn validate(&self, bots: &Path) -> io::Result<()> {
        let invalid = |error: String| Err(io::Error::new(io::ErrorKind::InvalidInput, error));
        if let Some(agent) = self.agent.as_ref().filter(|agent| !CODING_AGENTS.contains(&agent.as_str())) {
            return invalid(format!("unknown coding agent {agent:?}: use {}", CODING_AGENTS.join(", ")));
        }
        for dir in &self.projects {
            if !dir.is_absolute() {
                return invalid(format!("project {} is not an absolute folder", dir.display()));
            }
            if shares(dir, bots) {
                return invalid(format!("{} has the settings of the bots in it; choose the folder of a project", dir.display()));
            }
        }
        Ok(())
    }

    /// How far a coding agent goes in `dir` without asking.
    pub fn autonomy_in(&self, dir: &Path) -> Autonomy {
        if self.is_project(dir) { self.autonomy } else { Autonomy::Ask }
    }

    /// Whether `dir` is one of the projects, or in one.
    pub fn is_project(&self, dir: &Path) -> bool {
        self.projects.iter().any(|project| project.is_dir() && real(dir).starts_with(real(project)))
    }
}

/// Whether one of the folders is in the other, or is the other.
pub fn shares(dir: &Path, other: &Path) -> bool {
    let (dir, other) = (real(dir), real(other));
    dir.starts_with(&other) || other.starts_with(&dir)
}

/// Without links, as far as it exists, and without `..`.
fn real(dir: &Path) -> PathBuf {
    let known = dir.ancestors().find_map(|parent| Some((parent, parent.canonicalize().ok()?)));
    let Some((parent, mut real)) = known else { return dir.to_path_buf() };
    for part in dir.strip_prefix(parent).unwrap_or(dir).components() {
        match part {
            Component::ParentDir => drop(real.pop()),
            part => real.push(part),
        }
    }
    real
}

/// When the machine may not fall asleep by itself.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum KeepAwake {
    #[default]
    Off,
    /// While a bot or a subagent works.
    Working,
    /// As long as the daemon runs, for routines at night.
    Always,
}

impl Settings {
    pub fn load(home: &BotHome) -> io::Result<Self> {
        match fs::read(home.state_dir().join(FILE)) {
            Ok(text) => serde_json::from_slice(&text).map_err(io::Error::from),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(Self::default()),
            Err(e) => Err(e),
        }
    }

    pub fn save(&self, home: &BotHome) -> io::Result<()> {
        create_private_dir(&home.state_dir())?;
        write_atomic(&home.state_dir().join(FILE), format!("{:#}\n", serde_json::to_value(self)?).as_bytes())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settings_start_empty_and_keep_what_they_do_not_know() {
        let tmp = tempfile::tempdir().unwrap();
        let home = BotHome::at(tmp.path()).unwrap();
        assert_eq!(Settings::load(&home).unwrap(), Settings::default());
        fs::create_dir_all(home.state_dir()).unwrap();
        fs::write(home.state_dir().join(FILE), r#"{"keep_awake":"working","later":1}"#).unwrap();
        let mut settings = Settings::load(&home).unwrap();
        assert_eq!(settings.keep_awake, KeepAwake::Working);
        settings.keep_awake = KeepAwake::Always;
        settings.save(&home).unwrap();
        let saved = Settings::load(&home).unwrap();
        assert_eq!((saved.keep_awake, &saved.extra["later"]), (KeepAwake::Always, &Value::from(1)));
    }

    #[test]
    fn a_coding_agent_goes_further_only_in_a_project() {
        let tmp = tempfile::tempdir().unwrap();
        let (bots, app) = (tmp.path().join("bots"), tmp.path().join("app"));
        for dir in [&bots, &app.join("src"), &tmp.path().join("app2")] {
            fs::create_dir_all(dir).unwrap();
        }
        let coding = Coding { agent: Some("grok".into()), autonomy: Autonomy::Edits, projects: vec![app.clone()], ..Coding::default() };
        coding.validate(&bots).unwrap();
        for (dir, autonomy) in [("app", Autonomy::Edits), ("app/src", Autonomy::Edits), ("app2", Autonomy::Ask), ("app/../app2", Autonomy::Ask)] {
            assert_eq!(coding.autonomy_in(&tmp.path().join(dir)), autonomy, "{dir}");
        }
        for projects in [vec![bots.clone()], vec![tmp.path().into()], vec![bots.join("ada")], vec![app.join("new/../../bots/ada")], vec!["app".into()]] {
            assert!(Coding { projects: projects.clone(), ..Coding::default() }.validate(&bots).is_err(), "{projects:?}");
        }
        assert!(Coding { agent: Some("mine".into()), ..Coding::default() }.validate(&bots).is_err());
    }
}
