//! What is on record of the channels.
//!
//! `<home>/.state/channels/<id>.json` is a connection with its links, replaced
//! whole on each change. `<id>.jsonl` beside it has a line per step of each
//! message that came in or goes out, with the whole record as it stood
//! afterwards. What is done next follows from that alone (see
//! `service::channels`). Old messages are dropped when it is opened. Tokens are
//! elsewhere (see `secrets`).
//!
//! Part of the store, whose lock guards the files.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::io;
use std::path::PathBuf;

use super::{Messenger, Place};
use crate::files::{append_line, read_lines, write_atomic};
use crate::paths::validate_bot_id;
use crate::store::{create_private_dir, new_id};
use crate::time;

/// Messages of bots that wait for the person, for each bot.
pub const MAX_WAITING: usize = 10;
const MAX_LINKS: usize = 100;
const MAX_ALLOWED: usize = 100;
const MAX_PER_HOUR: u32 = 1_000;
/// Finished messages kept for each connection, each way.
const KEPT: usize = 500;
/// Newer ones are kept, however many: their keys say what was sent already.
const KEPT_MS: u64 = 48 * 3_600_000;

/// Who reads what is written in a channel.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Reader {
    Bot(String),
    Room(String),
}

/// A channel, or one thread in it, and a bot or room.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Link {
    /// How commands and bots call it. No two links of any connection share one.
    pub name: String,
    #[serde(flatten)]
    pub place: Place,
    pub reader: Reader,
    /// The messenger's ids of who may write to the bot here. Nobody else can.
    pub allow: Vec<String>,
    /// Only messages that mention the app, and what follows in their threads.
    pub mention_only: bool,
    /// How routines of the bot ended is posted here too.
    pub notices: bool,
    /// Messages taken in an hour.
    pub per_hour: u32,
    pub created_at: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Connection {
    pub id: String,
    pub messenger: Messenger,
    pub enabled: bool,
    pub links: Vec<Link>,
    pub created_at: String,
    pub updated_at: String,
}

impl Connection {
    /// The link for a message: a thread's own before its channel's.
    pub fn link(&self, place: &Place) -> Option<&Link> {
        let exact = self.links.iter().find(|l| place.thread.is_some() && l.place == *place);
        exact.or_else(|| self.links.iter().find(|l| l.place.thread.is_none() && l.place.channel == place.channel))
    }

    fn validate(&self) -> io::Result<()> {
        name(&self.id)?;
        if self.links.len() > MAX_LINKS {
            return Err(invalid(format!("a connection has at most {MAX_LINKS} links")));
        }
        for (i, link) in self.links.iter().enumerate() {
            name(&link.name)?;
            for id in [&link.place.channel].into_iter().chain(&link.place.thread).chain(&link.allow) {
                if id.is_empty() || id.len() > 200 || !id.chars().all(|c| c.is_ascii_graphic()) {
                    return Err(invalid(format!("{id:?} is no id of a channel, thread or person")));
                }
            }
            if link.allow.is_empty() || link.allow.len() > MAX_ALLOWED {
                return Err(invalid(format!("say who may write there: 1 to {MAX_ALLOWED} ids, with --allow")));
            }
            if !(1..=MAX_PER_HOUR).contains(&link.per_hour) {
                return Err(invalid(format!("messages an hour go from 1 to {MAX_PER_HOUR}")));
            }
            if self.links[..i].iter().any(|other| other.place == link.place) {
                return Err(invalid(format!("{} is linked already; unlink it first", link.place.channel)));
            }
        }
        Ok(())
    }
}

/// A message that came in and was given to a bot or room. Its text is there, not here.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Received {
    /// Also of the message in the bot's queue or the room.
    pub id: String,
    /// The messenger's.
    pub outer_id: String,
    pub link: String,
    pub reader: Reader,
    pub reply_to: Place,
    pub from: String,
    /// Its answer, or more of the room's, may still come.
    pub open: bool,
    /// The last message of the room that was sent on.
    #[serde(default)]
    pub room_seq: u64,
    pub at_ms: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OutState {
    /// For the person to accept.
    Waiting,
    Queued,
    Sending,
    Sent,
    Failed,
    /// It may have been posted; only the person can say whether to send it again.
    Unsure,
    Rejected,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Outgoing {
    pub id: String,
    /// The same thing is not sent twice.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key: Option<String>,
    pub connection: String,
    pub link: String,
    pub to: Place,
    /// Whose it is; none for the person's.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bot: Option<String>,
    pub text: String,
    pub state: OutState,
    /// Why the person is asked.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// Of a long text, the pieces that were posted.
    #[serde(default)]
    pub parts_sent: usize,
    #[serde(default)]
    pub attempts: u32,
    /// The person was told that it waits for them.
    #[serde(default)]
    pub told: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_attempt_ms: Option<u64>,
    pub created_at: String,
    pub updated_at: String,
}

/// What a sender asks for.
#[derive(Clone, Debug)]
pub struct NewOutgoing {
    pub key: Option<String>,
    pub connection: String,
    pub link: String,
    pub to: Place,
    pub bot: Option<String>,
    pub text: String,
    /// Why the person has to accept it first; without one it goes out.
    pub reason: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
struct Line {
    at: String,
    #[serde(flatten)]
    record: Record,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Record {
    Received(Received),
    Outgoing(Outgoing),
}

pub struct Channels {
    dir: PathBuf,
    connections: BTreeMap<String, Connection>,
    /// By connection, oldest first.
    received: BTreeMap<String, Vec<Received>>,
    /// By id, so oldest first.
    outgoing: BTreeMap<String, Outgoing>,
}

impl Channels {
    pub fn open(dir: PathBuf, now: u64) -> io::Result<Self> {
        create_private_dir(&dir)?;
        let mut channels = Self { dir, connections: BTreeMap::new(), received: BTreeMap::new(), outgoing: BTreeMap::new() };
        for entry in fs::read_dir(&channels.dir)? {
            let path = entry?.path();
            let id = path.file_name().and_then(|name| name.to_str()).and_then(|name| name.strip_suffix(".json"));
            let Some(id) = id.filter(|id| name(id).is_ok()) else { continue };
            // A broken one receives and sends nothing. The others go on.
            match fs::read(&path).and_then(|text| Ok(serde_json::from_slice::<Connection>(&text)?)) {
                Ok(connection) if connection.id == id => drop(channels.connections.insert(id.to_owned(), connection)),
                Ok(_) => eprintln!("nightherd-botd: {} is for another connection", path.display()),
                Err(e) => eprintln!("nightherd-botd: cannot read {}: {e}", path.display()),
            }
        }
        for id in channels.connections.keys().cloned().collect::<Vec<_>>() {
            let mut lines = 0;
            read_lines(&channels.log(&id), |line| {
                let line: Line = serde_json::from_slice(line)?;
                channels.apply(&id, line.record);
                lines += 1;
                Ok(())
            })?;
            channels.compact(&id, lines, now)?;
        }
        let cut: Vec<_> = channels.outgoing.values().filter(|o| o.state == OutState::Sending).map(|o| o.id.clone()).collect();
        for id in cut {
            channels.change(&id, now, |out| {
                out.state = OutState::Unsure;
                out.error = Some("the daemon ended while it was being sent".into());
            })?;
        }
        Ok(channels)
    }

    fn file(&self, id: &str) -> PathBuf {
        self.dir.join(format!("{id}.json"))
    }

    fn log(&self, id: &str) -> PathBuf {
        self.dir.join(format!("{id}.jsonl"))
    }

    fn apply(&mut self, connection: &str, record: Record) {
        match record {
            Record::Outgoing(out) => drop(self.outgoing.insert(out.id.clone(), out)),
            Record::Received(new) => {
                let received = self.received.entry(connection.to_owned()).or_default();
                match received.iter_mut().rfind(|known| known.id == new.id) {
                    Some(known) => *known = new,
                    None => received.push(new),
                }
            }
        }
    }

    fn append(&mut self, connection: &str, record: Record, now: u64) -> io::Result<()> {
        let line = Line { at: time::rfc3339(now), record };
        append_line(&self.log(connection), &serde_json::to_vec(&line)?)?;
        self.apply(connection, line.record);
        Ok(())
    }

    /// Drops old messages, and writes the log anew once most of it is history nobody can see.
    fn compact(&mut self, id: &str, lines: usize, now: u64) -> io::Result<()> {
        if let Some(received) = self.received.get_mut(id) {
            let mut old = received.iter().filter(|r| !r.open).count().saturating_sub(KEPT);
            received.retain(|r| {
                let drop = !r.open && old > 0 && now.saturating_sub(r.at_ms) > KEPT_MS;
                old -= usize::from(drop);
                !drop
            });
        }
        let over = |o: &&Outgoing| o.connection == id && matches!(o.state, OutState::Sent | OutState::Rejected);
        let old = self.outgoing.values().filter(over).count().saturating_sub(KEPT);
        let old: Vec<_> = self.outgoing.values().filter(over).take(old).filter(|o| time::parse(&o.created_at).is_none_or(|at| now.saturating_sub(at) > KEPT_MS)).map(|o| o.id.clone()).collect();
        for id in old {
            self.outgoing.remove(&id);
        }
        let received = self.received.get(id).into_iter().flatten().cloned().map(Record::Received);
        let records: Vec<_> = received.chain(self.outgoing.values().filter(|o| o.connection == id).cloned().map(Record::Outgoing)).collect();
        if lines <= records.len() * 4 + 100 {
            return Ok(());
        }
        let mut text = Vec::new();
        for record in records {
            serde_json::to_writer(&mut text, &Line { at: time::rfc3339(now), record })?;
            text.push(b'\n');
        }
        write_atomic(&self.log(id), &text)
    }

    // Connections

    pub fn connections(&self) -> impl Iterator<Item = &Connection> {
        self.connections.values()
    }

    pub fn connection(&self, id: &str) -> io::Result<&Connection> {
        self.connections.get(id).ok_or_else(|| missing("connection", id))
    }

    /// Makes or replaces one. On an error nothing changed.
    pub fn save(&mut self, mut connection: Connection, now: u64) -> io::Result<Connection> {
        connection.validate()?;
        let others = self.connections.values().filter(|c| c.id != connection.id).flat_map(|c| &c.links);
        let names: Vec<_> = others.chain(&connection.links).map(|l| &l.name).collect();
        for (i, name) in names.iter().enumerate() {
            if names[..i].contains(name) {
                return Err(io::Error::new(io::ErrorKind::AlreadyExists, format!("there is a link {name:?} already; choose another name with --as")));
            }
        }
        connection.updated_at = time::rfc3339(now);
        write_atomic(&self.file(&connection.id), format!("{:#}\n", serde_json::to_value(&connection)?).as_bytes())?;
        self.connections.insert(connection.id.clone(), connection.clone());
        Ok(connection)
    }

    pub fn delete(&mut self, id: &str) -> io::Result<()> {
        self.connection(id)?;
        // The definition first: without it the log is nothing's.
        fs::remove_file(self.file(id))?;
        self.connections.remove(id);
        self.received.remove(id);
        self.outgoing.retain(|_, o| o.connection != id);
        match fs::remove_file(self.log(id)) {
            Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
            _ => Ok(()),
        }
    }

    /// Every link with its connection.
    pub fn links(&self) -> impl Iterator<Item = (&Connection, &Link)> {
        self.connections.values().flat_map(|c| c.links.iter().map(move |l| (c, l)))
    }

    pub fn named(&self, name: &str) -> io::Result<(&Connection, &Link)> {
        self.links().find(|(_, l)| l.name == name).ok_or_else(|| missing("link", name))
    }

    pub fn unlink(&mut self, name: &str, now: u64) -> io::Result<Link> {
        let (connection, link) = self.named(name)?;
        let (mut connection, link) = (connection.clone(), link.clone());
        connection.links.retain(|l| l.name != name);
        self.save(connection, now)?;
        for received in self.received.values().flatten().filter(|r| r.open && r.link == name).cloned().collect::<Vec<_>>() {
            self.close(&received.id, now)?;
        }
        let waits = |o: &&Outgoing| o.link == name && !matches!(o.state, OutState::Sending | OutState::Sent | OutState::Rejected);
        for id in self.outgoing.values().filter(waits).map(|o| o.id.clone()).collect::<Vec<_>>() {
            self.change(&id, now, |out| {
                out.error = Some(unlinked(out.state == OutState::Unsure || out.parts_sent > 0));
                out.state = OutState::Rejected;
            })?;
        }
        Ok(link)
    }

    /// A bot or room is gone, and a new one of that name is another.
    pub fn forget(&mut self, reader: &Reader, now: u64) -> io::Result<()> {
        let names: Vec<_> = self.links().filter(|(_, l)| l.reader == *reader).map(|(_, l)| l.name.clone()).collect();
        names.iter().try_for_each(|name| self.unlink(name, now).map(drop))
    }

    // Messages

    /// Of one connection, oldest first.
    pub fn received(&self, connection: &str) -> &[Received] {
        self.received.get(connection).map_or(&[], Vec::as_slice)
    }

    /// Each with its connection.
    pub fn open_ones(&self) -> Vec<(String, Received)> {
        let all = self.received.iter().flat_map(|(id, received)| received.iter().map(move |r| (id, r)));
        all.filter(|(_, r)| r.open).map(|(id, r)| (id.clone(), r.clone())).collect()
    }

    pub fn save_received(&mut self, connection: &str, received: Received, now: u64) -> io::Result<()> {
        self.append(connection, Record::Received(received), now)
    }

    /// Nothing more is expected for it.
    pub fn close(&mut self, id: &str, now: u64) -> io::Result<()> {
        let known = self.open_ones().into_iter().find(|(_, r)| r.id == id);
        let Some((connection, received)) = known else { return Ok(()) };
        self.save_received(&connection, Received { open: false, ..received }, now)
    }

    pub fn outgoing(&self) -> impl DoubleEndedIterator<Item = &Outgoing> {
        self.outgoing.values()
    }

    pub fn out(&self, id: &str) -> io::Result<&Outgoing> {
        self.outgoing.get(id).ok_or_else(|| missing("message", id))
    }

    /// Records a message, or returns the one with the same key, with `true`.
    pub fn send(&mut self, new: NewOutgoing, now: u64) -> io::Result<(Outgoing, bool)> {
        if let Some(known) = self.outgoing.values().rfind(|o| new.key.is_some() && o.key == new.key) {
            return Ok((known.clone(), true));
        }
        let waiting = self.outgoing.values().filter(|o| o.state == OutState::Waiting && o.bot.is_some() && o.bot == new.bot).count();
        if new.reason.is_some() && waiting >= MAX_WAITING {
            return Err(io::Error::new(io::ErrorKind::ResourceBusy, format!("{waiting} messages already wait for the person")));
        }
        let out = Outgoing {
            id: new_id('x', now),
            key: new.key,
            connection: new.connection,
            link: new.link,
            to: new.to,
            bot: new.bot,
            text: new.text,
            state: if new.reason.is_some() { OutState::Waiting } else { OutState::Queued },
            reason: new.reason,
            error: None,
            parts_sent: 0,
            attempts: 0,
            told: false,
            next_attempt_ms: None,
            created_at: time::rfc3339(now),
            updated_at: time::rfc3339(now),
        };
        self.append(&out.connection.clone(), Record::Outgoing(out.clone()), now)?;
        Ok((out, false))
    }

    pub fn change(&mut self, id: &str, now: u64, change: impl FnOnce(&mut Outgoing)) -> io::Result<Outgoing> {
        let mut out = self.out(id)?.clone();
        change(&mut out);
        out.updated_at = time::rfc3339(now);
        self.append(&out.connection.clone(), Record::Outgoing(out.clone()), now)?;
        Ok(out)
    }
}

/// Why something does not go out any more. `posted`: it, or a part of it, may have been, all the same.
pub fn unlinked(posted: bool) -> String {
    format!("the link was removed{}", if posted { "; it may have been posted before" } else { "" })
}

fn name(text: &str) -> io::Result<()> {
    validate_bot_id(text).map_err(|_| invalid(format!("invalid name {text:?}: use 1-64 letters, digits, '-' or '_'")))
}

fn invalid(message: impl Into<String>) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, message.into())
}

fn missing(what: &str, id: &str) -> io::Error {
    io::Error::new(io::ErrorKind::NotFound, format!("no {what} {id:?}"))
}
