//! Bot home and per-bot directory layout.
//!
//! Resolution order:
//! 1. `$HERDR_BOT_HOME` when set and non-empty
//! 2. `$HERDR_APP_HOME/bots`
//! 3. `$XDG_CONFIG_HOME/nightherd/bots`
//! 4. `~/.config/nightherd/bots` (every OS, matching the desktop app)

use std::env;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

/// Resolved bot registry root (`…/bots`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BotHome {
    root: PathBuf,
}

/// Files that belong to one bot id.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BotPaths {
    pub id: String,
    pub dir: PathBuf,
    pub manifest: PathBuf,
    pub soul: PathBuf,
    pub memory: PathBuf,
    pub skills: PathBuf,
}

impl BotHome {
    pub fn resolve() -> io::Result<Self> {
        let home = Self::from_vars(
            env_path("HERDR_BOT_HOME"),
            env_path("HERDR_APP_HOME"),
            env_path("XDG_CONFIG_HOME"),
            home_dir(),
        )?;
        Self::at(&home.root)
    }

    /// A home at `root`, made absolute: the daemon runs in another folder than its callers.
    pub fn at(root: &Path) -> io::Result<Self> {
        Ok(Self {
            root: std::path::absolute(root)?,
        })
    }

    pub fn from_vars(
        bot_home: Option<PathBuf>,
        app_home: Option<PathBuf>,
        xdg_config: Option<PathBuf>,
        user_home: Option<PathBuf>,
    ) -> io::Result<Self> {
        let root = if let Some(path) = bot_home {
            path
        } else if let Some(path) = app_home {
            path.join("bots")
        } else if let Some(path) = xdg_config {
            path.join("nightherd").join("bots")
        } else if let Some(path) = user_home {
            path.join(".config").join("nightherd").join("bots")
        } else {
            return Err(io::Error::new(
                io::ErrorKind::NotFound,
                "cannot resolve bot home: set HERDR_BOT_HOME or HERDR_APP_HOME",
            ));
        };
        Ok(Self { root })
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn socket_path(&self) -> PathBuf {
        self.root.join("nightherd-botd.sock")
    }

    pub fn port_path(&self) -> PathBuf {
        self.root.join("nightherd-botd.port")
    }

    pub fn pipe_name(&self) -> String {
        format!(r"\\.\pipe\nightherd-botd-{}", self.instance_id())
    }

    /// Tells daemons for different homes apart (pipe name, core label).
    pub fn instance_id(&self) -> String {
        simple_id(&self.root)
    }

    /// The daemon's own data. The leading dot keeps it out of the bot id space.
    pub fn state_dir(&self) -> PathBuf {
        self.root.join(".state")
    }

    pub fn ensure(&self) -> io::Result<()> {
        fs::create_dir_all(&self.root)
    }

    pub fn bot(&self, id: &str) -> io::Result<BotPaths> {
        validate_bot_id(id)?;
        let dir = self.root.join(id);
        Ok(BotPaths {
            id: id.to_owned(),
            manifest: dir.join("bot.json"),
            soul: dir.join("SOUL.md"),
            memory: dir.join("MEMORY.md"),
            skills: dir.join("skills"),
            dir,
        })
    }
}

impl BotPaths {
    /// Creates `bots/<id>/`, `skills/`, and placeholder files when missing.
    pub fn ensure_layout(&self) -> io::Result<()> {
        fs::create_dir_all(&self.skills)?;
        write_if_missing(&self.soul, "")?;
        write_if_missing(&self.memory, "")?;
        Ok(())
    }
}

pub fn validate_bot_id(id: &str) -> io::Result<()> {
    let ok = !id.is_empty()
        && id.len() <= 64
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        && !id.starts_with('-');
    if ok {
        Ok(())
    } else {
        Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("invalid bot id {id:?}: use 1-64 letters, digits, '-' or '_'"),
        ))
    }
}

fn write_if_missing(path: &Path, contents: &str) -> io::Result<()> {
    if path.exists() {
        return Ok(());
    }
    fs::write(path, contents)
}

fn env_path(key: &str) -> Option<PathBuf> {
    env::var_os(key)
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
}

fn home_dir() -> Option<PathBuf> {
    env::var_os("HOME")
        .or_else(|| env::var_os("USERPROFILE"))
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
}

fn simple_id(path: &Path) -> String {
    use std::hash::{Hash, Hasher};
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    path.hash(&mut hasher);
    format!("{:016x}", hasher.finish())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bot_home_prefers_herdr_bot_home() {
        let home = BotHome::from_vars(
            Some("/custom/bots".into()),
            Some("/app".into()),
            Some("/xdg".into()),
            Some("/user".into()),
        )
        .unwrap();
        assert_eq!(home.root(), Path::new("/custom/bots"));
    }

    #[test]
    fn bot_home_falls_back_to_app_home_then_xdg_then_user_config() {
        let from_app = BotHome::from_vars(
            None,
            Some("/scratch/herdr".into()),
            Some("/xdg".into()),
            Some("/user".into()),
        )
        .unwrap();
        assert_eq!(from_app.root(), Path::new("/scratch/herdr/bots"));

        let from_xdg =
            BotHome::from_vars(None, None, Some("/xdg".into()), Some("/user".into())).unwrap();
        assert_eq!(from_xdg.root(), Path::new("/xdg/nightherd/bots"));

        let from_user = BotHome::from_vars(None, None, None, Some("/user".into())).unwrap();
        assert_eq!(from_user.root(), Path::new("/user/.config/nightherd/bots"));
    }

    #[test]
    fn bot_layout_paths_are_stable() {
        let home = BotHome::from_vars(Some("/bots".into()), None, None, None).unwrap();
        let bot = home.bot("alpha_1").unwrap();
        assert_eq!(bot.dir, Path::new("/bots/alpha_1"));
        assert_eq!(bot.manifest, Path::new("/bots/alpha_1/bot.json"));
        assert_eq!(bot.soul, Path::new("/bots/alpha_1/SOUL.md"));
        assert_eq!(bot.memory, Path::new("/bots/alpha_1/MEMORY.md"));
        assert_eq!(bot.skills, Path::new("/bots/alpha_1/skills"));
        assert_eq!(home.socket_path(), Path::new("/bots/nightherd-botd.sock"));
    }

    #[test]
    fn invalid_bot_ids_are_rejected() {
        let home = BotHome::from_vars(Some("/bots".into()), None, None, None).unwrap();
        for id in ["", "-lead", "has space", "../escape", "a/b"] {
            assert!(home.bot(id).is_err(), "{id:?}");
        }
    }

    #[test]
    fn ensure_layout_creates_placeholder_files() {
        let tmp = tempfile::tempdir().unwrap();
        let home = BotHome::from_vars(Some(tmp.path().to_path_buf()), None, None, None).unwrap();
        home.ensure().unwrap();
        let bot = home.bot("demo").unwrap();
        bot.ensure_layout().unwrap();
        assert!(bot.skills.is_dir());
        assert!(bot.soul.is_file());
        assert!(bot.memory.is_file());
    }
}
