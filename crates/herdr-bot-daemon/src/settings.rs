//! What the person set for the daemon itself, in `<home>/.state/settings.json`.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::fs;
use std::io;

use crate::files::write_atomic;
use crate::paths::BotHome;
use crate::store::create_private_dir;

const FILE: &str = "settings.json";

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Settings {
    #[serde(default)]
    pub keep_awake: KeepAwake,
    /// Fields this build doesn't know, kept when the file is rewritten.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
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
}
