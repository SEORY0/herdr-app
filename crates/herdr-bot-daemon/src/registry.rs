//! Bots on disk: `<home>/<id>/bot.json` is the truth, one directory per bot.
//!
//! Callers serialize changes through the store's lock (see `service`).

use serde::Serialize;
use std::fs;
use std::io;
use std::path::PathBuf;

use crate::config::BotConfig;
use crate::files::{sync_dir, write_atomic};
use crate::mentions;
use crate::paths::{BotHome, validate_bot_id};
use crate::time;

/// A bot directory whose `bot.json` cannot be used, and why.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Problem {
    pub id: String,
    pub error: String,
}

pub fn exists(home: &BotHome, id: &str) -> io::Result<bool> {
    Ok(home.bot(id)?.manifest.is_file())
}

pub fn load(home: &BotHome, id: &str) -> io::Result<BotConfig> {
    let paths = home.bot(id)?;
    let config = BotConfig::load(&paths.manifest).map_err(|e| match e.kind() {
        io::ErrorKind::NotFound => missing(id),
        _ => e,
    })?;
    if config.id != id {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("{} says its id is {:?}", paths.manifest.display(), config.id),
        ));
    }
    Ok(config)
}

/// Every bot by id, and the directories whose `bot.json` is broken: one bad
/// file never hides the others.
pub fn list(home: &BotHome) -> io::Result<(Vec<BotConfig>, Vec<Problem>)> {
    let mut ids = Vec::new();
    for entry in fs::read_dir(home.root())? {
        let name = entry?.file_name().into_string();
        ids.extend(name.ok().filter(|name| exists(home, name).unwrap_or(false)));
    }
    ids.sort();
    let (mut bots, mut problems) = (Vec::new(), Vec::new());
    for id in ids {
        match load(home, &id) {
            Ok(config) => bots.push(config),
            Err(e) => problems.push(Problem {
                id,
                error: e.to_string(),
            }),
        }
    }
    Ok((bots, problems))
}

/// Writes a new bot. Files already in its directory are kept.
pub fn create(home: &BotHome, mut config: BotConfig, now: u64) -> io::Result<BotConfig> {
    config.validate()?;
    if [mentions::USER, mentions::EVERYONE].contains(&config.id.as_str()) {
        // Its messages would pass for the person's.
        return Err(io::Error::new(io::ErrorKind::InvalidInput, format!("a bot cannot be called {:?}", config.id)));
    }
    if exists(home, &config.id)? {
        return Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            format!("bot {:?} already exists", config.id),
        ));
    }
    config.created_at = Some(time::rfc3339(now));
    config.updated_at = config.created_at.clone();
    config.write_into(&home.bot(&config.id)?)?;
    write_index(home)?;
    Ok(config)
}

pub fn update(home: &BotHome, mut config: BotConfig, now: u64) -> io::Result<BotConfig> {
    config.validate()?;
    if !exists(home, &config.id)? {
        return Err(missing(&config.id));
    }
    config.updated_at = Some(time::rfc3339(now));
    config.write_into(&home.bot(&config.id)?)?;
    write_index(home)?;
    Ok(config)
}

/// Takes the bot out of the registry in one rename. The store then drops its
/// records and calls [`empty_trash`]; after a crash, opening the store finishes that.
pub fn move_to_trash(home: &BotHome, id: &str) -> io::Result<()> {
    if !exists(home, id)? {
        return Err(missing(id));
    }
    let trash = home.state_dir().join("trash");
    fs::create_dir_all(&trash)?;
    // An earlier deletion of the same id may have left its directory behind.
    let entry = (0u32..)
        .map(|n| trash.join(format!("{id}.{n}")))
        .find(|entry| !entry.exists())
        .expect("a free name");
    fs::rename(home.bot(id)?.dir, entry)?;
    sync_dir(home.root());
    write_index(home)
}

/// Bots whose deletion was committed but not finished. A bot created since may
/// have the same id.
pub fn trashed(home: &BotHome) -> io::Result<Vec<String>> {
    let mut ids: Vec<_> = trash_entries(home)?.into_iter().map(|(id, _)| id).collect();
    ids.sort();
    ids.dedup();
    Ok(ids)
}

/// Removes every trashed directory of this id.
pub fn empty_trash(home: &BotHome, id: &str) -> io::Result<()> {
    for (trashed, path) in trash_entries(home)? {
        if trashed == id {
            fs::remove_dir_all(path)?;
        }
    }
    Ok(())
}

/// Directories are named `<id>.<n>`, or just `<id>` by earlier builds. Ids have no dots.
fn trash_entries(home: &BotHome) -> io::Result<Vec<(String, PathBuf)>> {
    let entries = match fs::read_dir(home.state_dir().join("trash")) {
        Ok(entries) => entries,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e),
    };
    let mut found = Vec::new();
    for entry in entries {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().into_owned();
        let id = name.split('.').next().unwrap_or_default();
        if validate_bot_id(id).is_ok() {
            found.push((id.to_owned(), entry.path()));
        }
    }
    Ok(found)
}

/// `.state/index.json`: a summary for readers that only want names. Derived; never read back.
pub fn write_index(home: &BotHome) -> io::Result<()> {
    let (bots, problems) = list(home)?;
    let bots: Vec<_> = bots
        .iter()
        .map(|b| {
            serde_json::json!({
                "id": b.id, "name": b.name, "harness": b.harness,
                "created_at": b.created_at, "updated_at": b.updated_at,
            })
        })
        .collect();
    let index = serde_json::json!({ "version": 1, "bots": bots, "problems": problems });
    fs::create_dir_all(home.state_dir())?;
    write_atomic(
        &home.state_dir().join("index.json"),
        format!("{index:#}\n").as_bytes(),
    )
}

fn missing(id: &str) -> io::Error {
    io::Error::new(io::ErrorKind::NotFound, format!("no bot {id:?}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn home() -> (tempfile::TempDir, BotHome) {
        let tmp = tempfile::tempdir().unwrap();
        let home = BotHome::at(tmp.path()).unwrap();
        (tmp, home)
    }

    #[test]
    fn create_update_list_and_trash() {
        let (_tmp, home) = home();
        let b = create(&home, BotConfig::new("b", "Bee").unwrap(), 1000).unwrap();
        create(&home, BotConfig::new("a", "Ay").unwrap(), 2000).unwrap();
        assert_eq!(b.created_at.as_deref(), Some("1970-01-01T00:00:01.000Z"));
        let paths = home.bot("b").unwrap();
        assert!(paths.soul.is_file() && paths.memory.is_file() && paths.skills.is_dir());

        let again = create(&home, b.clone(), 1).unwrap_err();
        assert_eq!(again.kind(), io::ErrorKind::AlreadyExists);

        let renamed = BotConfig {
            name: "Bumble".into(),
            ..b
        };
        let updated = update(&home, renamed, 5000).unwrap();
        assert_eq!(updated.created_at.as_deref(), Some("1970-01-01T00:00:01.000Z"));
        assert_eq!(updated.updated_at.as_deref(), Some("1970-01-01T00:00:05.000Z"));
        assert_eq!(load(&home, "b").unwrap(), updated);

        let ids: Vec<_> = list(&home).unwrap().0.into_iter().map(|b| b.id).collect();
        assert_eq!(ids, ["a", "b"]);

        move_to_trash(&home, "b").unwrap();
        assert!(!paths.dir.exists());
        assert_eq!(trashed(&home).unwrap(), ["b"]);
        empty_trash(&home, "b").unwrap();
        assert_eq!(load(&home, "b").unwrap_err().kind(), io::ErrorKind::NotFound);
        let index = fs::read_to_string(home.state_dir().join("index.json")).unwrap();
        assert!(index.contains("\"a\"") && !index.contains("Bumble"), "{index}");
    }

    #[test]
    fn an_id_can_be_trashed_again_before_the_trash_is_emptied() {
        let (_tmp, home) = home();
        // As an earlier build named it.
        fs::create_dir_all(home.state_dir().join("trash").join("a")).unwrap();
        for _ in 0..2 {
            create(&home, BotConfig::new("a", "A").unwrap(), 1).unwrap();
            move_to_trash(&home, "a").unwrap();
        }
        create(&home, BotConfig::new("ab", "Ab").unwrap(), 1).unwrap();
        move_to_trash(&home, "ab").unwrap();
        assert_eq!(trashed(&home).unwrap(), ["a", "ab"]);
        empty_trash(&home, "a").unwrap();
        assert_eq!(trashed(&home).unwrap(), ["ab"]);
    }

    #[test]
    fn create_keeps_existing_files() {
        let (_tmp, home) = home();
        let paths = home.bot("a").unwrap();
        fs::create_dir_all(&paths.dir).unwrap();
        fs::write(&paths.soul, "be kind").unwrap();
        create(&home, BotConfig::new("a", "A").unwrap(), 1).unwrap();
        assert_eq!(fs::read_to_string(&paths.soul).unwrap(), "be kind");
    }

    #[test]
    fn a_broken_bot_is_reported_beside_the_good_ones() {
        let (_tmp, home) = home();
        create(&home, BotConfig::new("good", "Good").unwrap(), 1).unwrap();
        for (dir, text) in [("bad", "{"), ("moved", r#"{"id":"other","name":"x"}"#)] {
            fs::create_dir_all(home.root().join(dir)).unwrap();
            fs::write(home.root().join(dir).join("bot.json"), text).unwrap();
        }
        let (bots, problems) = list(&home).unwrap();
        assert_eq!(bots.len(), 1);
        let ids: Vec<_> = problems.iter().map(|p| p.id.as_str()).collect();
        assert_eq!(ids, ["bad", "moved"]);
    }
}
