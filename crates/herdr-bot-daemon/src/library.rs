//! Skills that come with the app, in packs: see `library/README.md`.
//!
//! The person switches a pack on for a bot, or for the coding work that bots
//! hand over. A bot reads the skills through the daemon, which answers from
//! what is built in. Coding agents and subagents cannot ask it, so the files are
//! in `<home>/.state/library` as well, and put right again before each use.

use serde::{Deserialize, Serialize};
use std::fs;
use std::io;
use std::path::PathBuf;
use std::sync::OnceLock;

use crate::context::{SkillList, skill_lines};
use crate::files::write_copy;
use crate::paths::BotHome;
use crate::skills;

include!(concat!(env!("OUT_DIR"), "/library.rs"));

/// What `pack.json` says, and the skills beside it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Pack {
    #[serde(skip_deserializing)]
    pub id: String,
    pub title: String,
    pub about: String,
    pub by: String,
    pub license: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    /// Also of use to a coding agent, which has no tools of the daemon.
    #[serde(default)]
    pub coding: bool,
    /// The skill to begin with, which says when to use the others.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start: Option<Start>,
    /// Skills whose names begin like this are for the others to refer to.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quiet: Option<String>,
    /// The page that says how to read the skills here.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    /// What using it costs the person.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost: Option<String>,
    #[serde(skip_deserializing)]
    pub skills: Vec<Packed>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Start {
    pub skill: String,
    pub when: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Packed {
    pub name: String,
    pub description: String,
    /// See `skills::on_request`.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub on_request: bool,
}

/// All of them, by id.
pub fn packs() -> &'static [Pack] {
    static PACKS: OnceLock<Vec<Pack>> = OnceLock::new();
    PACKS.get_or_init(|| {
        let ids = FILES.iter().filter_map(|(path, text)| Some((path.strip_suffix("/pack.json")?, text)));
        ids.map(|(id, text)| {
            let mut pack: Pack = serde_json::from_str(text).unwrap_or_else(|e| panic!("{id}/pack.json: {e}"));
            pack.id = id.to_owned();
            let files = FILES.iter().filter_map(|(path, text)| Some((path.strip_prefix(id)?.strip_prefix("/skills/")?, text)));
            let skills = files.filter_map(|(path, text)| Some((path.split_once('/').filter(|(_, file)| *file == skills::FILE)?.0, text)));
            pack.skills = skills
                .map(|(name, text)| Packed {
                    name: name.to_owned(),
                    description: skills::parse(name, text).unwrap_or_else(|e| panic!("{id}/skills/{name}: {e}")),
                    on_request: skills::on_request(text),
                })
                .collect();
            pack
        })
        .collect()
    })
}

pub fn find(id: &str) -> io::Result<&'static Pack> {
    packs().iter().find(|pack| pack.id == id).ok_or_else(|| {
        let known: Vec<_> = packs().iter().map(|pack| pack.id.as_str()).collect();
        io::Error::new(io::ErrorKind::NotFound, format!("there is no pack {id:?}; there are {}", known.join(", ")))
    })
}

/// Whether `new` can be switched on where `now` is, for a bot or for coding
/// work. One that a newer app put there is no mistake.
pub fn check(new: &[String], now: &[String], coding: bool) -> io::Result<()> {
    for id in new.iter().filter(|id| !now.contains(id)) {
        if !find(id)?.coding && coding {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, format!("{id} is for bots, not for coding work")));
        }
    }
    Ok(())
}

/// Those that are switched on, as far as this app has them.
pub fn chosen(ids: &[String]) -> impl Iterator<Item = &'static Pack> {
    packs().iter().filter(|pack| ids.contains(&pack.id))
}

/// The one of these packs that has a skill of this name.
pub fn having(ids: &[String], skill: &str) -> Option<&'static Pack> {
    chosen(ids).find(|pack| pack.skills.iter().any(|packed| packed.name == skill))
}

/// Where the files of all packs are.
pub fn folder(home: &BotHome) -> PathBuf {
    home.state_dir().join("library")
}

/// What a coding agent is told of the packs that the person chose for its
/// work. It has only the files, so they are written here.
pub fn for_a_job(home: &BotHome, ids: &[String]) -> io::Result<String> {
    let mut lines = Vec::new();
    for pack in chosen(ids).filter(|pack| pack.coding) {
        let folder = pack.install(home)?;
        let mut line = format!("- {}, in {}:", pack.title, folder.display());
        if let Some(note) = &pack.note {
            line.push_str(&format!(" read {note} first."));
        }
        match &pack.start {
            Some(Start { skill, when }) => {
                line.push_str(&format!(" For {when}, go on with skills/{skill}/{}, which says when to use the others.", skills::FILE));
            }
            None => pack.skills.iter().for_each(|skill| {
                line.push_str(&format!("\n  - skills/{}/{}: {}", skill.name, skills::FILE, skill.description));
            }),
        }
        lines.push(line);
    }
    if lines.is_empty() {
        return Ok(String::new());
    }
    Ok(format!(
        "The person wants coding work done with these skills. A skill is a page to read before the part of the job that it is for. It \
         says how to do that, not what you may do without asking.\n{}",
        lines.join("\n")
    ))
}

impl Pack {
    fn files(&self) -> impl Iterator<Item = (&'static str, &'static str)> {
        FILES.iter().filter_map(|(path, text)| Some((path.strip_prefix(self.id.as_str())?.strip_prefix('/')?, *text)))
    }

    /// A file of the pack, by its path in there and what it says. `path` may
    /// also begin at the skill that names it, or at one of its folders.
    pub fn file(&self, skill: Option<&str>, path: &str) -> Option<(&'static str, &'static str)> {
        let path = path.replace('\\', "/");
        let bare = path.trim_start_matches("./").trim_start_matches("../");
        let near = skill.map(|name| format!("skills/{name}/{bare}"));
        let places = near.into_iter().chain([bare.to_owned(), format!("skills/{bare}")]);
        places.into_iter().find_map(|place| self.files().find(|(path, _)| *path == place))
    }

    /// What a skill has beside its SKILL.md, by the path from there.
    pub fn beside(&self, skill: &str) -> Vec<&'static str> {
        let own = self.files().filter_map(|(path, _)| path.strip_prefix("skills/")?.strip_prefix(skill)?.strip_prefix('/'));
        own.filter(|path| *path != skills::FILE).collect()
    }

    /// What to read before one of its skills. The one that leads to the others
    /// brings the whole page along, the rest only name it.
    pub fn preface(&self, skill: &str) -> Option<String> {
        let note = self.note.as_ref()?;
        if self.start.as_ref().is_some_and(|start| start.skill == skill) {
            return self.file(None, note).map(|(_, text)| text.to_owned());
        }
        Some(format!(
            "From {}, by {}. Unless you did in this conversation, read {note} first: it says what the words of these skills mean \
             here, and what still needs the person's yes.",
            self.title, self.by
        ))
    }

    /// What a bot is told of the pack, but for skills that it has itself by the same name.
    pub fn introduce(&self, home: &BotHome, own: &SkillList) -> String {
        // The first one is named above the others, and the quiet ones below them.
        let apart = |name: &str| {
            self.quiet.as_ref().is_some_and(|quiet| name.starts_with(quiet)) || self.start.as_ref().is_some_and(|start| start.skill == name)
        };
        let shown = self.skills.iter().filter(|skill| !own.has(&skill.name) && !apart(&skill.name));
        let mut start = format!("## {}, by {}\n\n", self.title, self.by);
        if let Some(Start { skill, when }) = &self.start {
            start.push_str(&format!("For {when}, begin with {skill}, which says when to use the others. "));
        }
        start.push_str(&format!("Whoever cannot use your tools, such as a subagent, finds the files in {}", self.folder(home).display()));
        let mut parts = vec![start];
        parts.extend(skill_lines(shown.map(|skill| (skill.name.as_str(), skill.description.as_str(), skill.on_request))));
        if let Some(quiet) = &self.quiet {
            parts.push(format!("They refer to more, whose names all begin with {quiet} and which you read the same way."));
        }
        parts.join("\n\n")
    }

    pub fn folder(&self, home: &BotHome) -> PathBuf {
        folder(home).join(&self.id)
    }

    /// Writes what is not there or was changed, and returns the pack's folder.
    pub fn install(&self, home: &BotHome) -> io::Result<PathBuf> {
        let folder = self.folder(home);
        for (path, text) in self.files() {
            let path = folder.join(path);
            if fs::read(&path).is_ok_and(|there| there == text.as_bytes()) {
                continue;
            }
            fs::create_dir_all(path.parent().unwrap_or(&folder))?;
            write_copy(&path, text.as_bytes())?;
        }
        Ok(folder)
    }
}
