//! Everything a request can do, and the delivery loop. The daemon owns one
//! [`Service`]; without a daemon the CLI opens its own for one command. The
//! store's lock keeps the two from ever running at once.

use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet};
use std::io;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, mpsc};
use std::thread;
use std::time::{Duration, Instant};

use crate::VERSION;
use crate::awake;
use crate::changes::Subject;
use crate::channels::Messenger;
use crate::channels::store::Reader;
use crate::config::{Autonomy, BotConfig, CODING_AGENTS, CONFIG_VERSION, RESERVED_LABELS};
use crate::context;
use crate::core::{BOT_LABEL, CoreClient, CoreError, Launch, SEEN_LABEL, Status, TASK_LABEL, Terminal, is_bare_shell};
use crate::ipc::{Endpoint, Request, Response};
use crate::library;
use crate::paths::BotHome;
use crate::registry;
use crate::replies::{self, Runs};
use crate::rooms::{NewRoomMessage, Room, RoomMessage, Target, delivery_key};
use crate::routines::{RoutineState, RunState};
use crate::settings::{KeepAwake, Settings, shares};
use crate::shell::quoted;
use crate::store::{
    Event, Kind, Message, NewMessage, NewReply, State, Store, Trail, Turn, mark, new_message_id, preview,
    validate_message_id, validate_text,
};
use crate::tasks;
use crate::time;

mod assistant;
mod channels;
mod choices;
mod cloud;
mod knowledge;
mod overview;
mod questions;
mod routines;
mod subagents;

use channels::{Lines, Turned};
use questions::Asking;
use routines::{Known, Watching};

pub use channels::MakeAdapter;

/// The sender of messages from the daemon itself. No bot can have this name:
/// it is not a valid id.
pub const HERDR: &str = "[herdr]";
/// The sender of messages that come from the person.
pub const USER: &str = crate::mentions::USER;
/// What `bot.create` and `bot.update` take.
const SETTINGS: [&str; 15] = [
    "id", "name", "harness", "command", "model", "autonomy", "working_directory", "labels", "memory_updates", "reflect_every",
    "about", "color", "shape", "packs", "caller",
];
const DEFAULT_HISTORY: usize = 100;
const PROBE_INTERVAL: Duration = Duration::from_secs(60);
/// How often it looks whether something works, and how long the machine then stays awake.
const AWAKE_LOOK_MS: u64 = 15_000;
const AWAKE_REST_MS: u64 = 90_000;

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
    /// Shows a title and a text on the person's screen while no window of the app does.
    pub notify: Option<Notify>,
    /// Makes what speaks a messenger's protocol.
    pub adapter: MakeAdapter,
    /// Keeps the machine from falling asleep, or no longer.
    pub awake: Option<Hold>,
    /// Whether work for a repository with this remote can go to the cloud.
    pub cloud_remote: Box<dyn Fn(&str) -> bool + Send + Sync>,
}

/// Told the same thing again and again.
pub type Hold = Box<dyn Fn(bool) -> io::Result<()> + Send + Sync>;

/// Fails when this machine has no way to.
pub type Notify = Box<dyn Fn(&str, &str) -> io::Result<()> + Send + Sync>;

impl Default for ServiceOptions {
    fn default() -> Self {
        Self {
            retry: RetryPolicy::default(),
            flush_interval: Duration::from_secs(2),
            clock: Box::new(time::now_ms),
            lock_wait: Duration::from_secs(5),
            delivery_wait: Duration::from_secs(120),
            notify: None,
            adapter: Box::new(Messenger::adapter),
            awake: None,
            cloud_remote: Box::new(crate::cloud::on_github),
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
            io::ErrorKind::PermissionDenied if error.raw_os_error().is_none() => "refused",
            // See `changes`: the file is not what it was.
            io::ErrorKind::StaleNetworkFileHandle if error.raw_os_error().is_none() => "conflict",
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
    /// Subagents a step is under way for.
    tending: Slots,
    /// Subagents and routines that seem over without a report: how, and since when.
    since: Mutex<HashMap<String, (&'static str, u64)>>,
    /// When it last looked on GitHub for the report of a job.
    cloud_looks: Mutex<HashMap<String, u64>>,
    /// The last word on core, for `status`, which must answer at once.
    core_health: Mutex<Value>,
    /// What core's events said of the terminals.
    terminals: Mutex<HashMap<String, Known>>,
    /// Bots and subagents that ask the person something. Never held while waiting for the store.
    asking: Mutex<Asking>,
    /// Since when nobody follows them, or that somebody does.
    watching: Mutex<Watching>,
    /// Until when a window of the app says what there is to say.
    window_until_ms: AtomicU64,
    /// When to look again whether something works, and until when that counts.
    look_awake_ms: AtomicU64,
    awake_until_ms: AtomicU64,
    awake_failed: AtomicBool,
    lines: Lines,
    turned: Turned,
    /// This program, for the commands that prompts tell bots to run. Asked for
    /// once: after an update Linux says the running file is deleted.
    program: String,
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
                    format!("another nightherd-botd is using {}", home.root().display()),
                ));
            }
            thread::sleep(Duration::from_millis(20));
        };
        registry::write_index(home)?;
        let program = std::env::current_exe().map(|exe| exe.to_string_lossy().into_owned());
        let service = Self {
            home: home.clone(),
            store: Mutex::new(store),
            core,
            options,
            flushing: Slots::default(),
            launching: Mutex::default(),
            tending: Slots::default(),
            since: Mutex::default(),
            cloud_looks: Mutex::default(),
            core_health: Mutex::new(json!({ "state": "unknown" })),
            terminals: Mutex::default(),
            asking: Mutex::default(),
            watching: Mutex::default(),
            window_until_ms: AtomicU64::new(0),
            look_awake_ms: AtomicU64::new(0),
            awake_until_ms: AtomicU64::new(0),
            awake_failed: AtomicBool::new(false),
            lines: Lines::default(),
            turned: Turned::default(),
            program: program.unwrap_or_else(|_| "nightherd-botd".into()),
        };
        // Deliveries of room messages that a crash kept from being queued.
        {
            let mut store = service.store();
            for (room, message, bot) in store.rooms.unrouted() {
                service.route(&mut store, &room, &message, &bot)?;
            }
        }
        Ok(service)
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
            "overview" => self.overview(params),
            "activity" => self.activity(params),
            "settings.show" => params.only(&[]).and_then(|()| Ok(json!({ "settings": self.settings_json()? }))),
            "settings.update" => self.settings_update(params),
            "bot.create" => self.bot_create(params),
            "bot.list" => self.bot_list(),
            "bot.show" => self.bot_show(params),
            "bot.update" => self.bot_update(params),
            "bot.delete" => self.bot_delete(params),
            "bot.status" => self.bot_status(params),
            "bot.start" => self.bot_start(params),
            "bot.reply" => self.bot_reply(params),
            "bot.prompt" => self.bot_prompt(params),
            "message.send" => self.message_send(params),
            "dm" => self.dm(params),
            "context.show" => self.context_show(params),
            "soul.show" => self.page_show(params, Subject::Soul),
            "soul.write" => self.page_write(params, Subject::Soul),
            "memory.show" => self.page_show(params, Subject::Memory),
            "memory.write" => self.page_write(params, Subject::Memory),
            "memory.propose" => self.memory_propose(params),
            "skill.list" => self.skill_list(params),
            "skill.show" => self.skill_show(params),
            "skill.write" => self.skill_write(params),
            "skill.propose" => self.skill_propose(params),
            "skill.delete" => self.skill_delete(params),
            "library.list" => self.library_list(params),
            "library.show" => self.library_show(params),
            "change.list" => self.change_list(params),
            "change.show" => self.change_show(params),
            "change.approve" => self.change_approve(params),
            "change.reject" => self.change_reject(params),
            "change.undo" => self.change_undo(params),
            "task.start" => self.task_start(params),
            "task.list" => self.task_list(params),
            "task.show" => self.task_show(params),
            "task.stop" => self.task_stop(params),
            "task.report" => self.task_report(params),
            "task.hand_over" => self.task_hand_over(params),
            "task.handed_over" => self.task_handed_over(params),
            "routine.create" => self.routine_create(params),
            "routine.propose" => self.routine_propose(params),
            "routine.list" => self.routine_list(params),
            "routine.show" => self.routine_show(params),
            "routine.update" => self.routine_update(params),
            "routine.approve" => self.routine_approve(params),
            "routine.pause" => self.routine_pause(params),
            "routine.resume" => self.routine_resume(params),
            "routine.delete" => self.routine_delete(params),
            "routine.run" => self.routine_run(params),
            "routine.stop" => self.routine_stop(params),
            "routine.preview" => self.routine_preview(params),
            "routine.notices" => self.routine_notices(params),
            // Whether the caller is somebody who may change what is the person's.
            "person.may" => params.only(&["caller"]).and_then(|()| self.person_only(&params)).map(|()| json!({})),
            "channel.connect" => self.channel_connect(params),
            "channel.disconnect" => self.channel_disconnect(params),
            "channel.link" => self.channel_link(params),
            "channel.allow" => self.channel_allow(params),
            "channel.unlink" => self.channel_unlink(params),
            "channel.list" => self.channel_list(params),
            "channel.links" => self.channel_links(params),
            "channel.send" => self.channel_send(params),
            "channel.outbox" => self.channel_outbox(params),
            "channel.approve" => self.channel_approve(params),
            "channel.reject" => self.channel_reject(params),
            "choice.ask" => self.choice_ask(params),
            "choice.list" => self.choice_list(params),
            "choice.answer" => self.choice_answer(params),
            "choice.skip" => self.choice_skip(params),
            "queue.list" => self.queue_list(params),
            "queue.flush" => self.queue_flush(params),
            "history.list" => self.history_list(params),
            "room.create" => self.room_create(params),
            "room.list" => self.room_list(params),
            "room.show" => self.room_show(params),
            "room.update" => self.room_update(params),
            "room.delete" => self.room_delete(params),
            "room.member.add" => self.room_member_add(params),
            "room.member.remove" => self.room_member_remove(params),
            "room.member.stop" => self.room_member_stop(params),
            "room.send" => self.room_send(params),
            "room.history" => self.room_history(params),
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
            "rooms": store.rooms.list().count(),
            "problems": problems,
            "queue": store.counts(None),
            "core": *self.core_health.lock().unwrap(),
        }))
    }

    fn settings_json(&self) -> Reply {
        let mut settings = to_json(&Settings::load(&self.home)?)?;
        settings["keep_awake_supported"] = json!(awake::SUPPORTED);
        settings["primary"] = json!(self.primary());
        settings["coding"]["agents"] = json!(CODING_AGENTS);
        Ok(settings)
    }

    /// Fields left out stay; null clears `primary` and `coding_agent`.
    fn settings_update(&self, params: Params) -> Reply {
        params.only(&["keep_awake", "primary", "coding_agent", "coding_autonomy", "projects", "coding_packs", "coding_cloud", "caller"])?;
        self.person_only(&params)?;
        let _store = self.store();
        let mut settings = Settings::load(&self.home)?;
        if let Some(keep) = params.optional("keep_awake")? {
            if keep != KeepAwake::Off && !awake::SUPPORTED {
                return Err(ServiceError::new("invalid", "keeping the machine awake is not built for this system yet"));
            }
            settings.keep_awake = keep;
        }
        if params.has("primary") {
            settings.primary = params.optional("primary")?;
            settings.primary.as_ref().map_or(Ok(()), |id| registry::load(&self.home, id).map(drop))?;
        }
        if params.has("coding_agent") {
            settings.coding.agent = params.optional("coding_agent")?;
        }
        if let Some(autonomy) = params.optional("coding_autonomy")? {
            settings.coding.autonomy = autonomy;
        }
        if params.has("coding_cloud") {
            settings.coding.cloud = params.flag("coding_cloud")?;
        }
        if let Some(projects) = params.optional("projects")? {
            settings.coding.projects = projects;
        }
        if let Some(packs) = params.optional::<Vec<String>>("coding_packs")? {
            library::check(&packs, &settings.coding.packs, true)?;
            settings.coding.packs = packs;
        }
        settings.coding.validate(self.home.root())?;
        settings.save(&self.home)?;
        Ok(json!({ "settings": self.settings_json()? }))
    }

    /// Lets the machine sleep or not, as the person set it.
    fn stay_awake(&self) {
        let Some(hold) = &self.options.awake else { return };
        let now = self.now();
        let keep = Settings::load(&self.home).map(|settings| settings.keep_awake).unwrap_or_default();
        let until = match keep {
            KeepAwake::Off => 0,
            KeepAwake::Always => u64::MAX,
            KeepAwake::Working => {
                // Asks core for each bot, so not at every look.
                if now >= self.look_awake_ms.load(Ordering::Relaxed) {
                    self.look_awake_ms.store(now + AWAKE_LOOK_MS, Ordering::Relaxed);
                    if self.at_work() {
                        self.awake_until_ms.store(now + AWAKE_REST_MS, Ordering::Relaxed);
                    }
                }
                self.awake_until_ms.load(Ordering::Relaxed)
            }
        };
        if let Err(e) = hold(now < until)
            && !self.awake_failed.swap(true, Ordering::Relaxed)
        {
            eprintln!("nightherd-botd: cannot keep the machine awake: {e}");
        }
    }

    /// Whether a bot or a subagent works now, or is about to. One that waits
    /// for the person does nothing until they are back.
    fn at_work(&self) -> bool {
        let mut all: Vec<_> = registry::list(&self.home).map(|(bots, _)| bots).unwrap_or_default().into_iter().map(|bot| (BOT_LABEL, bot.id)).collect();
        {
            let store = self.store();
            if store.routines.all_runs().any(|run| run.state == RunState::Due) {
                return true;
            }
            all.extend(store.tasks.all().filter(|t| t.state.open()).map(|t| (TASK_LABEL, t.id.clone())));
        }
        all.iter().any(|(label, id)| matches!(self.core.find(label, id), Ok(Some(terminal)) if terminal.status == Status::Working))
    }

    // Bots

    fn bot_json(&self, config: &BotConfig) -> Reply {
        let paths = self.home.bot(&config.id)?;
        let mut bot = to_json(config)?;
        bot["directory"] = json!(paths.dir);
        bot["soul"] = json!(paths.soul);
        bot["memory"] = json!(paths.memory);
        bot["skills"] = json!(paths.skills);
        bot["primary"] = json!(self.primary().as_ref() == Some(&config.id));
        Ok(bot)
    }

    fn bot_create(&self, params: Params) -> Reply {
        params.only(&SETTINGS)?;
        let id = params.text("id")?;
        let name = params.optional::<String>("name")?;
        let mut config = BotConfig::new(id.clone(), name.unwrap_or(id))?;
        config.packs = self.packs_of_the_maker(&params)?;
        apply_settings(&mut config, &params)?;
        self.may_loosen(&params, Autonomy::Ask)?;
        self.may_introduce(&params)?;
        self.may_reach(&config)?;
        let mut store = self.store();
        store.finish_deletion(&config.id, self.now())?;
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
            bot["message_count"] = json!(store.message_count(&config.id));
            bot["last"] = json!(store.last_said(&config.id));
            bot["pending_changes"] = json!(store.changes.pending(&config.id));
            bot["open_choices"] = json!(store.open(&config.id).count());
            let proposed = store.routines.of(&config.id).filter(|r| r.state == RoutineState::Proposed);
            bot["proposed_routines"] = json!(proposed.count());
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
        bot["message_count"] = json!(store.message_count(&id));
        bot["pending_changes"] = json!(store.changes.pending(&id));
        bot["open_choices"] = json!(store.open(&id).count());
        Ok(json!({ "bot": bot }))
    }

    /// Fields left out stay; null clears an optional one. `labels` is merged,
    /// and an empty or null value removes that label.
    fn bot_update(&self, params: Params) -> Reply {
        params.only(&SETTINGS)?;
        let id = params.text("id")?;
        // Before the store is held: core is asked whose terminal the caller's is.
        self.may_loosen(&params, registry::load(&self.home, &id)?.autonomy)?;
        self.may_introduce(&params)?;
        if params.has("packs") {
            self.person_only(&params)?;
        }
        let store = self.store();
        let mut config = registry::load(&self.home, &id)?;
        if let Some(name) = params.optional::<String>("name")? {
            config.name = name;
        }
        apply_settings(&mut config, &params)?;
        let link = store.channels.links().find(|(_, link)| link.reader.is(&store, &id));
        if let Some((_, link)) = link.filter(|_| config.autonomy != Autonomy::Ask) {
            let error = format!("{id} reads the channel {}, where others write to it, so it has to ask you first", link.name);
            return Err(ServiceError::new("not_allowed", error));
        }
        self.may_reach(&config)?;
        config.version = CONFIG_VERSION;
        let config = registry::update(&self.home, config, self.now())?;
        Ok(json!({ "bot": self.bot_json(&config)? }))
    }

    /// A bot that another one makes begins with what the person gave that one.
    fn packs_of_the_maker(&self, params: &Params) -> Result<Vec<String>, ServiceError> {
        if params.has("packs") {
            self.person_only(params)?;
            return Ok(Vec::new());
        }
        let maker = self.owner(params)?.filter(|(label, _)| *label == BOT_LABEL);
        Ok(maker.and_then(|(_, id)| registry::load(&self.home, &id).ok()).map(|maker| maker.packs).unwrap_or_default())
    }

    /// Only the person lets a bot do things without asking them, and says where.
    fn may_loosen(&self, params: &Params, before: Autonomy) -> Result<(), ServiceError> {
        let after = params.optional("autonomy")?.unwrap_or(before);
        let more = after != Autonomy::Ask && ["autonomy", "harness", "working_directory"].iter().any(|name| params.has(name));
        let command = params.optional::<Vec<String>>("command")?.unwrap_or_default();
        if more || tasks::approves_itself(&command) {
            self.person_only(params)?;
        }
        Ok(())
    }

    /// The main bot is told the names of the others and what they are for. What
    /// is written from outside must not get there.
    fn may_introduce(&self, params: &Params) -> Result<(), ServiceError> {
        if !params.has("name") && !params.has("about") {
            return Ok(());
        }
        let Some((label, id)) = self.owner(params)? else { return Ok(()) };
        let store = self.store();
        let outside = if label == TASK_LABEL { store.tasks.find(&id).is_some_and(|task| task.outside) } else { store.outside(&id) };
        if outside {
            return Err(ServiceError::new("not_allowed", "what this comes from was written outside; the person has to say what a bot is called and for"));
        }
        Ok(())
    }

    /// What is in the folder of the bots says how far each of them may go, so
    /// one that changes files without asking works somewhere else.
    fn may_reach(&self, config: &BotConfig) -> io::Result<()> {
        if config.autonomy == Autonomy::Ask {
            return Ok(());
        }
        let invalid = |error: String| Err(io::Error::new(io::ErrorKind::InvalidInput, error));
        let Some(dir) = &config.working_directory else {
            return invalid("a bot that does things without asking needs a folder to work in".into());
        };
        if shares(dir, self.home.root()) {
            let error = format!("{} has the settings of the bots in it; one that does things without asking has to work in another folder", dir.display());
            return invalid(error);
        }
        Ok(())
    }

    /// What is written from outside must not get to a bot that does things
    /// without asking, also not through another one.
    fn may_tell(&self, store: &Store, from: &str, to: &BotConfig) -> Result<(), ServiceError> {
        if to.unasked() && store.outside(from) {
            let error = format!("{} does things without asking, and {from} was just written to from outside; the person has to pass it on", to.id);
            return Err(ServiceError::new("not_allowed", error));
        }
        Ok(())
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
        self.end_subagents(&id);
        let mut store = self.store();
        // First: a new bot with this id is not the main one by that.
        if let Some(mut settings) = Settings::load(&self.home).ok().filter(|settings| settings.primary.as_ref() == Some(&id)) {
            settings.primary = None;
            settings.save(&self.home)?;
        }
        registry::move_to_trash(&self.home, &id)?;
        let asked: Vec<_> = store.questions().filter(|m| m.bot == id).cloned().collect();
        for question in asked {
            self.bring_answer(&mut store, &question, Err("the bot was deleted".into()))?;
        }
        store.remove_bot(&id, self.now())?;
        registry::empty_trash(&self.home, &id)?;
        replies::forget(&self.home, &id);
        context::forget(&self.home, &id);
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
    /// first, e.g. for its new settings.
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
            if !self.lost_program(config, &terminal)? {
                return Ok((terminal, false));
            }
            self.core.kill(&terminal.address)?;
        }
        let failed = |e: io::Error| CoreError::Failed(e.to_string());
        self.may_reach(config).map_err(failed)?;
        let mut labels = config.labels.clone();
        // A bot.json edited by hand was not checked for these.
        labels.retain(|key, _| !RESERVED_LABELS.contains(&key.as_str()));
        labels.insert(BOT_LABEL.into(), config.id.clone());
        labels.insert(SEEN_LABEL.into(), "0".into());
        let cwd = match &config.working_directory {
            Some(dir) => dir.clone(),
            None => self.home.bot(&config.id).map_err(failed)?.dir,
        };
        let mut argv = config.argv().map_err(failed)?;
        let mut told = None;
        if config.command.is_none() {
            // Whoever the person chose for the coding work gets it without another question.
            let coding = Settings::load(&self.home).is_ok_and(|settings| settings.coding.agent.is_some());
            let args = replies::launch_args(&self.home, &config.harness, &config.id, &self.program, Runs::Bot { coding });
            argv.extend(args.map_err(failed)?);
            let tools = replies::tool_args(&self.home, &config.harness, &config.id, &self.program);
            argv.extend(tools.map_err(failed)?);
            // Without it the bot still starts; its first message says it then.
            let text = self.context(&mut self.store(), config).map(|c| c.text).unwrap_or_default();
            let args = context::launch_args(&self.home, &config.harness, &config.id, &text).map_err(failed)?;
            told = (!args.is_empty()).then_some(text);
            argv.extend(args);
        }
        let address = self.core.start(&Launch {
            argv,
            cwd,
            labels,
            keep: true,
            ..Default::default()
        })?;
        if let Some(text) = told {
            // Not remembered, it is only said once more.
            let _ = context::told(&self.home, &config.id, &address, &text);
        }
        let status = Status::Unknown;
        Ok((Terminal { address, status }, true))
    }

    /// Whether core put a plain shell where the bot's program ran, as it does
    /// after a reboot. It would never be ready for a message.
    fn lost_program(&self, config: &BotConfig, terminal: &Terminal) -> Result<bool, CoreError> {
        // One whose own program is a shell has lost nothing.
        if terminal.status != Status::Unknown || config.argv().is_ok_and(|argv| is_bare_shell(&argv)) {
            return Ok(false);
        }
        Ok(self.core.get(&terminal.address)?.is_some_and(|record| record.bare_shell))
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
        self.enqueue(&params, "bot", Kind::Message, USER.into(), None)
    }

    /// With `ask`, the answer comes back to the sender as a message.
    fn dm(&self, params: Params) -> Reply {
        params.only(&["from", "to", "text", "message_id", "client_id", "deliver", "ask"])?;
        let (from, to) = (params.text("from")?, params.text("to")?);
        registry::load(&self.home, &from)?;
        if from == to {
            return Err(ServiceError::new("invalid", "a bot cannot dm itself"));
        }
        let ask = params.flag("ask")?;
        let trail = {
            let store = self.store();
            self.may_tell(&store, &from, &registry::load(&self.home, &to)?)?;
            // Sent once more, it is not one more.
            let known = params.optional::<String>("message_id")?.is_some_and(|id| store.get(&to, &id).is_some());
            if ask && !known {
                self.may_ask(&store, &from)?;
            }
            let trail = store.trail(&from);
            Trail { chain: trail.chain + 1, ..trail }
        };
        self.enqueue(&params, "to", if ask { Kind::Question } else { Kind::Dm }, from, Some(trail))
    }

    /// What a bot answered, for its transcript. Nothing is typed anywhere.
    fn bot_reply(&self, params: Params) -> Reply {
        params.only(&["bot", "text", "message_id", "failed", "answers", "mixed"])?;
        let bot = params.text("bot")?;
        let failed = params.flag("failed")?;
        // A subagent's harness reports the same way, under the job's id.
        if self.store().tasks.find(&bot).is_some() {
            let new = self.take_report(&bot, params.text("text")?, failed)?;
            return Ok(json!({ "bot": bot, "message_id": null, "duplicate": !new }));
        }
        let mut store = self.store();
        let config = registry::load(&self.home, &bot)?;
        let id = params.optional("message_id")?;
        let answers = params.optional::<String>("answers")?;
        if let Some(message_id) = answers.as_ref().filter(|id| !id.is_empty()) {
            validate_message_id(message_id)?;
        }
        let mixed = params.flag("mixed")?;
        let turn = answers.map(|id| Turn { message_id: Some(id).filter(|id| !id.is_empty()), mixed });
        let (id, new) = store.reply(&bot, NewReply { id, text: params.text("text")?, failed, turn, by_routine: false }, self.now())?;
        self.bring_answers(&mut store);
        self.reflect(&mut store, &config)?;
        Ok(json!({ "bot": bot, "message_id": id, "duplicate": !new }))
    }

    /// The bot's harness was given something to do: one of the daemon's messages, or anything else.
    fn bot_prompt(&self, params: Params) -> Reply {
        params.only(&["bot", "message_id"])?;
        let bot = params.text("bot")?;
        let message_id = params.optional::<String>("message_id")?;
        let mut store = self.store();
        // Of a subagent only the end matters.
        if store.tasks.find(&bot).is_none() {
            registry::load(&self.home, &bot)?;
            store.prompted(&bot, message_id);
        }
        Ok(json!({ "bot": bot }))
    }

    fn enqueue(&self, params: &Params, to: &str, kind: Kind, from: String, trail: Option<Trail>) -> Reply {
        let bot = params.text(to)?;
        let deliver = params.flag("deliver")?;
        let new = NewMessage {
            bot: bot.clone(),
            kind,
            from,
            text: params.text("text")?,
            message_id: params.optional("message_id")?,
            client_id: params.optional("client_id")?,
            trail,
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

    /// Without `all`: what is waiting or failed.
    fn queue_list(&self, params: Params) -> Reply {
        params.only(&["bot", "all"])?;
        let all = params.flag("all")?;
        let store = self.store();
        let bots = self.chosen_bots(&params)?;
        let messages: Vec<&Message> = bots
            .iter()
            .flat_map(|bot| store.messages(bot))
            .filter(|m| all || !matches!(m.state, State::Delivered | State::Cancelled))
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
                    eprintln!("nightherd-botd: cannot deliver to {bot}: {}", e.message);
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

    // Rooms

    fn room_create(&self, params: Params) -> Reply {
        params.only(&["id", "name", "members", "default_host", "max_hops", "max_replies_per_turn"])?;
        let id = params.text("id")?;
        let name = params.optional::<String>("name")?;
        let mut room = Room::new(id.clone(), name.unwrap_or(id));
        for bot in params.optional::<Vec<String>>("members")?.unwrap_or_default() {
            if !room.has(&bot) {
                room.members.push(bot);
            }
        }
        apply_room_settings(&mut room, &params)?;
        room.validate()?;
        let mut store = self.store();
        for bot in &room.members {
            registry::load(&self.home, bot)?;
        }
        let room = store.rooms.create(room, self.now())?;
        Ok(json!({ "room": room_json(&store, &room)? }))
    }

    fn room_list(&self, params: Params) -> Reply {
        params.only(&[])?;
        let store = self.store();
        let rooms = store.rooms.list().map(|room| room_json(&store, room));
        let rooms = rooms.collect::<Result<Vec<_>, _>>()?;
        Ok(json!({ "rooms": rooms, "problems": store.rooms.problems() }))
    }

    fn room_show(&self, params: Params) -> Reply {
        params.only(&["id"])?;
        let store = self.store();
        let room = store.rooms.get(&params.text("id")?)?;
        Ok(json!({ "room": room_json(&store, room)? }))
    }

    /// Fields left out stay; a null `default_host` clears it.
    fn room_update(&self, params: Params) -> Reply {
        params.only(&["id", "name", "default_host", "max_hops", "max_replies_per_turn"])?;
        let id = params.text("id")?;
        let mut store = self.store();
        let mut room = store.rooms.get(&id)?.clone();
        if let Some(name) = params.optional("name")? {
            room.name = name;
        }
        apply_room_settings(&mut room, &params)?;
        let room = store.rooms.update(&id, self.now(), |known| *known = room)?;
        Ok(json!({ "room": room_json(&store, &room)? }))
    }

    fn room_delete(&self, params: Params) -> Reply {
        params.only(&["id"])?;
        let id = params.text("id")?;
        let mut store = self.store();
        // First, so that a crash in between leaves a room that can be deleted again.
        for bot in store.pending_bots() {
            store.cancel_room(&bot, &id, "the room was deleted", self.now())?;
        }
        store.channels.forget(&Reader::Room(id.clone()), self.now())?;
        store.rooms.delete(&id)?;
        Ok(json!({ "deleted": id }))
    }

    /// Joining twice is fine.
    fn room_member_add(&self, params: Params) -> Reply {
        params.only(&["room", "bot"])?;
        let (id, bot) = (params.text("room")?, params.text("bot")?);
        let mut store = self.store();
        let mut room = store.rooms.get(&id)?.clone();
        registry::load(&self.home, &bot)?;
        if !room.has(&bot) {
            room = store.rooms.update(&id, self.now(), |room| room.members.push(bot))?;
        }
        Ok(json!({ "room": room_json(&store, &room)? }))
    }

    /// What the room still has queued for the bot is taken back.
    fn room_member_remove(&self, params: Params) -> Reply {
        params.only(&["room", "bot"])?;
        let (id, bot) = (params.text("room")?, params.text("bot")?);
        let mut store = self.store();
        // First, so that a crash in between leaves a member that can be removed again.
        let cancelled = store.cancel_room(&bot, &id, "the bot left the room", self.now())?;
        let room = store.rooms.leave(&id, &bot, self.now())?;
        Ok(json!({ "room": room_json(&store, &room)?, "cancelled": cancelled }))
    }

    /// Takes back what waits. A turn already under way goes on: `terminal` says
    /// where, for whoever wants to interrupt it there.
    fn room_member_stop(&self, params: Params) -> Reply {
        params.only(&["room", "bot"])?;
        let (id, bot) = (params.text("room")?, params.text("bot")?);
        let cancelled = {
            let mut store = self.store();
            store.rooms.get(&id)?;
            registry::load(&self.home, &bot)?;
            store.cancel_room(&bot, &id, "stopped", self.now())?
        };
        // The cancelling is done whether or not core answers.
        let terminal = self.find_terminal(&bot).ok().flatten();
        Ok(json!({ "room": id, "bot": bot, "cancelled": cancelled, "terminal": terminal }))
    }

    /// Records a message, then queues it for every member it reaches. Sent
    /// again with the same `message_id` or `client_id`, it only finishes what
    /// was missing.
    fn room_send(&self, params: Params) -> Reply {
        params.only(&["room", "text", "from", "hop", "turn_id", "message_id", "client_id"])?;
        let id = params.text("room")?;
        let now = self.now();
        let given = params.optional::<String>("message_id")?;
        let new = NewRoomMessage {
            message_id: given.unwrap_or_else(|| new_message_id(now)),
            client_id: params.optional("client_id")?,
            from: params.optional("from")?.unwrap_or_else(|| USER.into()),
            text: params.text("text")?,
            hop: params.optional("hop")?.unwrap_or(0),
            turn_id: params.optional("turn_id")?,
            via: None,
        };
        validate_text(&new.text)?;
        for key in [Some(&new.message_id), new.client_id.as_ref(), new.turn_id.as_ref()] {
            key.map_or(Ok(()), |key| validate_message_id(key))?;
        }
        let mut store = self.store();
        let (message, duplicate) = self.post(&mut store, &id, new)?;
        let messages = store.rooms.messages(&id)?.iter();
        let message = messages.rev().find(|m| m.message_id == message.message_id);
        let message = message_json(&store, message.expect("it was just recorded"))?;
        let of = |blocked: bool| {
            let targets = message["targets"].as_array().into_iter().flatten();
            targets.filter(move |t| (t["state"] == "blocked") == blocked).cloned().collect::<Vec<_>>()
        };
        Ok(json!({ "routed": of(false), "blocked": of(true), "message": message, "duplicate": duplicate }))
    }

    /// `true` for one that was there already.
    fn post(&self, store: &mut Store, id: &str, new: NewRoomMessage) -> Result<(RoomMessage, bool), ServiceError> {
        let known = store.rooms.known(id, &new)?.cloned();
        let duplicate = known.is_some();
        let message = match known {
            Some(message) => message,
            None => store.rooms.post(id, new, self.now())?,
        };
        for target in message.targets.iter().filter(|t| t.missing()) {
            self.route(store, id, &message.message_id, &target.bot)?;
        }
        Ok((message, duplicate))
    }

    /// Queues one target's delivery, under a key that makes doing it twice harmless.
    fn route(&self, store: &mut Store, room: &str, message_id: &str, bot: &str) -> io::Result<()> {
        let now = self.now();
        let known = store.rooms.messages(room)?.iter().rfind(|m| m.message_id == message_id);
        let Some(message) = known.cloned() else {
            return Ok(());
        };
        let definition = store.rooms.get(room)?.clone();
        let outcome = if !definition.has(bot) {
            // Since the message was recorded.
            Err("the bot left the room".into())
        } else if let Err(e) = registry::load(&self.home, bot).map_err(ServiceError::from).and_then(|to| self.may_tell(store, &message.from, &to)) {
            Err(e.message)
        } else {
            let home = self.home.root().to_string_lossy().into_owned();
            let hop = message.hop.saturating_add(1).to_string();
            let reply = [
                &self.program, "--home", &home, "room", "send", room, "--from", bot, "--hop", &hop,
                "--turn-id", &message.turn_id, "--",
            ];
            let reply = reply.map(quoted).join(" ") + " '<your reply>'";
            let new = NewMessage {
                bot: bot.to_owned(),
                kind: Kind::Room,
                from: message.from,
                text: store.rooms.prompt(room, message_id, bot, &reply)?,
                message_id: None,
                client_id: Some(delivery_key(&definition, message_id, bot)),
                trail: None,
            };
            match store.enqueue(new, now) {
                Ok((delivery, _)) => Ok(delivery.message_id),
                // It would be refused every time.
                Err(e) if e.kind() == io::ErrorKind::InvalidInput => Err(e.to_string()),
                Err(e) => return Err(e),
            }
        };
        store.rooms.routed(room, message_id, bot, outcome, now)
    }

    fn room_history(&self, params: Params) -> Reply {
        params.only(&["room", "limit", "before"])?;
        let id = params.text("room")?;
        let limit = params.optional("limit")?.unwrap_or(DEFAULT_HISTORY);
        let before = params.optional::<u64>("before")?;
        let store = self.store();
        let room = store.rooms.get(&id)?;
        let older = store.rooms.messages(&id)?.iter();
        let older: Vec<_> = older.filter(|m| before.is_none_or(|before| m.seq < before)).collect();
        let page = older[older.len().saturating_sub(limit)..].iter();
        let page = page.map(|m| message_json(&store, m)).collect::<Result<Vec<_>, _>>()?;
        Ok(json!({ "room": room_json(&store, room)?, "messages": page }))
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
            // When core cannot say, the next look asks again.
            if self.lost_program(&config, &terminal).unwrap_or(false) {
                return self.start_for(&config, &message, flushed);
            }
            flushed.outcome = Outcome::NotReady;
            return Ok(flushed);
        }

        let preface = {
            let now = self.now();
            let mut store = self.store();
            // Cancelled while the terminal was looked up.
            let known = store.get(bot, &message.message_id);
            if known.is_none_or(|m| m.state != State::Queued) {
                flushed.outcome = Outcome::Empty;
                return Ok(flushed);
            }
            store.change(bot, &message.message_id, Event::Delivering, now, |m| {
                m.state = State::Delivering;
                m.attempts += 1;
                m.next_attempt_ms = None;
                m.terminal = Some(terminal.address.clone());
            })?;
            self.preface(&mut store, &config, &terminal)
        };
        let (preface, told) = preface.unzip();
        let text = preface.unwrap_or_default() + &self.prompt(&message, &config) + &mark(&message);
        // The store is not locked meanwhile: hc waits for a person to finish typing.
        match self.core.send(&terminal, &text) {
            Ok(()) => {
                flushed.outcome = Outcome::Delivered;
                if let Some(told) = told {
                    // Not remembered, it is only said once more.
                    let _ = context::told(&self.home, bot, &terminal.address, &told);
                }
                self.record(&message, Event::Delivered, |m| {
                    m.state = State::Delivered;
                    m.last_error = None;
                })?;
                self.reflect(&mut self.store(), &config)?;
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

    /// What the bot reads. What another bot wrote says so, and what the person
    /// began with the name of a skill.
    fn prompt(&self, message: &Message, config: &BotConfig) -> String {
        match message.kind {
            Kind::Dm => format!("[dm from {}] {}", message.from, message.text),
            Kind::Question => self.question(message, config),
            Kind::Message => self.started(&message.text, config).unwrap_or_else(|| message.text.clone()),
            Kind::Choice => self.answer(message),
            Kind::Room | Kind::Task | Kind::Routine | Kind::Channel | Kind::Reflection | Kind::Answer | Kind::Reply => message.text.clone(),
        }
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

    /// Records a change, unless the message was cancelled meanwhile. Fails if it
    /// is gone, so nothing is typed for it.
    fn record(
        &self,
        message: &Message,
        event: Event,
        change: impl FnOnce(&mut Message),
    ) -> Result<(), ServiceError> {
        let now = self.now();
        let mut store = self.store();
        let known = store.get(&message.bot, &message.message_id);
        if known.is_none_or(|m| m.state != State::Cancelled) {
            store.change(&message.bot, &message.message_id, event, now, change)?;
        }
        Ok(())
    }

    /// Looks at every waiting bot now and then until `stop`. Each bot has its
    /// own thread, so one whose person is typing doesn't hold up the others.
    pub fn run_flusher(self: &Arc<Self>, stop: &Arc<AtomicBool>) {
        let mut probed: Option<Instant> = None;
        while !stop.load(Ordering::Relaxed) {
            if probed.is_none_or(|at| at.elapsed() >= PROBE_INTERVAL) {
                self.probe_core();
                probed = Some(Instant::now());
            }
            self.tend_all();
            self.stay_awake();
            self.routines_all(stop);
            self.channels_all();
            self.answers_all();
            let waiting = self.store().pending_bots();
            for bot in waiting {
                if self.flushing.taken(&bot) {
                    continue;
                }
                let service = Arc::clone(self);
                thread::spawn(move || match service.flush_bot(&bot, false) {
                    // A missing or broken bot.json shows in `bot.list`, not here every tick.
                    Err(e) if !["not_found", "bad_data"].contains(&e.code) => {
                        eprintln!("nightherd-botd: cannot deliver to {bot}: {}", e.message);
                    }
                    _ => {}
                });
            }
            let next = Instant::now() + self.options.flush_interval;
            while Instant::now() < next && !stop.load(Ordering::Relaxed) {
                thread::sleep(Duration::from_millis(50).min(self.options.flush_interval));
            }
        }
        self.hang_up_all();
        if let Some(hold) = &self.options.awake {
            let _ = hold(false);
        }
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
    if let Some(autonomy) = params.optional("autonomy")? {
        config.autonomy = autonomy;
    }
    if params.has("about") {
        config.about = params.optional::<String>("about")?.map(|about| about.trim().to_owned()).filter(|about| !about.is_empty());
    }
    if params.has("color") {
        config.color = params.optional("color")?;
    }
    if params.has("shape") {
        config.shape = params.optional("shape")?;
    }
    if params.has("packs") {
        let packs = params.optional::<Vec<String>>("packs")?.unwrap_or_default();
        library::check(&packs, &config.packs, false)?;
        config.packs = packs;
    }
    if let Some(updates) = params.optional("memory_updates")? {
        config.memory_updates = updates;
    }
    if let Some(turns) = params.optional("reflect_every")? {
        config.reflect_every = turns;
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

fn apply_room_settings(room: &mut Room, params: &Params) -> Result<(), ServiceError> {
    if params.has("default_host") {
        room.default_host = params.optional("default_host")?;
    }
    if let Some(hops) = params.optional("max_hops")? {
        room.max_hops = hops;
    }
    if let Some(replies) = params.optional("max_replies_per_turn")? {
        room.max_replies_per_turn = replies;
    }
    Ok(())
}

fn room_json(store: &Store, room: &Room) -> Reply {
    let mut json = to_json(room)?;
    let messages = store.rooms.messages(&room.id)?;
    json["message_count"] = json!(messages.len());
    json["last_message_at"] = json!(messages.last().map(|m| &m.created_at));
    json["last"] = json!(messages.last().map(|m| json!({ "from": m.from, "text": preview(&m.text), "at": m.created_at })));
    Ok(json)
}

/// A room message with each target's delivery as it is now.
fn message_json(store: &Store, message: &RoomMessage) -> Reply {
    let mut json = to_json(message)?;
    json["targets"] = message.targets.iter().map(|t| target_json(store, t)).collect();
    Ok(json)
}

/// `state` is the delivery's, else `blocked` (with a `reason`), `pending`
/// before it is queued, or `lost` when there is none.
fn target_json(store: &Store, target: &Target) -> Value {
    let delivery = target.delivery_id.as_ref().and_then(|id| store.get(&target.bot, id));
    let state = match delivery {
        Some(delivery) => json!(delivery.state),
        None if target.blocked.is_some() => json!("blocked"),
        None if target.missing() => json!("pending"),
        None => json!("lost"),
    };
    let mut json = json!({ "bot": target.bot, "state": state });
    if let Some(reason) = target.blocked {
        json["reason"] = json!(reason);
    }
    if let Some(id) = &target.delivery_id {
        json["delivery_id"] = json!(id);
    }
    let error = target.error.as_ref().or(delivery.and_then(|d| d.last_error.as_ref()));
    if let Some(error) = error {
        json["last_error"] = json!(error);
    }
    json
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
