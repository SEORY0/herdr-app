//! Subagents: jobs a bot hands to a program of their own, in a core terminal
//! that belongs to the bot's.
//!
//! `<home>/.state/tasks/<bot>.jsonl` has one line per step, each the whole job
//! as it stood afterwards. What is done about a job follows from that alone
//! (see `service::subagents`), so a restart goes on where it stopped.
//!
//! Part of the store, whose lock guards the logs.

use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io;
use std::path::PathBuf;

use crate::cloud::Cloud;
use crate::files::{append_line, read_lines, write_atomic};
use crate::paths::validate_bot_id;
use crate::replies::GROK;
use crate::store::{create_private_dir, new_id};
use crate::time;

/// Jobs one bot may have under way.
pub const MAX_OPEN: usize = 4;
/// How often a bot may start jobs in answer to the reports of others before the
/// person says something: what keeps a bot and its subagents from going on forever.
pub const MAX_CHAIN: u32 = 5;
const MAX_TITLE_CHARS: usize = 120;
const LEFT: &str = "left.json";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskState {
    /// Its program is being started, or has yet to become ready for the job.
    Starting,
    Running,
    /// Needs the person, in its terminal. Nobody else can answer.
    Blocked,
    Done,
    /// It ended without a report, or could not be started.
    Failed,
    Stopped,
}

impl TaskState {
    pub fn open(self) -> bool {
        matches!(self, TaskState::Starting | TaskState::Running | TaskState::Blocked)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Task {
    /// Also a valid bot id: its harness reports its answer the way a bot's does.
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_id: Option<String>,
    /// The bot that wants it done and gets the report.
    pub bot: String,
    pub title: String,
    pub text: String,
    pub harness: String,
    /// What runs, without what the daemon adds.
    pub argv: Vec<String>,
    /// Whether the harness reports its answers by itself.
    pub known_harness: bool,
    /// Coding work, for the coding agent the person chose.
    #[serde(default)]
    pub coding: bool,
    /// It is done in the cloud, and only handed over here.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cloud: Option<Cloud>,
    pub working_directory: PathBuf,
    /// Goes on when the bot's terminal ends.
    pub outlive_parent: bool,
    /// Its terminal stays after the report.
    pub keep_open: bool,
    /// How many reports in a row led to this one (see [`MAX_CHAIN`]).
    #[serde(default)]
    pub chain: u32,
    /// Somebody outside may have begun it (see `channels`).
    #[serde(default)]
    pub outside: bool,
    pub state: TaskState,
    /// The job was typed in.
    #[serde(default)]
    pub sent: bool,
    #[serde(default)]
    pub attempts: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal: Option<String>,
    /// The bot's terminal when it was started.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_terminal: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub report: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// The run it does for a routine (see `routines`), which then gets the report.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run: Option<String>,
    /// The end is told to the bot, through its queue.
    #[serde(default)]
    pub tell: bool,
    /// The message that tells it, once it is queued.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message_id: Option<String>,
    /// Its terminal was ended, or is not the daemon's to end.
    #[serde(default)]
    pub cleaned: bool,
    pub created_at: String,
    pub updated_at: String,
}

impl Task {
    /// Whether it gets its job on the command line: Grok Build does not say
    /// what it is at, so nobody could tell when it is ready for one. Nor does
    /// what hands a job to the cloud.
    pub fn at_launch(&self) -> bool {
        self.cloud.is_some() || self.harness == GROK && self.argv.first().is_some_and(|program| program == GROK)
    }
}

#[derive(Debug, Serialize, Deserialize)]
struct Line {
    seq: u64,
    at: String,
    task: Task,
}

pub struct Tasks {
    dir: PathBuf,
    tasks: BTreeMap<String, Task>,
    /// Per bot.
    next_seq: BTreeMap<String, u64>,
    /// Jobs of deleted bots whose terminals are still to be ended.
    left: BTreeSet<String>,
}

impl Tasks {
    pub fn open(dir: PathBuf) -> io::Result<Self> {
        create_private_dir(&dir)?;
        let mut tasks = Self { dir, tasks: BTreeMap::new(), next_seq: BTreeMap::new(), left: BTreeSet::new() };
        match fs::read(tasks.dir.join(LEFT)) {
            Ok(left) => tasks.left = serde_json::from_slice(&left)?,
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(e) => return Err(e),
        }
        for entry in fs::read_dir(&tasks.dir)? {
            let name = entry?.file_name();
            let Some(bot) = name.to_str().and_then(|name| name.strip_suffix(".jsonl")) else {
                continue;
            };
            if validate_bot_id(bot).is_ok() {
                let path = tasks.path(bot);
                read_lines(&path, |line| {
                    tasks.apply(serde_json::from_slice(line)?);
                    Ok(())
                })?;
            }
        }
        Ok(tasks)
    }

    fn path(&self, bot: &str) -> PathBuf {
        self.dir.join(format!("{bot}.jsonl"))
    }

    fn apply(&mut self, line: Line) {
        self.next_seq.insert(line.task.bot.clone(), line.seq + 1);
        self.tasks.insert(line.task.id.clone(), line.task);
    }

    /// Every job, oldest first: ids begin with the time.
    pub fn all(&self) -> impl DoubleEndedIterator<Item = &Task> {
        self.tasks.values()
    }

    pub fn of<'a>(&'a self, bot: &'a str) -> impl DoubleEndedIterator<Item = &'a Task> {
        self.all().filter(move |t| t.bot == bot)
    }

    pub fn find(&self, id: &str) -> Option<&Task> {
        self.tasks.get(id)
    }

    pub fn get(&self, id: &str) -> io::Result<&Task> {
        self.find(id).ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, format!("no subagent {id:?}")))
    }

    /// Records a new job, or returns the one the bot started under the same key, with `true`.
    pub fn add(&mut self, mut task: Task, now: u64) -> io::Result<(Task, bool)> {
        let known = self.of(&task.bot).find(|t| t.client_id.is_some() && t.client_id == task.client_id);
        if let Some(known) = known {
            return Ok((known.clone(), true));
        }
        if self.of(&task.bot).filter(|t| t.state.open()).count() >= MAX_OPEN {
            return Err(io::Error::new(
                io::ErrorKind::ResourceBusy,
                format!("{} already has {MAX_OPEN} subagents under way", task.bot),
            ));
        }
        if task.chain >= MAX_CHAIN {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                format!("{MAX_CHAIN} subagents in a row were started in answer to reports; the person has to say how to go on"),
            ));
        }
        task.id = new_id('s', now);
        task.created_at = time::rfc3339(now);
        self.save(task, now).map(|task| (task, false))
    }

    /// Changes a job; nothing changes on an error.
    pub fn change(&mut self, id: &str, now: u64, change: impl FnOnce(&mut Task)) -> io::Result<Task> {
        let mut task = self.get(id)?.clone();
        change(&mut task);
        self.save(task, now)
    }

    fn save(&mut self, mut task: Task, now: u64) -> io::Result<Task> {
        task.updated_at = time::rfc3339(now);
        let line = Line {
            seq: self.next_seq.get(&task.bot).copied().unwrap_or(1),
            at: task.updated_at.clone(),
            task: task.clone(),
        };
        append_line(&self.path(&task.bot), &serde_json::to_vec(&line)?)?;
        self.apply(line);
        Ok(task)
    }

    pub fn left(&self) -> &BTreeSet<String> {
        &self.left
    }

    /// Remembers a job past its bot, until [`Tasks::settle`].
    pub fn leave(&mut self, id: &str) -> io::Result<()> {
        self.left.insert(id.to_owned());
        self.save_left()
    }

    pub fn settle(&mut self, id: &str) -> io::Result<()> {
        self.left.remove(id);
        self.save_left()
    }

    fn save_left(&self) -> io::Result<()> {
        write_atomic(&self.dir.join(LEFT), &serde_json::to_vec(&self.left)?)
    }

    pub fn forget_bot(&mut self, bot: &str) -> io::Result<()> {
        self.tasks.retain(|_, t| t.bot != bot);
        self.next_seq.remove(bot);
        match fs::remove_file(self.path(bot)) {
            Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
            _ => Ok(()),
        }
    }
}

/// A line to know the job by: the one given, else the start of the job.
pub fn title(given: Option<String>, text: &str) -> io::Result<String> {
    let title = given.unwrap_or_else(|| {
        let first = text.lines().find(|line| !line.trim().is_empty()).unwrap_or_default().trim();
        let mut title: String = first.chars().take(60).collect();
        if title.len() < first.len() {
            title.push('…');
        }
        title
    });
    let title = title.trim().to_owned();
    if title.is_empty() || title.chars().any(char::is_control) || title.chars().count() > MAX_TITLE_CHARS {
        let error = format!("a title is one line of at most {MAX_TITLE_CHARS} characters");
        return Err(io::Error::new(io::ErrorKind::InvalidInput, error));
    }
    Ok(title)
}

/// Options that make an agent approve everything by itself. A subagent has the
/// person to ask, so it never gets them.
pub fn approves_itself(argv: &[String]) -> bool {
    argv.iter().any(|arg| {
        let arg = arg.to_ascii_lowercase();
        ["--dangerously", "--yolo", "bypasspermissions", "--allow-dangerously", "danger-full-access", "approval_policy=never", "approval_policy=\"never\""]
            .iter()
            .any(|flag| arg.contains(flag))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn titles_come_from_the_job_unless_given() {
        assert_eq!(title(None, "\n  Fix the login\nand more").unwrap(), "Fix the login");
        assert_eq!(title(None, &"긴".repeat(100)).unwrap(), format!("{}…", "긴".repeat(60)));
        assert_eq!(title(Some(" Login ".into()), "x").unwrap(), "Login");
        assert!(title(Some("two\nlines".into()), "x").is_err());
        assert!(title(Some(String::new()), "x").is_err());
    }

    #[test]
    fn options_that_skip_approval_are_recognised() {
        let argv = |args: &[&str]| args.iter().map(|a| a.to_string()).collect::<Vec<_>>();
        for bad in [
            &["claude", "--dangerously-skip-permissions"][..],
            &["claude", "--permission-mode", "bypassPermissions"],
            &["codex", "--yolo"],
            &["codex", "-c", "approval_policy=\"never\""],
        ] {
            assert!(approves_itself(&argv(bad)), "{bad:?}");
        }
        assert!(!approves_itself(&argv(&["claude", "--model", "opus", "--permission-mode", "plan"])));
    }
}
