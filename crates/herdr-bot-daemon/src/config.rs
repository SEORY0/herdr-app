//! Per-bot `bot.json` manifest.

use serde::{Deserialize, Serialize};
use std::fs;
use std::io;
use std::path::Path;

use crate::paths::{BotPaths, validate_bot_id};

/// On-disk identity for one bot. Later phases add model, room, and channel fields.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct BotManifest {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_at: Option<String>,
}

impl BotManifest {
    pub fn new(id: impl Into<String>, name: impl Into<String>) -> io::Result<Self> {
        let id = id.into();
        validate_bot_id(&id)?;
        Ok(Self {
            id,
            name: name.into(),
            created_at: None,
        })
    }

    pub fn load(path: &Path) -> io::Result<Self> {
        let text = fs::read_to_string(path)?;
        let manifest: Self = serde_json::from_str(&text)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
        validate_bot_id(&manifest.id)?;
        Ok(manifest)
    }

    pub fn save(&self, path: &Path) -> io::Result<()> {
        validate_bot_id(&self.id)?;
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        let mut text = serde_json::to_string_pretty(self)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
        text.push('\n');
        fs::write(path, text)
    }

    pub fn write_into(&self, paths: &BotPaths) -> io::Result<()> {
        if paths.id != self.id {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "manifest id does not match bot directory",
            ));
        }
        paths.ensure_layout()?;
        self.save(&paths.manifest)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::paths::BotHome;

    #[test]
    fn manifest_round_trips_json() {
        let manifest = BotManifest {
            id: "demo".into(),
            name: "Demo".into(),
            created_at: Some("2026-12-22T00:00:00Z".into()),
        };
        let json = serde_json::to_string(&manifest).unwrap();
        let loaded: BotManifest = serde_json::from_str(&json).unwrap();
        assert_eq!(loaded, manifest);
        let minimal: BotManifest = serde_json::from_str(r#"{"id":"demo","name":"Demo"}"#).unwrap();
        assert_eq!(minimal.created_at, None);
    }

    #[test]
    fn manifest_save_and_load_from_bot_dir() {
        let tmp = tempfile::tempdir().unwrap();
        let home = BotHome::from_vars(Some(tmp.path().to_path_buf()), None, None, None).unwrap();
        home.ensure().unwrap();
        let paths = home.bot("demo").unwrap();
        let manifest = BotManifest::new("demo", "Demo Bot").unwrap();
        manifest.write_into(&paths).unwrap();
        let loaded = BotManifest::load(&paths.manifest).unwrap();
        assert_eq!(loaded, manifest);
        assert!(paths.skills.is_dir());
    }
}
