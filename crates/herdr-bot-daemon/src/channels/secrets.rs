//! Tokens, one file for each connection: `<home>/.state/secrets/<id>.json`, for
//! the person's account only. The command line writes it and the daemon reads
//! it, so a token is never in a request, an answer, a log or a command line.

use serde_json::Value;
use std::collections::BTreeMap;
use std::fmt;
use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};

use super::Messenger;
use crate::paths::{BotHome, validate_bot_id};
use crate::store::create_private_dir;

#[derive(Clone, PartialEq, Eq)]
pub struct Secrets(BTreeMap<String, String>);

/// So that no log or panic shows one.
impl fmt::Debug for Secrets {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_set().entries(self.0.keys()).finish()
    }
}

impl Secrets {
    /// Checks that they look like what the messenger gives out. The error never quotes one.
    pub fn new(messenger: Messenger, tokens: BTreeMap<String, String>) -> io::Result<Self> {
        for token in messenger.tokens() {
            let given = tokens.get(token.name).map(String::as_str).unwrap_or_default();
            let clean = given.len() < 1000 && given.chars().all(|c| c.is_ascii_graphic());
            if !clean || given.len() <= token.prefix.len() || !given.starts_with(token.prefix) {
                return Err(invalid(format!("the {} token has to begin with {}", token.name, token.prefix)));
            }
        }
        Ok(Self(tokens))
    }

    pub fn get(&self, name: &str) -> &str {
        self.0.get(name).map_or("", String::as_str)
    }

    /// The text without any of them, for what others report.
    pub fn hide(&self, text: &str) -> String {
        self.0.values().filter(|token| !token.is_empty()).fold(text.to_owned(), |text, token| text.replace(token.as_str(), "[token]"))
    }

    pub fn save(&self, home: &BotHome, id: &str) -> io::Result<()> {
        let path = path(home, id)?;
        let dir = path.parent().expect("it is in a directory");
        create_private_dir(&home.state_dir())?;
        create_private_dir(dir)?;
        let temp = path.with_extension(format!("{}.tmp", std::process::id()));
        let _ = fs::remove_file(&temp);
        let written = (|| {
            let mut options = OpenOptions::new();
            // Private from its first byte on.
            options.write(true).create_new(true);
            #[cfg(unix)]
            std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
            let mut file = options.open(&temp)?;
            #[cfg(windows)]
            for_owner_only(&temp)?;
            file.write_all(&serde_json::to_vec(&self.0)?)?;
            file.sync_all()?;
            drop(file);
            fs::rename(&temp, &path)
        })();
        if written.is_err() {
            let _ = fs::remove_file(&temp);
        }
        written
    }

    /// Refuses a file that others can read or that is somewhere else.
    pub fn load(home: &BotHome, id: &str, messenger: Messenger) -> io::Result<Self> {
        let path = path(home, id)?;
        let about = |e: io::Error| match e.kind() {
            io::ErrorKind::NotFound => io::Error::new(e.kind(), format!("no tokens for {id}; run channel connect again")),
            _ => e,
        };
        check(&path).map_err(about)?;
        let tokens: Value = serde_json::from_slice(&fs::read(&path).map_err(about)?).map_err(|_| invalid("the token file is broken; run channel connect again"))?;
        let tokens = tokens.as_object().into_iter().flatten();
        Self::new(messenger, tokens.filter_map(|(name, value)| Some((name.clone(), value.as_str()?.to_owned()))).collect())
    }

    pub fn forget(home: &BotHome, id: &str) -> io::Result<()> {
        match fs::remove_file(path(home, id)?) {
            Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
            _ => Ok(()),
        }
    }
}

fn path(home: &BotHome, id: &str) -> io::Result<PathBuf> {
    validate_bot_id(id)?;
    Ok(home.state_dir().join("secrets").join(format!("{id}.json")))
}

fn check(path: &Path) -> io::Result<()> {
    let file = fs::symlink_metadata(path)?;
    if !file.is_file() {
        return Err(invalid(format!("{} is not a plain file", path.display())));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if file.mode() & 0o077 != 0 || file.uid() != unsafe { libc::geteuid() } {
            return Err(invalid(format!("others can read {0}; run: chmod 600 {0}", path.display())));
        }
    }
    Ok(())
}

/// Takes away what the file inherits, and leaves its owner.
#[cfg(windows)]
fn for_owner_only(path: &Path) -> io::Result<()> {
    let mut command = std::process::Command::new("icacls");
    // S-1-3-4: OWNER RIGHTS, in every language of Windows.
    command.arg(path).args(["/inheritance:r", "/grant:r", "*S-1-3-4:F"]);
    let out = crate::process::run(&mut command, std::time::Duration::from_secs(10))?;
    match out.success {
        true => Ok(()),
        false => Err(io::Error::other("cannot keep the token file from others")),
    }
}

fn invalid(message: impl Into<String>) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message.into())
}

#[cfg(test)]
mod tests {
    use super::*;

    const APP: &str = "xapp-1-A-made-up";
    const BOT: &str = "xoxb-1-made-up";

    fn made_up() -> Secrets {
        Secrets::new(Messenger::Slack, [("app".into(), APP.into()), ("bot".into(), BOT.into())].into()).unwrap()
    }

    #[test]
    fn tokens_come_back_and_never_show() {
        let tmp = tempfile::tempdir().unwrap();
        let home = BotHome::at(tmp.path()).unwrap();
        made_up().save(&home, "work").unwrap();
        // Again, over the first.
        made_up().save(&home, "work").unwrap();
        let back = Secrets::load(&home, "work", Messenger::Slack).unwrap();
        assert_eq!((back.get("app"), back.get("bot")), (APP, BOT));
        assert_eq!(format!("{back:?}"), r#"{"app", "bot"}"#);
        assert_eq!(back.hide(&format!("bad {BOT}!")), "bad [token]!");
        assert_eq!(fs::read_dir(home.state_dir().join("secrets")).unwrap().count(), 1);
        Secrets::forget(&home, "work").unwrap();
        Secrets::forget(&home, "work").unwrap();
        assert_eq!(Secrets::load(&home, "work", Messenger::Slack).unwrap_err().kind(), io::ErrorKind::NotFound);
        assert!(made_up().save(&home, "../out").is_err());
    }

    #[test]
    fn what_is_no_token_is_refused_without_being_quoted() {
        for (app, bot) in [("", BOT), (BOT, APP), ("xapp-", BOT), (APP, "xoxb-1\r\nHost: evil"), (APP, "xoxb-secret spaced")] {
            let tokens = [("app".to_owned(), app.to_owned()), ("bot".to_owned(), bot.to_owned())].into();
            let error = Secrets::new(Messenger::Slack, tokens).unwrap_err().to_string();
            assert!(error.contains("has to begin with") && !error.contains("evil") && !error.contains("secret"), "{error}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn only_the_account_itself_can_read_them() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let home = BotHome::at(tmp.path()).unwrap();
        made_up().save(&home, "work").unwrap();
        let file = path(&home, "work").unwrap();
        let mode = |path: &Path| fs::metadata(path).unwrap().permissions().mode() & 0o777;
        assert_eq!((mode(&file), mode(file.parent().unwrap())), (0o600, 0o700));
        fs::set_permissions(&file, fs::Permissions::from_mode(0o644)).unwrap();
        let error = Secrets::load(&home, "work", Messenger::Slack).unwrap_err().to_string();
        assert!(error.contains("chmod 600") && !error.contains("xoxb"), "{error}");
        fs::set_permissions(&file, fs::Permissions::from_mode(0o600)).unwrap();
        // A link could lead to a file that others change.
        let other = file.with_file_name("other.json");
        std::os::unix::fs::symlink(&file, &other).unwrap();
        assert!(Secrets::load(&home, "other", Messenger::Slack).is_err());
    }
}
