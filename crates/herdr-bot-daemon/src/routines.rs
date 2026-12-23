//! Routines: what a bot does by itself, at a time or when something happens.
//!
//! `<home>/.state/routines/<bot>.jsonl` has one line per change, each a whole
//! routine or a whole run as it stood afterwards. What is done about a run
//! follows from that alone (see `service::routines`), so a restart goes on
//! where it stopped. Unlike the other logs this one grows without anybody
//! doing anything, so old runs are dropped when it is opened.
//!
//! Part of the store, whose lock guards the logs.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::io;
use std::path::PathBuf;

use crate::files::{append_line, read_lines, write_atomic};
use crate::paths::validate_bot_id;
use crate::schedule::{self, When};
use crate::store::{create_private_dir, new_id};
use crate::tasks;
use crate::time;

/// What a bot answers when it has nothing to say.
pub const NOTHING_NEW: &str = "NOTHING_NEW";
/// Routines one bot can have, proposed ones included.
pub const MAX_ROUTINES: usize = 50;
/// Proposals of one bot that wait for the person.
pub const MAX_PROPOSED: usize = 5;
const MAX_PROMPT_BYTES: usize = 16_000;
const MAX_CHECK_BYTES: usize = 8_000;
pub const MAX_RETRIES: u32 = 5;
const MAX_GRACE_S: u64 = 86_400;
const MAX_COOLDOWN_S: u64 = 7 * 86_400;
const MAX_PER_DAY: u32 = 1_440;
/// Runs kept for each routine.
const KEPT_RUNS: usize = 100;

pub fn says_nothing(answer: &str) -> bool {
    answer.trim_matches(|c: char| !c.is_alphanumeric()) == NOTHING_NEW
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RoutineState {
    /// By the bot. It does nothing until the person accepts it.
    Proposed,
    Active,
    Paused,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Routine {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_id: Option<String>,
    pub bot: String,
    pub name: String,
    /// What the bot is told each time.
    pub prompt: String,
    /// See `schedule`.
    pub when: String,
    pub time_zone: String,
    /// A shell script that decides whether a run is worth it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub check: Option<String>,
    /// How late a run may start after the machine or the daemon was off.
    pub grace_s: u64,
    /// More attempts after one that failed.
    pub retries: u32,
    /// In a new session each time, beside the bot's own.
    pub fresh: bool,
    /// Says nothing when nothing is new.
    pub quiet: bool,
    /// The person's screen says how each run ended.
    pub notify: bool,
    /// The least time between two starts.
    pub cooldown_s: u64,
    pub max_per_day: u32,
    pub state: RoutineState,
    /// Up to when its times were dealt with.
    pub since_ms: u64,
    /// The day of the last start in its time zone, and the starts on it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub day: Option<String>,
    #[serde(default)]
    pub day_runs: u32,
    /// The person's screen was told of the proposal.
    #[serde(default)]
    pub told: bool,
    pub created_at: String,
    pub updated_at: String,
}

impl Routine {
    fn day(&self, now: u64) -> Option<String> {
        Some(schedule::day(now, &schedule::zone(&self.time_zone).ok()?).to_string())
    }

    /// How often it started on the present day.
    pub fn started_today(&self, now: u64) -> u32 {
        if self.day == self.day(now) { self.day_runs } else { 0 }
    }

    /// Checks everything a person or a bot can set.
    pub fn validate(&mut self) -> io::Result<()> {
        let when = When::parse(&self.when)?;
        schedule::zone(&self.time_zone)?;
        self.when = self.when.split_whitespace().collect::<Vec<_>>().join(" ");
        self.name = tasks::title(Some(self.name.clone()).filter(|n| !n.trim().is_empty()), &self.prompt)?;
        let within = |what: &str, value: u64, min: u64, max: u64| match (min..=max).contains(&value) {
            true => Ok(()),
            false => Err(invalid(format!("{what} goes from {min} to {max}"))),
        };
        within("grace (seconds)", self.grace_s, 0, MAX_GRACE_S)?;
        within("cooldown (seconds)", self.cooldown_s, 0, MAX_COOLDOWN_S)?;
        within("retries", self.retries.into(), 0, MAX_RETRIES.into())?;
        within("runs a day", self.max_per_day.into(), 1, MAX_PER_DAY.into())?;
        if matches!(when, When::Event(_)) {
            // Events come in bursts, and what the bot does can cause the next one.
            within("the cooldown of a routine that follows events (seconds)", self.cooldown_s, 10, MAX_COOLDOWN_S)?;
        }
        if self.prompt.trim().is_empty() || self.prompt.len() > MAX_PROMPT_BYTES || self.prompt.contains('\0') {
            return Err(invalid(format!("a routine needs a prompt of at most {MAX_PROMPT_BYTES} bytes")));
        }
        self.check = self.check.take().filter(|check| !check.trim().is_empty());
        if self.check.as_ref().is_some_and(|check| check.len() > MAX_CHECK_BYTES || check.contains('\0')) {
            return Err(invalid(format!("a check has at most {MAX_CHECK_BYTES} bytes; put more into a script file")));
        }
        Ok(())
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Cause {
    Schedule,
    Event,
    /// The person asked for it.
    Person,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RunState {
    /// To be checked and started, or started again after a failure.
    Due,
    /// Waits for the bot to be idle.
    Queued,
    Running,
    Done,
    Failed,
    /// It did not start, and `error` says why.
    Skipped,
}

impl RunState {
    pub fn open(self) -> bool {
        matches!(self, RunState::Due | RunState::Queued | RunState::Running)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Run {
    pub id: String,
    pub routine: String,
    pub bot: String,
    pub cause: Cause,
    /// When it should have started.
    pub due_at: String,
    /// What happened, for an event.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub event: Option<Value>,
    pub state: RunState,
    /// Counts from 1.
    pub attempt: u32,
    /// It started something, and counts for the day.
    #[serde(default)]
    pub counted: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_attempt_ms: Option<u64>,
    /// What the check printed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub check: Option<String>,
    /// The message to the bot, or the job of a fresh run.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task: Option<String>,
    /// The start of what the bot answered.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answer: Option<String>,
    /// Its harness did not say that the answer is the one to this run alone.
    #[serde(default)]
    pub unsure: bool,
    /// There was nothing new.
    #[serde(default)]
    pub nothing_new: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// How often in a row it was skipped for the same reason.
    pub count: u32,
    /// The person's screen is still to be told how it ended.
    #[serde(default)]
    pub tell: bool,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Record {
    Routine(Routine),
    Run(Run),
    Deleted(String),
    /// A run that another one stands for.
    Merged { routine: String, run: String },
}

#[derive(Debug, Serialize, Deserialize)]
struct Line {
    at: String,
    #[serde(flatten)]
    record: Record,
}

pub struct Routines {
    dir: PathBuf,
    routines: BTreeMap<String, Routine>,
    /// Per routine, oldest first.
    runs: HashMap<String, Vec<Run>>,
}

impl Routines {
    pub fn open(dir: PathBuf) -> io::Result<Self> {
        create_private_dir(&dir)?;
        let mut routines = Self { dir, routines: BTreeMap::new(), runs: HashMap::new() };
        for entry in fs::read_dir(&routines.dir)? {
            let name = entry?.file_name();
            let Some(bot) = name.to_str().and_then(|name| name.strip_suffix(".jsonl")) else {
                continue;
            };
            if validate_bot_id(bot).is_ok() {
                let mut lines = 0;
                read_lines(&routines.path(bot), |line| {
                    let line: Line = serde_json::from_slice(line)?;
                    routines.apply(line.record);
                    lines += 1;
                    Ok(())
                })?;
                routines.compact(bot, lines)?;
            }
        }
        Ok(routines)
    }

    fn path(&self, bot: &str) -> PathBuf {
        self.dir.join(format!("{bot}.jsonl"))
    }

    fn apply(&mut self, record: Record) {
        match record {
            Record::Routine(routine) => drop(self.routines.insert(routine.id.clone(), routine)),
            Record::Deleted(id) => {
                self.routines.remove(&id);
                self.runs.remove(&id);
            }
            Record::Merged { routine, run } => {
                if let Some(runs) = self.runs.get_mut(&routine) {
                    runs.retain(|known| known.id != run);
                }
            }
            Record::Run(run) => {
                let runs = self.runs.entry(run.routine.clone()).or_default();
                match runs.iter_mut().rfind(|known| known.id == run.id) {
                    Some(known) => *known = run,
                    None => runs.push(run),
                }
                let old = runs.len().saturating_sub(KEPT_RUNS);
                runs.drain(..old);
            }
        }
    }

    /// Writes the log anew once most of it is history nobody can see.
    fn compact(&self, bot: &str, lines: usize) -> io::Result<()> {
        let of = self.of(bot);
        let records = of.flat_map(|routine| {
            let runs = self.runs(&routine.id).iter().cloned().map(Record::Run);
            [Record::Routine(routine.clone())].into_iter().chain(runs)
        });
        let records: Vec<_> = records.collect();
        if lines <= records.len() * 4 + 100 {
            return Ok(());
        }
        let mut text = Vec::new();
        for record in records {
            let at = match &record {
                Record::Routine(routine) => routine.updated_at.clone(),
                Record::Run(run) => run.updated_at.clone(),
                Record::Deleted(_) | Record::Merged { .. } => String::new(),
            };
            serde_json::to_writer(&mut text, &Line { at, record })?;
            text.push(b'\n');
        }
        write_atomic(&self.path(bot), &text)
    }

    /// On an error neither the file nor memory changed.
    fn append(&mut self, bot: &str, record: Record, now: u64) -> io::Result<()> {
        let line = Line { at: time::rfc3339(now), record };
        append_line(&self.path(bot), &serde_json::to_vec(&line)?)?;
        self.apply(line.record);
        Ok(())
    }

    /// Oldest first: ids begin with the time.
    pub fn all(&self) -> impl DoubleEndedIterator<Item = &Routine> {
        self.routines.values()
    }

    pub fn of<'a>(&'a self, bot: &'a str) -> impl DoubleEndedIterator<Item = &'a Routine> {
        self.all().filter(move |r| r.bot == bot)
    }

    pub fn find(&self, id: &str) -> Option<&Routine> {
        self.routines.get(id)
    }

    pub fn get(&self, id: &str) -> io::Result<&Routine> {
        self.find(id).ok_or_else(|| missing("routine", id))
    }

    /// Records a new one, or returns the one made under the same key, with
    /// `true`. A bot that proposes the same again gets the first one too.
    pub fn add(&mut self, mut routine: Routine, now: u64) -> io::Result<(Routine, bool)> {
        routine.validate()?;
        let same = |r: &&Routine| {
            (routine.client_id.is_some() && r.client_id == routine.client_id)
                || (r.state == RoutineState::Proposed
                    && routine.state == RoutineState::Proposed
                    && (&r.prompt, &r.when, &r.check) == (&routine.prompt, &routine.when, &routine.check))
        };
        if let Some(known) = self.of(&routine.bot).find(same) {
            return Ok((known.clone(), true));
        }
        let full = |what: String| io::Error::new(io::ErrorKind::ResourceBusy, what);
        if self.of(&routine.bot).count() >= MAX_ROUTINES {
            return Err(full(format!("{} already has {MAX_ROUTINES} routines", routine.bot)));
        }
        let proposed = self.of(&routine.bot).filter(|r| r.state == RoutineState::Proposed).count();
        if routine.state == RoutineState::Proposed && proposed >= MAX_PROPOSED {
            return Err(full(format!("{proposed} proposals already wait for the person")));
        }
        routine.id = new_id('r', now);
        routine.created_at = time::rfc3339(now);
        routine.since_ms = now;
        self.save(routine, now).map(|routine| (routine, false))
    }

    /// Changes a routine; nothing changes on an error.
    pub fn change(&mut self, id: &str, now: u64, change: impl FnOnce(&mut Routine)) -> io::Result<Routine> {
        let mut routine = self.get(id)?.clone();
        change(&mut routine);
        routine.validate()?;
        self.save(routine, now)
    }

    fn save(&mut self, mut routine: Routine, now: u64) -> io::Result<Routine> {
        routine.updated_at = time::rfc3339(now);
        self.append(&routine.bot.clone(), Record::Routine(routine.clone()), now)?;
        Ok(routine)
    }

    pub fn delete(&mut self, id: &str, now: u64) -> io::Result<()> {
        let bot = self.get(id)?.bot.clone();
        self.append(&bot, Record::Deleted(id.to_owned()), now)
    }

    /// Of one routine, oldest first.
    pub fn runs(&self, routine: &str) -> &[Run] {
        self.runs.get(routine).map_or(&[], Vec::as_slice)
    }

    pub fn all_runs(&self) -> impl Iterator<Item = &Run> {
        self.runs.values().flatten()
    }

    pub fn run(&self, id: &str) -> io::Result<&Run> {
        self.all_runs().find(|run| run.id == id).ok_or_else(|| missing("run", id))
    }

    pub fn add_run(&mut self, routine: &Routine, cause: Cause, due: u64, event: Option<Value>, now: u64) -> io::Result<Run> {
        self.save_run(new_run(routine, cause, due, event, now), now)
    }

    /// Something was started for a run, which counts for the day.
    pub fn count(&mut self, id: &str, now: u64) -> io::Result<()> {
        self.change(id, now, |routine| {
            routine.day_runs = routine.started_today(now) + 1;
            routine.day = routine.day(now);
        })?;
        Ok(())
    }

    /// Records that a time or an event passed without a run.
    pub fn skip(&mut self, routine: &Routine, cause: Cause, due: u64, why: &str, now: u64) -> io::Result<()> {
        self.save_skipped(new_run(routine, cause, due, None, now), why, now)
    }

    /// The same for a run that was begun already.
    pub fn skip_run(&mut self, id: &str, why: &str, now: u64) -> io::Result<()> {
        let run = self.run(id)?.clone();
        self.save_skipped(run, why, now)
    }

    /// The same reason again and again is one line in the history.
    fn save_skipped(&mut self, mut run: Run, why: &str, now: u64) -> io::Result<()> {
        run.state = RunState::Skipped;
        run.error = Some(why.to_owned());
        let begun = self.runs(&run.routine).iter().any(|known| known.id == run.id);
        let before = self.runs(&run.routine).iter().rfind(|known| known.id != run.id);
        let same = before.filter(|b| (b.state, b.cause, &b.error) == (run.state, run.cause, &run.error)).cloned();
        let Some(before) = same else {
            return self.save_run(run, now).map(drop);
        };
        if begun {
            let merged = Record::Merged { routine: run.routine.clone(), run: run.id.clone() };
            self.append(&run.bot, merged, now)?;
        }
        self.save_run(Run { count: before.count + 1, due_at: run.due_at, ..before }, now).map(drop)
    }

    pub fn change_run(&mut self, id: &str, now: u64, change: impl FnOnce(&mut Run)) -> io::Result<Run> {
        let mut run = self.run(id)?.clone();
        change(&mut run);
        self.save_run(run, now)
    }

    fn save_run(&mut self, mut run: Run, now: u64) -> io::Result<Run> {
        run.updated_at = time::rfc3339(now);
        self.append(&run.bot.clone(), Record::Run(run.clone()), now)?;
        Ok(run)
    }

    pub fn forget_bot(&mut self, bot: &str) -> io::Result<()> {
        let gone: Vec<_> = self.of(bot).map(|r| r.id.clone()).collect();
        for id in gone {
            self.apply(Record::Deleted(id));
        }
        match fs::remove_file(self.path(bot)) {
            Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
            _ => Ok(()),
        }
    }
}

fn new_run(routine: &Routine, cause: Cause, due: u64, event: Option<Value>, now: u64) -> Run {
    Run {
        id: new_id('u', now),
        routine: routine.id.clone(),
        bot: routine.bot.clone(),
        cause,
        due_at: time::rfc3339(due),
        event,
        state: RunState::Due,
        attempt: 1,
        next_attempt_ms: None,
        check: None,
        message_id: None,
        task: None,
        answer: None,
        nothing_new: false,
        error: None,
        count: 1,
        tell: false,
        counted: false,
        unsure: false,
        created_at: time::rfc3339(now),
        updated_at: String::new(),
    }
}

fn invalid(message: impl Into<String>) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, message.into())
}

fn missing(what: &str, id: &str) -> io::Error {
    io::Error::new(io::ErrorKind::NotFound, format!("no {what} {id:?}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn routine() -> Routine {
        Routine {
            id: String::new(),
            client_id: None,
            bot: "ada".into(),
            name: String::new(),
            prompt: "Look at the build".into(),
            when: "every  1h".into(),
            time_zone: "UTC".into(),
            check: Some(" ".into()),
            grace_s: 3600,
            retries: 1,
            fresh: false,
            quiet: false,
            notify: true,
            cooldown_s: 0,
            max_per_day: 10,
            state: RoutineState::Active,
            since_ms: 0,
            day: None,
            day_runs: 0,
            told: false,
            created_at: String::new(),
            updated_at: String::new(),
        }
    }

    #[test]
    fn settings_are_checked_and_tidied() {
        let mut fine = routine();
        fine.validate().unwrap();
        assert_eq!((fine.name.as_str(), fine.when.as_str(), fine.check), ("Look at the build", "every 1h", None));
        let refused = |change: fn(&mut Routine)| {
            let mut routine = routine();
            change(&mut routine);
            assert!(routine.validate().is_err(), "{routine:?}");
        };
        refused(|r| r.when = "soon".into());
        refused(|r| r.time_zone = "Mars/Base".into());
        refused(|r| r.prompt = " ".into());
        refused(|r| r.name = "two\nlines".into());
        refused(|r| r.retries = 6);
        refused(|r| r.max_per_day = 0);
        refused(|r| r.grace_s = 86_401);
        // Nothing keeps one that follows events from causing them but this.
        refused(|r| r.when = "on done of bob".into());
    }

    #[test]
    fn the_log_is_replayed_and_kept_short() {
        let tmp = tempfile::tempdir().unwrap();
        let open = || Routines::open(tmp.path().join("routines")).unwrap();
        let lines = || fs::read_to_string(tmp.path().join("routines/ada.jsonl")).unwrap().lines().count();
        let mut routines = open();
        let (made, _) = routines.add(routine(), 5).unwrap();
        let gone = routines.add(routine(), 6).unwrap().0;
        routines.delete(&gone.id, 7).unwrap();
        for n in 0..300 {
            let run = routines.add_run(&made, Cause::Schedule, n, None, n).unwrap();
            routines.change_run(&run.id, n, |run| run.state = RunState::Done).unwrap();
        }
        routines.count(&made.id, 5).unwrap();
        for n in 0..5 {
            routines.skip(&made, Cause::Schedule, n, "off", n).unwrap();
        }
        assert_eq!((routines.runs(&made.id).len(), routines.runs(&made.id).last().unwrap().count), (KEPT_RUNS, 5));
        let before = lines();
        let known = open();
        assert!(lines() < before / 4, "{before} lines became {}", lines());
        for again in [known, open()] {
            let known: Vec<_> = again.all().collect();
            assert_eq!((known.len(), &known[0].id, known[0].day_runs), (1, &made.id, 1));
            assert_eq!(again.runs(&made.id), routines.runs(&made.id));
        }
    }
}
