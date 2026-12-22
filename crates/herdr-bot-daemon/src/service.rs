//! Everything a request can do, and the delivery loop. The daemon owns one
//! [`Service`]; without a daemon the CLI opens its own for one command. The
//! store's lock keeps the two from ever running at once.

use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::{Map, Value, json};
use std::collections::HashSet;
use std::io;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, mpsc};
use std::thread;
use std::time::{Duration, Instant};

use crate::VERSION;
use crate::config::{BotConfig, CONFIG_VERSION, RESERVED_LABELS};
use crate::core::{BOT_LABEL, CoreClient, CoreError, Launch, SEEN_LABEL, Status, Terminal};
use crate::ipc::{Endpoint, Request, Response};
use crate::paths::BotHome;
use crate::registry;
use crate::store::{Event, Kind, Message, NewMessage, State, Store};
use crate::time;

/// The sender of messages that come from the person.
pub const USER: &str = "user";
const DEFAULT_HISTORY: usize = 100;
const PROBE_INTERVAL: Duration = Duration::from_secs(60);

/// When to try again after a failed attempt.
#[derive(Clone, Copy, Debug)]
pub struct RetryPolicy {
    pub max_attempts: u32,
    /// After the first failure; doubles with each one.
    pub base_ms: u64,
    pub max_ms: u64,
    /// After core refused without typing anything.
    pub defer_ms: u64,
}

impl Default for RetryPolicy {
    fn default() -> Self {
        Self {
            max_attempts: 5,
            base_ms: 2_000,
            max_ms: 60_000,
            defer_ms: 5_000,
        }
    }
}

impl RetryPolicy {
    fn backoff(&self, attempts: u32) -> u64 {
        let factor = 1u64 << attempts.saturating_sub(1).min(20);
        self.base_ms.saturating_mul(factor).min(self.max_ms)
    }
}

type Clock = Box<dyn Fn() -> u64 + Send + Sync>;

pub struct ServiceOptions {
    pub retry: RetryPolicy,
    pub flush_interval: Duration,
    /// Epoch milliseconds.
    pub clock: Clock,
    /// How long to wait for another process to let go of the store.
    pub lock_wait: Duration,
    /// How long a request waits for deliveries under way. Longer than one
    /// `hc send` can take, and shorter than clients wait for the answer.
    pub delivery_wait: Duration,
}

impl Default for ServiceOptions {
    fn default() -> Self {
        Self {
            retry: RetryPolicy::default(),
            flush_interval: Duration::from_secs(2),
            clock: Box::new(time::now_ms),
            lock_wait: Duration::from_secs(5),
            delivery_wait: Duration::from_secs(120),
        }
    }
}

/// An error with a stable code for programs.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ServiceError {
    pub code: &'static str,
    pub message: String,
}

impl ServiceError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

impl From<io::Error> for ServiceError {
    fn from(error: io::Error) -> Self {
        let code = match error.kind() {
            io::ErrorKind::InvalidInput => "invalid",
            io::ErrorKind::NotFound => "not_found",
            io::ErrorKind::AlreadyExists => "already_exists",
            io::ErrorKind::InvalidData => "bad_data",
            io::ErrorKind::ResourceBusy => "busy",
            _ => "io",
        };
        Self::new(code, error.to_string())
    }
}

impl From<CoreError> for ServiceError {
    fn from(error: CoreError) -> Self {
        let code = match error {
            CoreError::Unavailable(_) => "core_unavailable",
            CoreError::NotReady(_) => "not_ready",
            CoreError::Failed(_) => "core_failed",
        };
        Self::new(code, error.to_string())
    }
}

type Reply = Result<Value, ServiceError>;

/// What one look at a bot's queue did.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Outcome {
    Delivered,
    /// Nothing queued.
    Empty,
    /// A delivery to this bot is still under way.
    Busy,
    /// The next message waits out a backoff.
    Waiting,
    /// The bot's terminal is not idle or done.
    NotReady,
    /// The bot had no terminal; one was started and has to become idle first.
    Starting,
    CoreUnavailable,
    /// This attempt failed; the message says whether another follows.
    Failed,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Flushed {
    pub bot: String,
    pub outcome: Outcome,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub terminal: Option<Terminal>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl Flushed {
    fn new(bot: &str, outcome: Outcome) -> Self {
        Self {
            bot: bot.to_owned(),
            outcome,
            message_id: None,
            terminal: None,
            error: None,
        }
    }
}

pub struct Service {
    home: BotHome,
    store: Mutex<Store>,
    core: Arc<dyn CoreClient>,
    options: ServiceOptions,
    /// Bots a delivery is under way for.
    flushing: Slots,
    /// Held from looking for a bot's terminal to starting one, so two callers never start two.
    launching: Mutex<()>,
    /// The last word on core, for `status`, which must answer at once.
    core_health: Mutex<Value>,
}

impl Service {
    pub fn open(
        home: &BotHome,
        core: Arc<dyn CoreClient>,
        options: ServiceOptions,
    ) -> io::Result<Self> {
        home.ensure()?;
        let deadline = Instant::now() + options.lock_wait;
        let store = loop {
            if let Some(store) = Store::try_open(home, (options.clock)())? {
                break store;
            }
            if Instant::now() >= deadline {
                return Err(io::Error::new(
                    io::ErrorKind::ResourceBusy,
                    format!("another herdr-botd is using {}", home.root().display()),
                ));
            }
            thread::sleep(Duration::from_millis(20));
        };
        registry::write_index(home)?;
        Ok(Self {
            home: home.clone(),
            store: Mutex::new(store),
            core,
            options,
            flushing: Slots::default(),
            launching: Mutex::default(),
            core_health: Mutex::new(json!({ "state": "unknown" })),
        })
    }

    pub fn home(&self) -> &BotHome {
        &self.home
    }

    fn now(&self) -> u64 {
        (self.options.clock)()
    }

    fn store(&self) -> MutexGuard<'_, Store> {
        self.store.lock().unwrap()
    }

    /// Everything the request asks for is done when this returns.
    pub fn handle(&self, request: &Request) -> Response {
        respond(self.dispatch(request))
    }

    /// For the daemon, which outlives the request: the answer to a flush does
    /// not wait for slow deliveries.
    pub fn handle_served(self: &Arc<Self>, request: &Request) -> Response {
        match request.op.as_str() {
            "queue.flush" => respond(self.queue_flush_served(Params(&request.params))),
            _ => self.handle(request),
        }
    }

    fn dispatch(&self, request: &Request) -> Reply {
        let params = Params(&request.params);
        match request.op.as_str() {
            "ping" => Ok(json!({ "pong": true })),
            "status" => self.status(),
            "bot.create" => self.bot_create(params),
            "bot.list" => self.bot_list(),
            "bot.show" => self.bot_show(params),
            "bot.update" => self.bot_update(params),
            "bot.delete" => self.bot_delete(params),
            "bot.status" => self.bot_status(params),
            "bot.start" => self.bot_start(params),
            "message.send" => self.message_send(params),
            "dm" => self.dm(params),
            "queue.list" => self.queue_list(params),
            "queue.flush" => self.queue_flush(params),
            "history.list" => self.history_list(params),
            "core.status" => Ok(json!({ "core": self.probe_core() })),
            other => Err(ServiceError::new("unknown_op", format!("unknown op {other:?}"))),
        }
    }

    fn status(&self) -> Reply {
        let store = self.store();
        let (bots, problems) = registry::list(&self.home)?;
        Ok(json!({
            "version": VERSION,
            "pid": std::process::id(),
            "home": self.home.root(),
            "endpoint": Endpoint::for_home(&self.home).display(),
            "bots": bots.len(),
            "problems": problems,
            "queue": store.counts(None),
            "core": *self.core_health.lock().unwrap(),
        }))
    }

    // Bots

    fn bot_json(&self, config: &BotConfig) -> Reply {
        let paths = self.home.bot(&config.id)?;
        let mut bot = to_json(config)?;
        bot["directory"] = json!(paths.dir);
        bot["soul"] = json!(paths.soul);
        bot["memory"] = json!(paths.memory);
        bot["skills"] = json!(paths.skills);
        Ok(bot)
    }

    fn bot_create(&self, params: Params) -> Reply {
        params.only(&["id", "name", "harness", "command", "model", "working_directory", "labels"])?;
        let id = params.text("id")?;
        let name = params.optional::<String>("name")?;
        let mut config = BotConfig::new(id.clone(), name.unwrap_or(id))?;
        apply_settings(&mut config, &params)?;
        let mut store = self.store();
        store.finish_deletion(&config.id)?;
        let config = registry::create(&self.home, config, self.now())?;
        Ok(json!({ "bot": self.bot_json(&config)? }))
    }

    fn bot_list(&self) -> Reply {
        let store = self.store();
        let (configs, problems) = registry::list(&self.home)?;
        let mut bots = Vec::new();
        for config in &configs {
            let mut bot = self.bot_json(config)?;
            bot["queue"] = json!(store.counts(Some(&config.id)));
            bots.push(bot);
        }
        Ok(json!({ "bots": bots, "problems": problems }))
    }

    fn bot_show(&self, params: Params) -> Reply {
        params.only(&["id"])?;
        let id = params.text("id")?;
        let store = self.store();
        let mut bot = self.bot_json(&registry::load(&self.home, &id)?)?;
        bot["queue"] = json!(store.counts(Some(&id)));
        Ok(json!({ "bot": bot }))
    }

    /// Fields left out stay; null clears an optional one. `labels` is merged,
    /// and an empty or null value removes that label.
    fn bot_update(&self, params: Params) -> Reply {
        params.only(&["id", "name", "harness", "command", "model", "working_directory", "labels"])?;
        let id = params.text("id")?;
        let _store = self.store();
        let mut config = registry::load(&self.home, &id)?;
        if let Some(name) = params.optional::<String>("name")? {
            config.name = name;
        }
        apply_settings(&mut config, &params)?;
        config.version = CONFIG_VERSION;
        let config = registry::update(&self.home, config, self.now())?;
        Ok(json!({ "bot": self.bot_json(&config)? }))
    }

    /// The bot's terminal keeps running unless `kill_terminal`. A delivery under
    /// way ends first: what it types must not reach a new bot with this id.
    fn bot_delete(&self, params: Params) -> Reply {
        params.only(&["id", "kill_terminal"])?;
        let id = params.text("id")?;
        if !registry::exists(&self.home, &id)? {
            registry::load(&self.home, &id)?;
        }
        let kill = params.flag("kill_terminal")?;
        let mut killed = None;
        let deadline = Instant::now() + self.options.delivery_wait;
        let mut slot = Flushing::begin(&self.flushing, &id);
        if slot.is_none() {
            if kill {
                // Without its terminal the delivery has nothing to wait for.
                killed = self.kill_terminal(&id)?;
            }
            slot = Flushing::wait(&self.flushing, &id, deadline);
        }
        let Some(_slot) = slot else {
            let error = format!("a delivery to {id:?} is still under way; not deleted, try again");
            return Err(ServiceError::new("busy", error));
        };
        if kill {
            // Also one that the delivery just started.
            killed = self.kill_terminal(&id)?.or(killed);
        }
        let mut store = self.store();
        registry::move_to_trash(&self.home, &id)?;
        store.remove_bot(&id)?;
        registry::empty_trash(&self.home, &id)?;
        Ok(json!({ "deleted": id, "killed_terminal": killed }))
    }

    // Terminals

    /// Ends the bot's terminal, if it has one, and returns its address.
    fn kill_terminal(&self, id: &str) -> Result<Option<String>, CoreError> {
        let _launching = self.launching.lock().unwrap();
        let Some(terminal) = self.core.find(BOT_LABEL, id)? else {
            return Ok(None);
        };
        self.core.kill(&terminal.address)?;
        Ok(Some(terminal.address))
    }

    fn bot_status(&self, params: Params) -> Reply {
        params.only(&["id"])?;
        let id = params.text("id")?;
        registry::load(&self.home, &id)?;
        let terminal = self.find_terminal(&id)?;
        Ok(json!({ "id": id, "terminal": terminal }))
    }

    /// Finds the bot's terminal or starts one. `restart` ends a running one
    /// first, e.g. a shell that core left after a reboot.
    fn bot_start(&self, params: Params) -> Reply {
        params.only(&["id", "restart"])?;
        let id = params.text("id")?;
        let config = registry::load(&self.home, &id)?;
        if params.flag("restart")? {
            let _launching = self.launching.lock().unwrap();
            if let Some(terminal) = self.find_terminal(&id)? {
                self.core.kill(&terminal.address)?;
            }
        }
        let (terminal, started) = self.ensure_terminal(&config)?;
        Ok(json!({ "id": id, "terminal": terminal, "started": started }))
    }

    /// The bot's terminal, and whether it was started just now.
    pub fn ensure_terminal(&self, config: &BotConfig) -> Result<(Terminal, bool), CoreError> {
        let _launching = self.launching.lock().unwrap();
        if let Some(terminal) = self.find_terminal(&config.id)? {
            return Ok((terminal, false));
        }
        let failed = |e: io::Error| CoreError::Failed(e.to_string());
        let mut labels = config.labels.clone();
        // A bot.json edited by hand was not checked for these.
        labels.retain(|key, _| !RESERVED_LABELS.contains(&key.as_str()));
        labels.insert(BOT_LABEL.into(), config.id.clone());
        labels.insert(SEEN_LABEL.into(), "0".into());
        let cwd = match &config.working_directory {
            Some(dir) => dir.clone(),
            None => self.home.bot(&config.id).map_err(failed)?.dir,
        };
        let address = self.core.start(&Launch {
            argv: config.argv().map_err(failed)?,
            cwd,
            labels,
        })?;
        let status = Status::Unknown;
        Ok((Terminal { address, status }, true))
    }

    fn find_terminal(&self, id: &str) -> Result<Option<Terminal>, CoreError> {
        let found = self.core.find(BOT_LABEL, id);
        match &found {
            Ok(_) => self.note_core(json!({ "state": "available" })),
            Err(e) => self.note_core(json!({ "state": "unavailable", "error": e.to_string() })),
        }
        found
    }

    fn note_core(&self, mut health: Value) {
        health["checked_at"] = time::rfc3339(self.now()).into();
        *self.core_health.lock().unwrap() = health;
    }

    fn probe_core(&self) -> Value {
        self.note_core(match self.core.probe() {
            Ok(info) => json!({ "state": "available", "hc": info.hc, "version": info.version }),
            Err(e) => json!({ "state": "unavailable", "error": e.to_string() }),
        });
        self.core_health.lock().unwrap().clone()
    }

    // Messages

    fn message_send(&self, params: Params) -> Reply {
        params.only(&["bot", "text", "message_id", "client_id", "deliver"])?;
        self.enqueue(&params, "bot", Kind::Message, USER.into())
    }

    fn dm(&self, params: Params) -> Reply {
        params.only(&["from", "to", "text", "message_id", "client_id", "deliver"])?;
        let from = params.text("from")?;
        registry::load(&self.home, &from)?;
        if from == params.text("to")? {
            return Err(ServiceError::new("invalid", "a bot cannot dm itself"));
        }
        self.enqueue(&params, "to", Kind::Dm, from)
    }

    fn enqueue(&self, params: &Params, to: &str, kind: Kind, from: String) -> Reply {
        let bot = params.text(to)?;
        let deliver = params.flag("deliver")?;
        let new = NewMessage {
            bot: bot.clone(),
            kind,
            from,
            text: params.text("text")?,
            message_id: params.optional("message_id")?,
            client_id: params.optional("client_id")?,
        };
        let (mut message, duplicate) = {
            let mut store = self.store();
            registry::load(&self.home, &bot)?;
            store.enqueue(new, self.now())?
        };
        let mut delivery = None;
        if deliver && message.state == State::Queued {
            delivery = Some(self.flush_bot(&bot, false)?);
            if let Some(now) = self.store().get(&bot, &message.message_id) {
                message = now.clone();
            }
        }
        Ok(json!({ "message": message, "duplicate": duplicate, "delivery": delivery }))
    }

    /// Without `all`: what is not delivered.
    fn queue_list(&self, params: Params) -> Reply {
        params.only(&["bot", "all"])?;
        let all = params.flag("all")?;
        let store = self.store();
        let bots = self.chosen_bots(&params)?;
        let messages: Vec<&Message> = bots
            .iter()
            .flat_map(|bot| store.messages(bot))
            .filter(|m| all || m.state != State::Delivered)
            .collect();
        Ok(json!({ "messages": messages }))
    }

    /// Asked for by someone, so backoffs don't count. Readiness still does.
    /// Bots don't wait for each other.
    fn queue_flush(&self, params: Params) -> Reply {
        params.only(&["bot"])?;
        let bots = self.chosen_bots(&params)?;
        let results = thread::scope(|scope| {
            let flushes: Vec<_> = bots
                .iter()
                .map(|bot| scope.spawn(|| self.flush_bot(bot, true)))
                .collect();
            let results = flushes.into_iter().map(|flush| flush.join().unwrap());
            results.collect::<Result<Vec<_>, _>>()
        })?;
        Ok(json!({ "results": results }))
    }

    /// The same, but deliveries that outlast `delivery_wait` are reported as
    /// busy and go on by themselves.
    fn queue_flush_served(self: &Arc<Self>, params: Params) -> Reply {
        params.only(&["bot"])?;
        let bots = self.chosen_bots(&params)?;
        let deadline = Instant::now() + self.options.delivery_wait;
        let (sender, finished) = mpsc::channel();
        for (index, bot) in bots.iter().cloned().enumerate() {
            let (service, sender) = (Arc::clone(self), sender.clone());
            thread::spawn(move || {
                let result = service.flush_bot(&bot, true);
                if let Err(mpsc::SendError((_, Err(e)))) = sender.send((index, result)) {
                    eprintln!("herdr-botd: cannot deliver to {bot}: {}", e.message);
                }
            });
        }
        drop(sender);
        let mut results: Vec<_> = bots.iter().map(|bot| Flushed::new(bot, Outcome::Busy)).collect();
        while let Ok((index, result)) =
            finished.recv_timeout(deadline.saturating_duration_since(Instant::now()))
        {
            results[index] = result?;
        }
        Ok(json!({ "results": results }))
    }

    fn history_list(&self, params: Params) -> Reply {
        params.only(&["bot", "limit", "before"])?;
        let bot = params.text("bot")?;
        let limit = params.optional("limit")?.unwrap_or(DEFAULT_HISTORY);
        let before = params.optional("before")?;
        let store = self.store();
        registry::load(&self.home, &bot)?;
        let entries = store.history(&bot, limit, before)?;
        Ok(json!({ "bot": bot, "entries": entries }))
    }

    /// The bot a request names, else every bot.
    fn chosen_bots(&self, params: &Params) -> Result<Vec<String>, ServiceError> {
        if let Some(bot) = params.optional::<String>("bot")? {
            registry::load(&self.home, &bot)?;
            return Ok(vec![bot]);
        }
        let bots = registry::list(&self.home)?.0;
        Ok(bots.into_iter().map(|b| b.id).collect())
    }

    // Delivery

    /// Delivers the bot's next message if its terminal is idle or done. At most
    /// one: the prompt starts a turn, and the rest wait for its end.
    pub fn flush_bot(&self, bot: &str, ignore_backoff: bool) -> Result<Flushed, ServiceError> {
        let mut flushed = Flushed::new(bot, Outcome::Empty);
        // Held to the end: `bot.delete` takes the same slot, so the bot and the
        // message stay the ones looked up here.
        let Some(_flushing) = Flushing::begin(&self.flushing, bot) else {
            flushed.outcome = Outcome::Busy;
            return Ok(flushed);
        };
        let Some(message) = self.store().head(bot).cloned() else {
            return Ok(flushed);
        };
        flushed.message_id = Some(message.message_id.clone());
        if !ignore_backoff && message.next_attempt_ms.is_some_and(|at| at > self.now()) {
            flushed.outcome = Outcome::Waiting;
            return Ok(flushed);
        }
        let config = registry::load(&self.home, bot)?;

        let terminal = match self.find_terminal(bot) {
            Ok(terminal) => terminal,
            Err(e) => {
                flushed.outcome = Outcome::CoreUnavailable;
                flushed.error = Some(e.to_string());
                return Ok(flushed);
            }
        };
        let Some(terminal) = terminal else {
            return self.start_for(&config, &message, flushed);
        };
        flushed.terminal = Some(terminal.clone());
        if !terminal.status.ready() {
            flushed.outcome = Outcome::NotReady;
            return Ok(flushed);
        }

        let address = terminal.address.clone();
        self.record(&message, Event::Delivering, |m| {
            m.state = State::Delivering;
            m.attempts += 1;
            m.next_attempt_ms = None;
            m.terminal = Some(address);
        })?;
        // The store is not locked meanwhile: hc waits for a person to finish typing.
        match self.core.send(&terminal, &prompt(&message)) {
            Ok(()) => {
                flushed.outcome = Outcome::Delivered;
                self.record(&message, Event::Delivered, |m| {
                    m.state = State::Delivered;
                    m.last_error = None;
                })?;
            }
            Err(CoreError::Failed(error)) => {
                self.fail(&message, &error, 0)?;
                flushed.outcome = Outcome::Failed;
                flushed.error = Some(error);
            }
            Err(CoreError::Unavailable(error) | CoreError::NotReady(error)) => {
                let at = self.now() + self.options.retry.defer_ms;
                self.record(&message, Event::Deferred, |m| {
                    m.state = State::Queued;
                    m.attempts -= 1;
                    m.next_attempt_ms = Some(at);
                    m.last_error = Some(error.clone());
                })?;
                flushed.outcome = Outcome::NotReady;
                flushed.error = Some(error);
            }
        }
        Ok(flushed)
    }

    /// The bot has no terminal. A program that keeps ending before it is ready
    /// uses up the message's attempts instead of being started forever.
    fn start_for(
        &self,
        config: &BotConfig,
        message: &Message,
        mut flushed: Flushed,
    ) -> Result<Flushed, ServiceError> {
        let started = if message.launches > message.attempts {
            let error = "the bot's program ended before it could take the message";
            Err(CoreError::Failed(error.into()))
        } else {
            self.ensure_terminal(config)
        };
        match started {
            Ok((terminal, _)) => {
                let address = terminal.address.clone();
                self.record(message, Event::TerminalStarted, |m| {
                    m.launches = m.attempts + 1;
                    m.terminal = Some(address);
                })?;
                flushed.outcome = Outcome::Starting;
                flushed.terminal = Some(terminal);
            }
            Err(CoreError::Failed(error)) => {
                self.fail(message, &error, 1)?;
                flushed.outcome = Outcome::Failed;
                flushed.error = Some(error);
            }
            Err(e) => {
                flushed.outcome = Outcome::CoreUnavailable;
                flushed.error = Some(e.to_string());
            }
        }
        Ok(flushed)
    }

    /// Counts `attempts` more and queues the message for later, or gives up on it.
    fn fail(&self, message: &Message, error: &str, attempts: u32) -> Result<(), ServiceError> {
        let retry = self.options.retry;
        let now = self.now();
        let known = self.store().get(&message.bot, &message.message_id).cloned();
        let attempts = known.map_or(0, |m| m.attempts) + attempts;
        let last = attempts >= retry.max_attempts;
        let event = if last { Event::Failed } else { Event::Retrying };
        self.record(message, event, |m| {
            m.attempts = attempts;
            m.last_error = Some(error.to_owned());
            if last {
                m.state = State::Failed;
                m.next_attempt_ms = None;
            } else {
                m.state = State::Queued;
                m.next_attempt_ms = Some(now + retry.backoff(attempts));
            }
        })
    }

    /// Records a change. Fails if the message is gone, so nothing is typed for it.
    fn record(
        &self,
        message: &Message,
        event: Event,
        change: impl FnOnce(&mut Message),
    ) -> Result<(), ServiceError> {
        let now = self.now();
        self.store()
            .change(&message.bot, &message.message_id, event, now, change)?;
        Ok(())
    }

    /// Looks at every waiting bot now and then until `stop`. Each bot has its
    /// own thread, so one whose person is typing doesn't hold up the others.
    pub fn run_flusher(self: &Arc<Self>, stop: &AtomicBool) {
        let mut probed: Option<Instant> = None;
        while !stop.load(Ordering::Relaxed) {
            if probed.is_none_or(|at| at.elapsed() >= PROBE_INTERVAL) {
                self.probe_core();
                probed = Some(Instant::now());
            }
            let waiting = self.store().pending_bots();
            for bot in waiting {
                if self.flushing.taken(&bot) {
                    continue;
                }
                let service = Arc::clone(self);
                thread::spawn(move || match service.flush_bot(&bot, false) {
                    // A missing or broken bot.json shows in `bot.list`, not here every tick.
                    Err(e) if !["not_found", "bad_data"].contains(&e.code) => {
                        eprintln!("herdr-botd: cannot deliver to {bot}: {}", e.message);
                    }
                    _ => {}
                });
            }
            let next = Instant::now() + self.options.flush_interval;
            while Instant::now() < next && !stop.load(Ordering::Relaxed) {
                thread::sleep(Duration::from_millis(50).min(self.options.flush_interval));
            }
        }
    }
}

/// What the bot reads. A dm says who wrote it.
fn prompt(message: &Message) -> String {
    match message.kind {
        Kind::Message => message.text.clone(),
        Kind::Dm => format!("[dm from {}] {}", message.from, message.text),
    }
}

fn respond(reply: Reply) -> Response {
    match reply {
        Ok(body) => Response::ok(body),
        Err(e) => Response::err(e.code, e.message),
    }
}

/// The bots whose delivery slot is taken.
#[derive(Default)]
struct Slots {
    bots: Mutex<HashSet<String>>,
    freed: Condvar,
}

impl Slots {
    fn taken(&self, bot: &str) -> bool {
        self.bots.lock().unwrap().contains(bot)
    }
}

/// One bot's delivery slot, given back however the delivery ends. Deleting the
/// bot takes it too.
struct Flushing<'a> {
    slots: &'a Slots,
    bot: &'a str,
}

impl<'a> Flushing<'a> {
    fn begin(slots: &'a Slots, bot: &'a str) -> Option<Self> {
        let free = slots.bots.lock().unwrap().insert(bot.to_owned());
        // Lazy: a guard made for a taken slot would free it when dropped.
        free.then(|| Self { slots, bot })
    }

    /// Waits for the slot until `deadline`.
    fn wait(slots: &'a Slots, bot: &'a str, deadline: Instant) -> Option<Self> {
        let left = deadline.saturating_duration_since(Instant::now());
        let bots = slots.bots.lock().unwrap();
        let (mut bots, _) = slots
            .freed
            .wait_timeout_while(bots, left, |bots| bots.contains(bot))
            .unwrap();
        let free = bots.insert(bot.to_owned());
        free.then(|| Self { slots, bot })
    }
}

impl Drop for Flushing<'_> {
    fn drop(&mut self) {
        self.slots.bots.lock().unwrap().remove(self.bot);
        self.slots.freed.notify_all();
    }
}

fn apply_settings(config: &mut BotConfig, params: &Params) -> Result<(), ServiceError> {
    if let Some(harness) = params.optional("harness")? {
        config.harness = harness;
    }
    if params.has("command") {
        config.command = params.optional("command")?;
    }
    if params.has("model") {
        config.model = params.optional("model")?;
    }
    if params.has("working_directory") {
        config.working_directory = params.optional::<PathBuf>("working_directory")?;
    }
    let labels = params.optional::<Map<String, Value>>("labels")?;
    for (key, value) in labels.unwrap_or_default() {
        match value {
            Value::Null => drop(config.labels.remove(&key)),
            Value::String(value) if value.is_empty() => drop(config.labels.remove(&key)),
            Value::String(value) => drop(config.labels.insert(key, value)),
            _ => {
                let error = format!("label {key:?} must be a string");
                return Err(ServiceError::new("invalid", error));
            }
        }
    }
    Ok(())
}

fn to_json(value: &impl Serialize) -> Reply {
    serde_json::to_value(value).map_err(|e| ServiceError::new("io", e.to_string()))
}

/// A request's parameters. Null means left out.
struct Params<'a>(&'a Map<String, Value>);

impl Params<'_> {
    /// A misspelled name fails instead of being ignored.
    fn only(&self, known: &[&str]) -> Result<(), ServiceError> {
        match self.0.keys().find(|key| !known.contains(&key.as_str())) {
            Some(key) => Err(ServiceError::new(
                "invalid",
                format!("unknown parameter {key:?}; known: {}", known.join(", ")),
            )),
            None => Ok(()),
        }
    }

    fn has(&self, key: &str) -> bool {
        self.0.contains_key(key)
    }

    fn optional<T: DeserializeOwned>(&self, key: &str) -> Result<Option<T>, ServiceError> {
        match self.0.get(key) {
            None | Some(Value::Null) => Ok(None),
            Some(value) => serde_json::from_value(value.clone())
                .map(Some)
                .map_err(|e| ServiceError::new("invalid", format!("{key}: {e}"))),
        }
    }

    fn text(&self, key: &str) -> Result<String, ServiceError> {
        self.optional(key)?
            .ok_or_else(|| ServiceError::new("invalid", format!("missing {key:?}")))
    }

    fn flag(&self, key: &str) -> Result<bool, ServiceError> {
        Ok(self.optional(key)?.unwrap_or(false))
    }
}
