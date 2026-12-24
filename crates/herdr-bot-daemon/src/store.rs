//! The durable message store: one append-only JSONL log per bot in
//! `<home>/.state/messages/<id>.jsonl`.
//!
//! A log is both the transcript and the queue: every line is one event with the
//! message as it stood afterwards, and the queue is what replaying the lines
//! gives. A change therefore lands in history and queue together or not at all.
//! Each append is synced before it is acknowledged. A line cut short by a crash
//! was never acknowledged and is dropped on open.
//!
//! Rooms live beside the logs in `<home>/.state/rooms` (see `rooms`), changes to
//! bots' memory and skills in `<home>/.state/changes` (see `changes`), subagents
//! in `<home>/.state/tasks` (see `tasks`), routines in `<home>/.state/routines`
//! (see `routines`).
//!
//! One process owns the store at a time (`.state/lock`).

use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::hash::{BuildHasher, Hasher};
use std::io::{self, BufRead, BufReader};
use std::path::PathBuf;

use crate::changes::Changes;
use crate::channels::store::{Channels, Reader};
use crate::files::{FileLock, append_line, read_lines};
use crate::paths::{BotHome, validate_bot_id};
use crate::mentions::USER;
use crate::registry;
use crate::replies::MAX_REPLY_BYTES;
use crate::tasks::Tasks;
use crate::rooms::{Rooms, delivery_prefix};
use crate::routines::{Routines, says_nothing};
use crate::time;

/// `hc send` takes the text as one argument, and Windows caps a command line at 32,767 characters.
pub const MAX_TEXT_BYTES: usize = 24_000;
const PREVIEW_CHARS: usize = 160;
const MAX_KEY_BYTES: usize = 128;
/// A room delivery's key holds a room id, a message id and a bot id.
const MAX_ROOM_KEY_BYTES: usize = 320;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum State {
    Queued,
    Delivering,
    Delivered,
    Failed,
    /// Taken back before it was typed.
    Cancelled,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    /// From the person.
    Message,
    /// From another bot.
    Dm,
    /// From another bot, which gets the answer back (see `service::assistant`).
    Question,
    /// What came of such a question; `from` is the bot that was asked.
    Answer,
    /// From a room, with its context (see `rooms`).
    Room,
    /// The end of a subagent, with its report; `from` is its id (see `tasks`).
    Task,
    /// A routine is due; `from` is its id (see `routines`).
    Routine,
    /// From outside, through a messenger; `from` is the sender there (see `channels`).
    Channel,
    /// Asks the bot what is worth remembering (see `service::knowledge`).
    Reflection,
    /// What the bot answered in its terminal (see `replies`).
    Reply,
    /// A question to the person with answers to pick from, and what they
    /// picked (see `service::choices`).
    Choice,
}

/// What a history line records.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Event {
    Queued,
    /// The bot had no terminal, so one was started for this message.
    TerminalStarted,
    Delivering,
    Delivered,
    /// Nothing was typed: the bot stopped being ready. Not counted as an attempt.
    Deferred,
    /// An attempt failed; another follows after a backoff.
    Retrying,
    Failed,
    Cancelled,
    /// Taken back while it was being typed: not queued again if that fails.
    Revoked,
    /// Found half-delivered after a restart and queued again.
    Recovered,
    /// This bot wrote to `message.bot`.
    Sent,
    /// This bot ended a turn with these words, for the person, or asks them something.
    Replied,
}

/// Answers to pick from.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Choice {
    pub options: Vec<Offer>,
    /// More than one may be picked.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub several: bool,
    /// Only with an answer: what was asked.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub question: String,
    /// Only with an answer: which of the options, from 0. None, if the person passed the question over.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub picked: Vec<usize>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Offer {
    pub label: String,
    /// What it comes down to.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub description: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Message {
    pub message_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_id: Option<String>,
    /// The recipient.
    pub bot: String,
    pub kind: Kind,
    /// `user`, or the sending bot's id.
    pub from: String,
    /// Left out of history lines after the first one.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub text: String,
    /// Left out the same way.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub choice: Option<Choice>,
    pub state: State,
    pub attempts: u32,
    /// Terminals started for this message.
    #[serde(default)]
    pub launches: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_attempt_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    /// What led to it, if another bot wrote it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trail: Option<Trail>,
    /// The terminal of the last attempt.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal: Option<String>,
    /// Why it is cancelled instead of being queued again.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revoked: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

impl Message {
    /// Queued, and not tried yet.
    fn new(message_id: String, kind: Kind, from: String, bot: String, text: String, now: u64) -> Self {
        let at = time::rfc3339(now);
        Self {
            message_id,
            client_id: None,
            bot,
            kind,
            from,
            text,
            choice: None,
            state: State::Queued,
            attempts: 0,
            launches: 0,
            next_attempt_ms: None,
            last_error: None,
            trail: None,
            terminal: None,
            revoked: None,
            created_at: at.clone(),
            updated_at: at,
        }
    }
}

/// What led to something a bot does.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Trail {
    /// So many questions and jobs in a row, without a word from anybody else.
    pub chain: u32,
    /// Somebody outside may have begun it (see `channels`).
    #[serde(default)]
    pub outside: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct HistoryEntry {
    /// Rises by one per line of this bot's log.
    pub seq: u64,
    pub at: String,
    pub event: Event,
    pub message: Message,
}

#[derive(Clone, Debug)]
pub struct NewMessage {
    pub bot: String,
    pub kind: Kind,
    pub from: String,
    pub text: String,
    /// The caller's own id for the message; made up when missing.
    pub message_id: Option<String>,
    /// The caller's idempotency key, unique per recipient and sender.
    pub client_id: Option<String>,
    /// For what another bot wrote.
    pub trail: Option<Trail>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
pub struct Counts {
    pub queued: usize,
    pub delivering: usize,
    pub delivered: usize,
    pub failed: usize,
    pub cancelled: usize,
}

/// The last thing said between a bot and somebody, for lists.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Said {
    pub from: String,
    pub kind: Kind,
    /// Its start, on one line.
    pub text: String,
    /// A turn that ended in an error.
    pub failed: bool,
    pub at: String,
}

#[derive(Default)]
struct Log {
    next_seq: u64,
    /// Messages to this bot, oldest first.
    messages: Vec<Message>,
    /// Ids of what this bot wrote to others.
    sent: HashSet<String>,
    /// Questions of this bot whose answers are in its queue, or were.
    told: HashSet<String>,
    /// Ids of what this bot answered.
    replies: HashSet<String>,
    /// Questions to the person that wait for an answer, oldest first, and
    /// whether the person was told of each. That is not on record: after a
    /// restart they are told once more.
    open: Vec<(Message, bool)>,
    turns: Turns,
    /// The delivered message whose turn is under way, if its answer matters.
    asked: Option<String>,
    /// What the harness said began the present turn. Not on record: without it
    /// an answer is only taken for the one to `asked`.
    turn: Option<Turn>,
    /// Something is typed in since that turn began. Its answer may still be on
    /// the way, but the next prompt begins another turn.
    turn_over: bool,
    /// That turn is the first since something was typed in, and the harness
    /// did not name it. So it may be that.
    unnamed: bool,
    answers: HashMap<String, Answer>,
    last: Option<Said>,
}

/// What began a turn, by the mark in what was typed (see [`mark`]).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Turn {
    /// The message; none when it was something else, such as the person typing.
    pub message_id: Option<String>,
    /// Something else was typed in since.
    pub mixed: bool,
}

impl Turn {
    /// How an answer's record names it.
    fn key(&self) -> String {
        let how = if self.mixed { "follows" } else { "answers" };
        format!("{how}:{}", self.message_id.as_deref().unwrap_or_default())
    }
}

/// What a bot answered.
#[derive(Clone, Debug, Default)]
pub struct NewReply {
    pub id: Option<String>,
    pub text: String,
    /// Its turn ended in an error, and the text says which.
    pub failed: bool,
    /// What the harness says began the turn, if it says so with the answer.
    pub turn: Option<Turn>,
    /// A routine's session of its own found it out: no turn in the bot's terminal ended with it.
    pub by_routine: bool,
}

/// How the turn that a message started ended.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Answer {
    pub text: String,
    /// The harness said that this message began the turn, and nothing was typed since.
    pub sure: bool,
    /// It ended in an error, and the text says which.
    pub failed: bool,
}

/// Turns since the bot was last asked to reflect. A harness that reports its
/// answers also tells of turns started in the terminal; for others, each
/// delivered message is one.
#[derive(Default)]
struct Turns {
    delivered: u32,
    replied: u32,
    /// The next answer is the one to the question itself.
    reflecting: bool,
}

impl Turns {
    fn count(&mut self, event: Event, kind: Kind) {
        match (event, kind) {
            (Event::Queued, Kind::Reflection) => *self = Self::default(),
            (Event::Delivered, Kind::Reflection) => {
                *self = Self { reflecting: true, ..Self::default() };
            }
            (Event::Delivered, _) => self.delivered += 1,
            (Event::Replied, Kind::Routine | Kind::Choice) => {}
            (Event::Replied, _) if self.reflecting => self.reflecting = false,
            (Event::Replied, _) => self.replied += 1,
            _ => {}
        }
    }
}

pub struct Store {
    home: BotHome,
    logs: BTreeMap<String, Log>,
    pub rooms: Rooms,
    pub changes: Changes,
    pub tasks: Tasks,
    pub routines: Routines,
    pub channels: Channels,
    _lock: FileLock,
}

impl Store {
    /// `None` while another process owns the store. Finishes what a crash
    /// interrupted: half-done deletions, and deliveries whose outcome nobody
    /// recorded, which are queued again.
    pub fn try_open(home: &BotHome, now: u64) -> io::Result<Option<Self>> {
        let state = home.state_dir();
        create_private_dir(&state)?;
        let Some(lock) = FileLock::try_acquire(&state.join("lock"))? else {
            return Ok(None);
        };
        create_private_dir(&state.join("messages"))?;
        create_private_dir(&state.join("rooms"))?;
        let mut store = Self {
            home: home.clone(),
            logs: BTreeMap::new(),
            rooms: Rooms::open(state.join("rooms"))?,
            changes: Changes::open(state.join("changes"))?,
            tasks: Tasks::open(state.join("tasks"))?,
            routines: Routines::open(state.join("routines"))?,
            channels: Channels::open(state.join("channels"), now)?,
            _lock: lock,
        };
        for id in registry::trashed(home)? {
            // The log of an id in use again is the new bot's: creating it
            // dropped the old one (see `finish_deletion`).
            if !registry::exists(home, &id)? {
                store.remove_bot(&id, now)?;
            }
            registry::empty_trash(home, &id)?;
        }
        for entry in fs::read_dir(state.join("messages"))? {
            let name = entry?.file_name();
            let Some(bot) = name.to_str().and_then(|name| name.strip_suffix(".jsonl")) else {
                continue;
            };
            if validate_bot_id(bot).is_ok() {
                let log = store.replay(bot)?;
                store.logs.insert(bot.to_owned(), log);
            }
        }
        store.recover(now)?;
        Ok(Some(store))
    }

    /// Whether some process owns the store of `home` now.
    pub fn in_use(home: &BotHome) -> bool {
        matches!(FileLock::try_acquire(&home.state_dir().join("lock")), Ok(None))
    }

    fn path(&self, bot: &str) -> PathBuf {
        let messages = self.home.state_dir().join("messages");
        messages.join(format!("{bot}.jsonl"))
    }

    fn replay(&self, bot: &str) -> io::Result<Log> {
        let mut log = Log::default();
        read_lines(&self.path(bot), |line| {
            log.apply(bot, serde_json::from_slice(line)?);
            Ok(())
        })?;
        Ok(log)
    }

    fn recover(&mut self, now: u64) -> io::Result<()> {
        let stuck: Vec<(String, String)> = self
            .logs
            .iter()
            .flat_map(|(bot, log)| {
                let stuck = log.messages.iter().filter(|m| m.state == State::Delivering);
                stuck.map(|m| (bot.clone(), m.message_id.clone()))
            })
            .collect();
        for (bot, id) in stuck {
            self.change(&bot, &id, Event::Recovered, now, |m| {
                m.state = State::Queued;
                m.next_attempt_ms = None;
                m.last_error = Some("the daemon stopped during delivery".into());
            })?;
        }
        Ok(())
    }

    /// Appends one line, then applies it. On an error neither the file nor memory changed.
    fn append(&mut self, bot: &str, event: Event, message: Message, now: u64) -> io::Result<()> {
        let mut entry = HistoryEntry {
            seq: self.logs.get(bot).map_or(1, |log| log.next_seq.max(1)),
            at: time::rfc3339(now),
            event,
            message,
        };
        if !matches!(event, Event::Queued | Event::Sent | Event::Replied) {
            entry.message.text = String::new();
            entry.message.choice = None;
        }
        append_line(&self.path(bot), &serde_json::to_vec(&entry)?)?;
        let log = self.logs.entry(bot.to_owned()).or_default();
        log.apply(bot, entry);
        Ok(())
    }

    /// Queues a message, or returns the one already stored under the same
    /// `message_id`, or `client_id` from the same sender, with `true`.
    pub fn enqueue(&mut self, new: NewMessage, now: u64) -> io::Result<(Message, bool)> {
        validate_bot_id(&new.bot)?;
        validate_text(&new.text)?;
        for key in [&new.message_id, &new.client_id].into_iter().flatten() {
            let room = new.kind == Kind::Room;
            validate_key(key, if room { MAX_ROOM_KEY_BYTES } else { MAX_KEY_BYTES })?;
        }
        let known = self.messages(&new.bot).iter().find(|m| {
            new.message_id.as_ref() == Some(&m.message_id)
                || (new.client_id.is_some()
                    && (&new.client_id, new.kind, &new.from) == (&m.client_id, m.kind, &m.from))
        });
        let (message, duplicate) = match known {
            Some(message) => (message.clone(), true),
            None => {
                let id = new.message_id.unwrap_or_else(|| new_message_id(now));
                let message = Message {
                    client_id: new.client_id,
                    trail: new.trail,
                    ..Message::new(id, new.kind, new.from, new.bot.clone(), new.text, now)
                };
                self.append(&new.bot, Event::Queued, message.clone(), now)?;
                (message, false)
            }
        };
        // Also on a repeat: a crash may have come between the two logs.
        if matches!(message.kind, Kind::Dm | Kind::Question)
            && !self
                .logs
                .get(&message.from)
                .is_some_and(|log| log.sent.contains(&message.message_id))
        {
            let sender = message.from.clone();
            self.append(&sender, Event::Sent, message.clone(), now)?;
        }
        Ok((message, duplicate))
    }

    /// Records what `bot` answered, or the error its turn ended in. It is for
    /// reading only and never queued. `false` if that id is recorded already.
    pub fn reply(&mut self, bot: &str, new: NewReply, now: u64) -> io::Result<(String, bool)> {
        let NewReply { id, text, failed, turn, by_routine } = new;
        validate_bot_id(bot)?;
        validate_length(&text, MAX_REPLY_BYTES)?;
        let id = id.unwrap_or_else(|| new_message_id(now));
        validate_message_id(&id)?;
        if self.logs.get(bot).is_some_and(|log| log.replies.contains(&id)) {
            return Ok((id, false));
        }
        let told = self.logs.get_mut(bot).filter(|_| !by_routine).and_then(|log| log.turn.take());
        let kind = if by_routine { Kind::Routine } else { Kind::Reply };
        let message = Message {
            client_id: turn.or(told).map(|turn| turn.key()),
            state: if failed { State::Failed } else { State::Delivered },
            ..Message::new(id.clone(), kind, bot.to_owned(), USER.into(), text, now)
        };
        self.append(bot, Event::Replied, message, now)?;
        Ok((id, true))
    }

    /// Records a question of `bot` to the person, which is open until they
    /// answer it, pass it over, or write something else. Returns its id, and
    /// `false` if it is recorded already, or the same one is open.
    pub fn ask(&mut self, bot: &str, id: Option<String>, question: &str, choice: Choice, now: u64) -> io::Result<(String, bool)> {
        validate_bot_id(bot)?;
        validate_text(question)?;
        id.as_deref().map_or(Ok(()), validate_message_id)?;
        if let Some(id) = self.asked(bot, id.as_deref(), question, &choice) {
            return Ok((id, false));
        }
        let id = id.unwrap_or_else(|| new_message_id(now));
        let message = Message {
            choice: Some(choice),
            state: State::Delivered,
            // What somebody outside began stays so, also with the person's answer.
            trail: self.outside(bot).then_some(Trail { chain: 0, outside: true }),
            ..Message::new(id.clone(), Kind::Choice, bot.to_owned(), USER.into(), question.to_owned(), now)
        };
        self.append(bot, Event::Replied, message, now)?;
        Ok((id, true))
    }

    /// The id of such a question, if it is recorded already or the same one is open.
    pub fn asked(&self, bot: &str, id: Option<&str>, question: &str, choice: &Choice) -> Option<String> {
        if let Some(id) = id.filter(|id| self.logs.get(bot).is_some_and(|log| log.replies.contains(*id))) {
            return Some(id.to_owned());
        }
        let same = self.open(bot).find(|m| m.text == question && m.choice.as_ref() == Some(choice))?;
        Some(same.message_id.clone())
    }

    /// Questions of `bot` to the person that are open, oldest first.
    pub fn open(&self, bot: &str) -> impl Iterator<Item = &Message> {
        self.logs.get(bot).into_iter().flat_map(|log| log.open.iter().map(|(m, _)| m))
    }

    /// Those of all bots that the person was not told of yet.
    pub fn open_untold(&self) -> impl Iterator<Item = &Message> {
        self.logs.values().flat_map(|log| log.open.iter().filter(|(_, told)| !told).map(|(m, _)| m))
    }

    pub fn told_open(&mut self, id: &str) {
        let open = self.logs.values_mut().flat_map(|log| log.open.iter_mut());
        open.filter(|(m, _)| m.message_id == id).for_each(|(_, told)| *told = true);
    }

    /// Queues what the person picked of an open question's options, by their
    /// places. Nothing means that they passed it over. `None` when it is not open.
    pub fn pick(&mut self, bot: &str, id: &str, picked: Vec<usize>, now: u64) -> io::Result<Option<Message>> {
        let Some(asked) = self.open(bot).find(|m| m.message_id == id).cloned() else { return Ok(None) };
        let offered = asked.choice.unwrap_or_default();
        let labels: Vec<_> = picked.iter().filter_map(|n| offered.options.get(*n)).map(|offer| offer.label.as_str()).collect();
        let text = if labels.is_empty() { "Skipped".to_owned() } else { labels.join(", ") };
        let message = Message {
            client_id: Some(asked.message_id),
            choice: Some(Choice { question: asked.text, picked, ..offered }),
            trail: asked.trail,
            ..Message::new(new_message_id(now), Kind::Choice, USER.into(), bot.to_owned(), text, now)
        };
        self.append(bot, Event::Queued, message.clone(), now)?;
        Ok(Some(message))
    }

    /// What the person answered to a question that is no longer open, unless in their own words.
    pub fn picked(&self, bot: &str, id: &str) -> Option<&Message> {
        self.messages(bot).iter().find(|m| m.kind == Kind::Choice && m.client_id.as_deref() == Some(id))
    }

    /// The message that began the bot's present turn: the one its harness
    /// names, or else the last one typed in. None if it was something else,
    /// such as the person typing.
    fn began(&self, bot: &str) -> Option<&Message> {
        let log = self.logs.get(bot)?;
        match log.turn.as_ref().filter(|_| !log.turn_over && !log.unnamed) {
            Some(turn) => log.typed().find(|m| Some(&m.message_id) == turn.message_id.as_ref()),
            None => log.typed().max_by_key(|m| &m.updated_at),
        }
    }

    /// Whether a message may come from somebody outside (see `channels`), also
    /// through other bots and jobs.
    fn from_outside(&self, message: &Message) -> bool {
        match message.kind {
            Kind::Channel => true,
            Kind::Room => message.client_id.as_ref().is_some_and(|key| self.rooms.from_outside(key)),
            Kind::Task => self.tasks.find(&message.from).is_some_and(|task| task.outside),
            _ => message.trail.is_some_and(|trail| trail.outside),
        }
    }

    /// Whether what the bot does now may.
    pub fn outside(&self, bot: &str) -> bool {
        self.began(bot).is_some_and(|message| self.from_outside(message))
    }

    /// Whether anything did since the bot last looked back at its turns.
    pub fn outside_lately(&self, bot: &str) -> bool {
        let Some(log) = self.logs.get(bot) else { return false };
        let last = log.typed().filter(|m| m.kind == Kind::Reflection).map(|m| &m.updated_at).max();
        log.typed().any(|m| Some(&m.updated_at) > last && self.from_outside(m))
    }

    /// What leads to the bot's present turn, as far as the daemon began it.
    pub fn trail(&self, bot: &str) -> Trail {
        let Some(began) = self.began(bot) else { return Trail::default() };
        let chain = match began.kind {
            // One more than the job it was told about.
            Kind::Task => self.tasks.find(&began.from).map_or(0, |task| task.chain + 1),
            _ => began.trail.map_or(0, |trail| trail.chain),
        };
        Trail { chain, outside: self.from_outside(began) }
    }

    /// Questions between bots that the asking one was told nothing of yet.
    pub fn questions(&self) -> impl Iterator<Item = &Message> {
        let asked = self.logs.values().flat_map(|log| log.messages.iter().filter(|m| m.kind == Kind::Question));
        asked.filter(|m| !self.logs.get(&m.from).is_some_and(|log| log.told.contains(&m.message_id)))
    }

    /// The harness is about to begin a turn, or was told more during one.
    pub fn prompted(&mut self, bot: &str, message_id: Option<String>) {
        let log = self.logs.entry(bot.to_owned()).or_default();
        let over = std::mem::take(&mut log.turn_over);
        // Right after a delivery it can only be that one. Another name is part of what somebody wrote.
        let typed = log.typed().max_by_key(|m| &m.updated_at).map(|m| &m.message_id);
        let message_id = message_id.filter(|id| !over || Some(id) == typed);
        match &mut log.turn {
            Some(turn) if !over && (turn.message_id.is_some() || log.unnamed) && message_id.is_none() => turn.mixed = true,
            turn => {
                log.unnamed = over && message_id.is_none();
                *turn = Some(Turn { message_id, mixed: false });
            }
        }
    }

    /// Records one change to a message. One that would queue a revoked message
    /// again, or give up on it, cancels it.
    pub fn change(
        &mut self,
        bot: &str,
        message_id: &str,
        mut event: Event,
        now: u64,
        change: impl FnOnce(&mut Message),
    ) -> io::Result<Message> {
        let mut message = self.get(bot, message_id).cloned().ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::NotFound,
                format!("no message {message_id:?} for {bot:?}"),
            )
        })?;
        change(&mut message);
        if matches!(message.state, State::Queued | State::Failed) && message.revoked.is_some() {
            event = Event::Cancelled;
            message.state = State::Cancelled;
            message.next_attempt_ms = None;
            message.last_error = message.revoked.clone();
        }
        message.updated_at = time::rfc3339(now);
        self.append(bot, event, message.clone(), now)?;
        Ok(message)
    }

    pub fn messages(&self, bot: &str) -> &[Message] {
        self.logs.get(bot).map_or(&[], |log| &log.messages)
    }

    pub fn get(&self, bot: &str, message_id: &str) -> Option<&Message> {
        self.messages(bot)
            .iter()
            .find(|m| m.message_id == message_id)
    }

    /// The answer to a delivered message of a kind that waits for one.
    pub fn answer(&self, bot: &str, message_id: &str) -> Option<&Answer> {
        self.logs.get(bot)?.answers.get(message_id)
    }

    /// The oldest unfinished message: later ones wait for it, so a bot reads them in order.
    pub fn head(&self, bot: &str) -> Option<&Message> {
        self.messages(bot)
            .iter()
            .find(|m| matches!(m.state, State::Queued | State::Delivering))
    }

    /// Bots with something queued.
    pub fn pending_bots(&self) -> Vec<String> {
        let bots = self.logs.keys();
        bots.filter(|bot| self.head(bot).is_some())
            .cloned()
            .collect()
    }

    /// For one bot, or for all of them.
    pub fn counts(&self, bot: Option<&str>) -> Counts {
        let mut counts = Counts::default();
        for (id, log) in &self.logs {
            if bot.is_some_and(|bot| bot != id) {
                continue;
            }
            for message in &log.messages {
                *match message.state {
                    State::Queued => &mut counts.queued,
                    State::Delivering => &mut counts.delivering,
                    State::Delivered => &mut counts.delivered,
                    State::Failed => &mut counts.failed,
                    State::Cancelled => &mut counts.cancelled,
                } += 1;
            }
        }
        counts
    }

    /// The newest `limit` entries with `seq` below `before`, oldest first.
    pub fn history(
        &self,
        bot: &str,
        limit: usize,
        before: Option<u64>,
    ) -> io::Result<Vec<HistoryEntry>> {
        let file = match fs::File::open(self.path(bot)) {
            Ok(file) => file,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(e) => return Err(e),
        };
        let mut entries = Vec::new();
        for line in BufReader::new(file).split(b'\n') {
            let entry = serde_json::from_slice::<HistoryEntry>(&line?).ok();
            entries.extend(entry.filter(|entry| before.is_none_or(|before| entry.seq < before)));
        }
        entries.drain(..entries.len().saturating_sub(limit));
        Ok(entries)
    }

    /// Before an id is used again: drops what a deletion that failed halfway left of it.
    pub fn finish_deletion(&mut self, bot: &str, now: u64) -> io::Result<()> {
        // A log beside a live bot is that bot's own, whatever is in the trash.
        let live = registry::exists(&self.home, bot)?;
        if !live && registry::trashed(&self.home)?.iter().any(|id| id == bot) {
            self.remove_bot(bot, now)?;
            // Only the log could reach the new bot. Opening the store tries the rest again.
            let _ = registry::empty_trash(&self.home, bot);
        }
        Ok(())
    }

    /// Turns since the bot was last asked to reflect; none while it still is to be.
    pub fn turns(&self, bot: &str) -> u32 {
        let Some(log) = self.logs.get(bot) else { return 0 };
        let open = |m: &Message| matches!(m.state, State::Queued | State::Delivering);
        if log.messages.iter().any(|m| m.kind == Kind::Reflection && open(m)) {
            return 0;
        }
        log.turns.delivered.max(log.turns.replied)
    }

    pub fn last_said(&self, bot: &str) -> Option<&Said> {
        self.logs.get(bot)?.last.as_ref()
    }

    /// How many messages the bot's transcript has, to it and from it.
    pub fn message_count(&self, bot: &str) -> usize {
        self.logs.get(bot).map_or(0, |log| log.messages.len() + log.sent.len() + log.replies.len())
    }

    /// Takes back what a room has queued for a bot, and returns that. What is
    /// being typed now cannot be, but is not queued again if it fails.
    pub fn cancel_room(&mut self, bot: &str, room: &str, why: &str, now: u64) -> io::Result<Vec<String>> {
        let prefix = delivery_prefix(room);
        let from_room = |m: &&Message| {
            m.kind == Kind::Room
                && m.client_id.as_ref().is_some_and(|key| key.starts_with(&prefix))
        };
        let ids = |state: State, messages: &[Message]| -> Vec<String> {
            let found = messages.iter().filter(from_room).filter(|m| m.state == state);
            found.filter(|m| m.revoked.is_none()).map(|m| m.message_id.clone()).collect()
        };
        let waiting = ids(State::Queued, self.messages(bot));
        for id in ids(State::Delivering, self.messages(bot)) {
            self.change(bot, &id, Event::Revoked, now, |m| m.revoked = Some(why.to_owned()))?;
        }
        for id in &waiting {
            self.change(bot, id, Event::Cancelled, now, |m| {
                m.state = State::Cancelled;
                m.next_attempt_ms = None;
                m.last_error = Some(why.to_owned());
            })?;
        }
        Ok(waiting)
    }

    pub fn remove_bot(&mut self, bot: &str, now: u64) -> io::Result<()> {
        self.rooms.forget_bot(bot, now)?;
        self.changes.forget_bot(bot)?;
        self.tasks.forget_bot(bot)?;
        self.routines.forget_bot(bot)?;
        self.channels.forget(&Reader::Bot(bot.to_owned()), now)?;
        self.logs.remove(bot);
        match fs::remove_file(self.path(bot)) {
            Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
            _ => Ok(()),
        }
    }
}

impl Log {
    /// What the bot has read, and what is being typed in: its turn may begin
    /// before core says that all of it is there.
    fn typed(&self) -> impl Iterator<Item = &Message> {
        self.messages.iter().filter(|m| matches!(m.state, State::Delivering | State::Delivered))
    }

    fn apply(&mut self, bot: &str, entry: HistoryEntry) {
        self.next_seq = entry.seq + 1;
        let mut message = entry.message;
        let reflecting = self.turns.reflecting;
        self.turns.count(entry.event, message.kind);
        // The rest is between the daemon and the bot, not something somebody said.
        let said = match entry.event {
            Event::Queued => matches!(message.kind, Kind::Message | Kind::Dm | Kind::Question | Kind::Choice),
            Event::Replied => !(reflecting && message.kind == Kind::Reply || says_nothing(&message.text)),
            event => event == Event::Sent,
        };
        if said {
            self.last = Some(Said {
                from: message.from.clone(),
                kind: message.kind,
                text: preview(&message.text),
                failed: message.state == State::Failed,
                at: entry.at.clone(),
            });
        }
        match entry.event {
            Event::Queued if message.kind == Kind::Answer => self.told.extend(message.client_id.clone()),
            Event::Queued if message.kind == Kind::Choice => self.open.retain(|(asked, _)| Some(&asked.message_id) != message.client_id.as_ref()),
            // In their own words, or they went on with something else.
            Event::Queued if message.kind == Kind::Message => self.open.clear(),
            Event::Replied if message.kind == Kind::Choice => self.open.push((message.clone(), false)),
            Event::Delivering => self.turn_over = true,
            // Unless the answer was quicker.
            Event::Delivered => self.asked = (marked(message.kind) && !self.answers.contains_key(&message.message_id)).then(|| message.message_id.clone()),
            Event::Replied if message.kind == Kind::Reply => {
                let (how, id) = message.client_id.as_deref().and_then(|key| key.split_once(':')).unzip();
                let asked = match id {
                    None => self.asked.take(),
                    Some(id) => {
                        self.asked.take_if(|asked| id.is_empty() || asked == id);
                        let known = self.messages.iter().rev().any(|m| m.message_id == id && marked(m.kind));
                        known.then(|| id.to_owned())
                    }
                };
                if let Some(asked) = asked {
                    let answer = Answer { text: message.text.clone(), sure: how == Some("answers"), failed: message.state == State::Failed };
                    self.answers.insert(asked, answer);
                }
            }
            _ => {}
        }
        let said = match entry.event {
            Event::Sent => Some(&mut self.sent),
            Event::Replied => Some(&mut self.replies),
            _ => None,
        };
        if let Some(said) = said {
            said.insert(message.message_id);
            return;
        }
        debug_assert_eq!(message.bot, bot);
        let known = self
            .messages
            .iter_mut()
            .rfind(|m| m.message_id == message.message_id);
        match known {
            Some(known) => {
                if message.text.is_empty() {
                    message.text = std::mem::take(&mut known.text);
                    message.choice = known.choice.take();
                }
                *known = message;
            }
            None => self.messages.push(message),
        }
    }
}

/// The start of a text on one line, without the marks of Markdown.
pub fn preview(text: &str) -> String {
    let mut line = String::new();
    for word in text.split_whitespace() {
        let word = word.trim_start_matches('#').replace("**", "").replace('`', "");
        if word.is_empty() {
            continue;
        }
        if !line.is_empty() {
            line.push(' ');
        }
        line.push_str(&word);
        if let Some((end, _)) = line.char_indices().nth(PREVIEW_CHARS) {
            line.truncate(end);
            line.push('…');
            break;
        }
    }
    line
}

/// Kinds whose answers matter to the daemon.
fn marked(kind: Kind) -> bool {
    matches!(kind, Kind::Routine | Kind::Channel | Kind::Question)
}

const MARK: &str = "[herdr message ";

/// What goes to the end of such a message when it is typed in, so that the
/// harness can say which message began a turn. Empty for others.
pub fn mark(message: &Message) -> String {
    if marked(message.kind) { format!("\n\n{MARK}{}]", message.message_id) } else { String::new() }
}

/// The message that a prompt is, by its mark.
pub fn marked_message(prompt: &str) -> Option<String> {
    let (id, rest) = prompt.rsplit_once(MARK)?.1.split_once(']')?;
    // claude puts a longer paste into a tag of its own: `</pasted_content id="1a2b">` comes last then,
    // and what the person had typed before it stands outside.
    let rest = rest.trim();
    let tag = rest.strip_prefix("</pasted_content").and_then(|rest| rest.strip_suffix('>'));
    let alone = prompt.trim_start().starts_with("<pasted_content") && prompt.matches("<pasted_content").count() == 1;
    let ends = rest.is_empty() || alone && tag.is_some_and(|inside| !inside.contains(['<', '>']));
    (ends && validate_message_id(id).is_ok()).then(|| id.to_owned())
}

pub fn validate_text(text: &str) -> io::Result<()> {
    validate_length(text, MAX_TEXT_BYTES)
}

fn validate_length(text: &str, max: usize) -> io::Result<()> {
    let problem = if text.trim().is_empty() {
        "a message needs text".to_owned()
    } else if text.len() > max {
        format!("a message can have at most {max} bytes")
    } else if text.contains('\0') {
        "a message cannot contain NUL".to_owned()
    } else {
        return Ok(());
    };
    Err(io::Error::new(io::ErrorKind::InvalidInput, problem))
}

/// An id a caller gives a message.
pub fn validate_message_id(id: &str) -> io::Result<()> {
    validate_key(id, MAX_KEY_BYTES)
}

fn validate_key(key: &str, max: usize) -> io::Result<()> {
    if key.is_empty() || key.len() > max || key.chars().any(char::is_control) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("a message id has 1-{max} printable bytes"),
        ));
    }
    Ok(())
}

pub fn new_message_id(now: u64) -> String {
    new_id('m', now)
}

/// Sorts by time and doesn't repeat across processes.
pub fn new_id(kind: char, now: u64) -> String {
    // Each RandomState is keyed differently: std's only source of randomness.
    let random = std::hash::RandomState::new().build_hasher().finish();
    format!("{kind}-{now:011x}-{random:016x}")
}

/// Transcripts are private to the account.
pub fn create_private_dir(dir: &std::path::Path) -> io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(dir)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::OpenOptions;
    use std::io::Write;

    fn home() -> (tempfile::TempDir, BotHome) {
        let tmp = tempfile::tempdir().unwrap();
        let home = BotHome::at(tmp.path()).unwrap();
        (tmp, home)
    }

    fn open(home: &BotHome) -> Store {
        Store::try_open(home, 0).unwrap().unwrap()
    }

    fn message(text: &str, client_id: Option<&str>) -> NewMessage {
        NewMessage {
            bot: "a".into(),
            kind: Kind::Message,
            from: "user".into(),
            text: text.into(),
            message_id: None,
            client_id: client_id.map(Into::into),
            trail: None,
        }
    }

    #[test]
    fn messages_and_history_survive_reopening() {
        let (_tmp, home) = home();
        let mut store = open(&home);
        let (first, _) = store.enqueue(message("one\ntwo", None), 5).unwrap();
        store.enqueue(message("three", None), 6).unwrap();
        let id = &first.message_id;
        store
            .change("a", id, Event::Delivering, 7, |m| m.state = State::Delivering)
            .unwrap();
        let done = store
            .change("a", id, Event::Delivered, 8, |m| m.state = State::Delivered)
            .unwrap();
        drop(store);

        let store = open(&home);
        assert_eq!(store.get("a", id), Some(&done));
        assert_eq!(done.text, "one\ntwo");
        assert_eq!(store.head("a").unwrap().text, "three");
        let history = store.history("a", 10, None).unwrap();
        let events: Vec<_> = history.iter().map(|e| (e.seq, e.event)).collect();
        assert_eq!(
            events,
            [
                (1, Event::Queued),
                (2, Event::Queued),
                (3, Event::Delivering),
                (4, Event::Delivered)
            ]
        );
        let page = store.history("a", 2, Some(4)).unwrap();
        assert_eq!(page.iter().map(|e| e.seq).collect::<Vec<_>>(), [2, 3]);
    }

    #[test]
    fn the_same_key_returns_the_first_record_even_after_reopening() {
        let (_tmp, home) = home();
        let mut store = open(&home);
        let (first, duplicate) = store.enqueue(message("hi", Some("k1")), 1).unwrap();
        assert!(!duplicate);
        drop(store);
        let mut store = open(&home);
        let (again, duplicate) = store.enqueue(message("changed", Some("k1")), 2).unwrap();
        assert!(duplicate);
        assert_eq!(again, first);
        let by_id = NewMessage {
            message_id: Some(first.message_id.clone()),
            ..message("other", None)
        };
        assert!(store.enqueue(by_id, 3).unwrap().1);
        // The key belongs to its sender.
        let dm = NewMessage {
            kind: Kind::Dm,
            from: "b".into(),
            ..message("hi", Some("k1"))
        };
        assert!(!store.enqueue(dm, 4).unwrap().1);
        assert_eq!(store.messages("a").len(), 2);
    }

    #[test]
    fn a_torn_last_line_is_dropped_and_a_bad_line_is_skipped() {
        let (_tmp, home) = home();
        let mut store = open(&home);
        store.enqueue(message("one", None), 1).unwrap();
        let path = store.path("a");
        drop(store);
        let mut file = OpenOptions::new().append(true).open(&path).unwrap();
        file.write_all(b"garbage\n{\"seq\":9,\"at\"").unwrap();
        drop(file);

        let mut store = open(&home);
        store.enqueue(message("two", None), 2).unwrap();
        drop(store);
        let store = open(&home);
        let texts: Vec<_> = store.messages("a").iter().map(|m| &m.text).collect();
        assert_eq!(texts, ["one", "two"]);
    }

    #[test]
    fn interrupted_deliveries_are_queued_again() {
        let (_tmp, home) = home();
        let mut store = open(&home);
        let (m, _) = store.enqueue(message("hi", None), 1).unwrap();
        store
            .change("a", &m.message_id, Event::Delivering, 2, |m| {
                m.state = State::Delivering;
                m.attempts = 1;
            })
            .unwrap();
        drop(store);
        let store = open(&home);
        let m = store.head("a").unwrap();
        assert_eq!((m.state, m.attempts), (State::Queued, 1));
        let last = store.history("a", 1, None).unwrap().remove(0);
        assert_eq!(last.event, Event::Recovered);
    }

    #[test]
    fn a_dm_is_in_both_transcripts_but_one_queue() {
        let (_tmp, home) = home();
        let mut store = open(&home);
        let dm = NewMessage {
            kind: Kind::Dm,
            from: "b".into(),
            ..message("psst", Some("k"))
        };
        store.enqueue(dm.clone(), 1).unwrap();
        store.enqueue(dm, 2).unwrap();
        let sent = store.history("b", 10, None).unwrap();
        assert_eq!(sent.len(), 1);
        assert_eq!((sent[0].event, sent[0].message.bot.as_str()), (Event::Sent, "a"));
        assert_eq!(store.pending_bots(), ["a"]);
    }

    #[test]
    fn only_one_owner_at_a_time() {
        let (_tmp, home) = home();
        let store = open(&home);
        assert!(Store::try_open(&home, 0).unwrap().is_none());
        drop(store);
        assert!(Store::try_open(&home, 0).unwrap().is_some());
    }

    #[test]
    fn opening_finishes_an_interrupted_deletion() {
        let (_tmp, home) = home();
        let mut store = open(&home);
        let config = crate::BotConfig::new("a", "A").unwrap();
        registry::create(&home, config.clone(), 1).unwrap();
        store.enqueue(message("hi", None), 1).unwrap();
        registry::move_to_trash(&home, "a").unwrap();
        drop(store); // the process died here
        let store = open(&home);
        assert!(store.messages("a").is_empty());
        assert!(!store.path("a").exists());
        assert!(registry::trashed(&home).unwrap().is_empty());
    }

    #[test]
    fn leftover_trash_does_not_touch_a_bot_created_since() {
        let (_tmp, home) = home();
        let mut store = open(&home);
        let config = crate::BotConfig::new("a", "A").unwrap();
        registry::create(&home, config.clone(), 1).unwrap();
        registry::move_to_trash(&home, "a").unwrap();
        registry::create(&home, config, 2).unwrap();
        store.enqueue(message("for the new one", None), 2).unwrap();
        drop(store);
        let store = open(&home);
        assert_eq!(store.head("a").unwrap().text, "for the new one");
        assert!(registry::exists(&home, "a").unwrap());
        assert!(registry::trashed(&home).unwrap().is_empty());
    }

    #[test]
    fn bad_messages_are_rejected() {
        let (_tmp, home) = home();
        let mut store = open(&home);
        for text in ["", " \n", "a\0b", &"x".repeat(MAX_TEXT_BYTES + 1)] {
            assert!(store.enqueue(message(text, None), 1).is_err());
        }
        assert!(store.enqueue(message("ok", Some("")), 1).is_err());
        assert!(store.messages("a").is_empty());
    }
}
