//! The service against a core in memory: delivery rules, retries, recovery.

use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, mpsc};
use std::thread;
use std::time::{Duration, Instant};

use herdr_bot_daemon::core::memory::MemoryCore;
use herdr_bot_daemon::core::{
    BOT_LABEL, CoreClient, CoreError, CoreInfo, Launch, SEEN_LABEL, Status, Terminal, TerminalRecord,
};
use herdr_bot_daemon::service::RetryPolicy;
use herdr_bot_daemon::{BotHome, Request, Service, ServiceOptions, ipc, registry};
use serde_json::{Value, json};

struct Rig {
    tmp: tempfile::TempDir,
    core: Arc<MemoryCore>,
    clock: Arc<AtomicU64>,
    service: Option<Service>,
}

impl Rig {
    fn new() -> Self {
        let mut rig = Self {
            tmp: tempfile::tempdir().unwrap(),
            core: Arc::default(),
            clock: Arc::new(AtomicU64::new(1_000_000)),
            service: None,
        };
        rig.restart();
        rig
    }

    fn restart(&mut self) {
        self.service = None;
        let service = Service::open(&home(self.tmp.path()), self.core.clone(), self.options());
        self.service = Some(service.unwrap());
    }

    fn options(&self) -> ServiceOptions {
        let clock = self.clock.clone();
        ServiceOptions {
            retry: RetryPolicy {
                max_attempts: 3,
                base_ms: 100,
                max_ms: 150,
                defer_ms: 50,
            },
            flush_interval: Duration::from_millis(10),
            clock: Box::new(move || clock.load(Ordering::Relaxed)),
            lock_wait: Duration::from_secs(5),
            delivery_wait: Duration::from_secs(10),
            ..Default::default()
        }
    }

    fn advance(&self, ms: u64) {
        self.clock.fetch_add(ms, Ordering::Relaxed);
    }

    fn ask(&self, op: &str, params: Value) -> Result<Value, String> {
        ask(self.service.as_ref().unwrap(), op, params)
    }

    fn ok(&self, op: &str, params: Value) -> Value {
        self.ask(op, params).unwrap()
    }

    /// A bot `a` whose terminal `t1` is up with this status.
    fn with_bot(status: Status) -> Self {
        let rig = Self::new();
        rig.ok("bot.create", json!({"id": "a"}));
        rig.ok("bot.start", json!({"id": "a"}));
        rig.core.set_status("t1", status);
        rig
    }

    fn send(&self, text: &str) -> String {
        let sent = self.ok("message.send", json!({"bot": "a", "text": text}));
        sent["message"]["message_id"].as_str().unwrap().to_owned()
    }

    /// One look at a's queue, as the background loop does it.
    fn tick(&self) -> String {
        let flushed = self.service.as_ref().unwrap().flush_bot("a", false);
        let outcome = json!(flushed.unwrap().outcome);
        outcome.as_str().unwrap().to_owned()
    }

    fn message(&self, id: &str) -> Value {
        let all = self.ok("queue.list", json!({"bot": "a", "all": true}));
        let mut messages = all["messages"].as_array().unwrap().iter();
        messages.find(|m| m["message_id"] == id).unwrap().clone()
    }

    fn events(&self, bot: &str) -> Vec<String> {
        let history = self.ok("history.list", json!({"bot": bot}));
        let entries = history["entries"].as_array().unwrap().iter();
        entries.map(|e| e["event"].as_str().unwrap().to_owned()).collect()
    }
}

fn home(path: &Path) -> BotHome {
    BotHome::at(path).unwrap()
}

fn request(op: &str, params: Value) -> Request {
    let mut request = Request::new(op);
    request.params = params.as_object().unwrap().clone();
    request
}

/// The body, or the error's code.
fn ask(service: &Service, op: &str, params: Value) -> Result<Value, String> {
    let response = service.handle(&request(op, params));
    if response.ok { Ok(response.body) } else { Err(response.code.unwrap()) }
}

#[test]
fn bots_are_created_shown_updated_and_deleted() {
    let rig = Rig::new();
    let created = rig.ok(
        "bot.create",
        json!({"id": "a", "name": "Ada", "model": "opus", "labels": {"team": "x", "tier": "1"}}),
    );
    assert_eq!(created["bot"]["harness"], "claude");
    assert_eq!(created["bot"]["version"], 1);
    assert_eq!(rig.ask("bot.create", json!({"id": "a"})), Err("already_exists".into()));
    assert_eq!(rig.ask("bot.create", json!({"id": "../x"})), Err("invalid".into()));
    assert_eq!(rig.ask("bot.create", json!({"id": "b", "modle": 1})), Err("invalid".into()));

    rig.advance(5000);
    let update = json!({"id": "a", "model": null, "labels": {"team": "", "x": "y"}});
    let updated = &rig.ok("bot.update", update)["bot"];
    assert!(updated.get("model").is_none());
    assert_eq!(updated["name"], "Ada");
    assert_eq!(updated["labels"], json!({"tier": "1", "x": "y"}));
    assert!(updated["updated_at"].as_str() > updated["created_at"].as_str());
    for label in ["herdr.bot", "herdr.seen", "herdr.botd"] {
        let reserved = json!({"id": "a", "labels": {label: "z"}});
        assert_eq!(rig.ask("bot.update", reserved), Err("invalid".into()), "{label}");
    }

    rig.send("hi");
    let list = rig.ok("bot.list", json!({}));
    assert_eq!(list["bots"][0]["queue"]["queued"], 1);
    rig.ok("bot.delete", json!({"id": "a"}));
    assert!(!rig.tmp.path().join("a").exists());
    for op in ["bot.show", "bot.delete", "bot.update"] {
        assert_eq!(rig.ask(op, json!({"id": "a"})), Err("not_found".into()));
    }
    // Nothing of the old bot comes back with its id.
    rig.ok("bot.create", json!({"id": "a"}));
    assert!(rig.events("a").is_empty());
}

#[test]
fn starting_a_bot_maps_it_to_one_labelled_terminal() {
    let rig = Rig::new();
    let dir = rig.tmp.path().join("work");
    rig.ok(
        "bot.create",
        json!({"id": "a", "harness": "codex", "working_directory": dir, "labels": {"team": "x"}}),
    );
    assert_eq!(rig.ok("bot.status", json!({"id": "a"}))["terminal"], Value::Null);
    let first = rig.ok("bot.start", json!({"id": "a"}));
    assert_eq!((&first["started"], &first["terminal"]["address"]), (&json!(true), &json!("t1")));
    {
        let state = rig.core.state();
        let launch = &state.terminals["t1"].launch;
        assert_eq!(launch.argv[..3], ["codex", "--no-daemon", "-c"]);
        assert!(launch.argv[3].starts_with("notify=[") && launch.argv[3].ends_with(",'hook','codex','a']"));
        assert_eq!(launch.cwd, dir);
        assert_eq!(launch.labels[BOT_LABEL], "a");
        assert_eq!(launch.labels[SEEN_LABEL], "0");
        assert_eq!(launch.labels["team"], "x");
    }
    rig.core.set_status("t1", Status::Blocked);
    let again = rig.ok("bot.start", json!({"id": "a"}));
    assert_eq!(again["started"], false);
    assert_eq!(again["terminal"], json!({"address": "t1", "status": "blocked"}));
    let restarted = rig.ok("bot.start", json!({"id": "a", "restart": true}));
    assert_eq!(restarted["terminal"]["address"], "t2");
    let deleted = rig.ok("bot.delete", json!({"id": "a", "kill_terminal": true}));
    assert_eq!(deleted["killed_terminal"], "t2");
    assert!(rig.core.state().terminals.is_empty());
}

#[test]
fn nothing_is_typed_unless_the_bot_is_idle_or_done() {
    let rig = Rig::with_bot(Status::Unknown);
    let id = rig.send("hello");
    for busy in [Status::Working, Status::Blocked, Status::Error, Status::Unknown] {
        rig.core.set_status("t1", busy);
        assert_eq!(rig.tick(), "not_ready", "{busy:?}");
        // Asking for it explicitly changes nothing.
        let flushed = rig.ok("queue.flush", json!({"bot": "a"}));
        assert_eq!(flushed["results"][0]["outcome"], "not_ready", "{busy:?}");
    }
    assert!(rig.core.received("t1").is_empty());
    let message = rig.message(&id);
    assert_eq!((&message["state"], &message["attempts"]), (&json!("queued"), &json!(0)));
    assert_eq!(rig.events("a"), ["queued"]);

    rig.core.set_status("t1", Status::Idle);
    assert_eq!(rig.tick(), "delivered");
    assert_eq!(rig.core.received("t1"), ["hello"]);
    assert_eq!(rig.message(&id)["state"], "delivered");
    assert_eq!(rig.events("a"), ["queued", "delivering", "delivered"]);
    assert_eq!(rig.tick(), "empty");
}

#[test]
fn messages_go_in_order_one_per_turn() {
    let rig = Rig::with_bot(Status::Done);
    rig.send("one");
    rig.send("two");
    assert_eq!(rig.tick(), "delivered");
    assert_eq!(rig.tick(), "not_ready"); // working on it
    rig.core.set_status("t1", Status::Done);
    assert_eq!(rig.tick(), "delivered");
    assert_eq!(rig.core.received("t1"), ["one", "two"]);
}

#[test]
fn a_repeated_client_id_delivers_once() {
    let mut rig = Rig::with_bot(Status::Idle);
    let send = json!({"bot": "a", "text": "hi", "client_id": "k", "deliver": true});
    let first = rig.ok("message.send", send.clone());
    assert_eq!(first["duplicate"], false);
    assert_eq!(first["delivery"]["outcome"], "delivered");
    assert_eq!(first["message"]["state"], "delivered");
    rig.restart();
    rig.core.set_status("t1", Status::Idle);
    let again = rig.ok("message.send", send);
    assert_eq!(again["duplicate"], true);
    assert_eq!(again["message"], first["message"]);
    assert_eq!(rig.core.received("t1"), ["hi"]);
}

#[test]
fn failures_back_off_and_then_give_up() {
    let rig = Rig::with_bot(Status::Idle);
    let id = rig.send("hi");
    let error = CoreError::Failed("boom".into());
    rig.core.state().send_errors = vec![error.clone(), error.clone(), error];
    assert_eq!(rig.tick(), "failed");
    let message = rig.message(&id);
    assert_eq!((&message["state"], &message["attempts"]), (&json!("queued"), &json!(1)));
    assert_eq!(message["last_error"], "boom");
    assert_eq!(rig.tick(), "waiting");
    rig.advance(100);
    assert_eq!(rig.tick(), "failed");
    rig.advance(149); // 200 capped at 150
    assert_eq!(rig.tick(), "waiting");
    rig.advance(1);
    assert_eq!(rig.tick(), "failed");
    let message = rig.message(&id);
    assert_eq!((&message["state"], &message["attempts"]), (&json!("failed"), &json!(3)));
    assert_eq!(rig.tick(), "empty");
    let events = rig.events("a");
    assert_eq!(events[1..3], ["delivering", "retrying"]);
    assert_eq!(events.last().unwrap(), "failed");
    // It no longer holds up the next one.
    rig.send("next");
    assert_eq!(rig.tick(), "delivered");
}

#[test]
fn a_refusal_without_typing_is_not_an_attempt() {
    let rig = Rig::with_bot(Status::Idle);
    let id = rig.send("hi");
    rig.core.state().send_errors = vec![CoreError::NotReady("t1 is working".into())];
    assert_eq!(rig.tick(), "not_ready");
    let message = rig.message(&id);
    assert_eq!((&message["state"], &message["attempts"]), (&json!("queued"), &json!(0)));
    assert_eq!(rig.tick(), "waiting");
    // Someone asking doesn't wait for the clock.
    let flushed = rig.ok("queue.flush", json!({}));
    assert_eq!(flushed["results"][0]["outcome"], "delivered");
}

#[test]
fn without_core_messages_wait_and_status_says_why() {
    let rig = Rig::with_bot(Status::Idle);
    rig.core.state().down = true;
    let sent = rig.ok("message.send", json!({"bot": "a", "text": "hi", "deliver": true}));
    assert_eq!(sent["delivery"]["outcome"], "core_unavailable");
    assert_eq!(sent["message"]["state"], "queued");
    assert_eq!(sent["message"]["attempts"], 0);
    let status = rig.ok("status", json!({}));
    assert_eq!(status["core"]["state"], "unavailable");
    assert_eq!(status["queue"]["queued"], 1);
    assert_eq!(rig.ask("bot.status", json!({"id": "a"})), Err("core_unavailable".into()));
    rig.core.state().down = false;
    assert_eq!(rig.tick(), "delivered");
    assert_eq!(rig.ok("status", json!({}))["core"]["state"], "available");
}

#[test]
fn a_message_starts_the_bot_and_a_dying_program_gives_up() {
    let rig = Rig::new();
    rig.ok("bot.create", json!({"id": "a"}));
    let id = rig.send("hi");
    for attempt in 1..=3 {
        assert_eq!(rig.tick(), "starting", "attempt {attempt}");
        assert_eq!(rig.tick(), "not_ready"); // up, but reports nothing yet
        rig.core.state().terminals.clear();
        assert_eq!(rig.tick(), "failed");
        rig.advance(150);
    }
    assert_eq!(rig.message(&id)["state"], "failed");
    assert_eq!(rig.core.state().started, 3);

    rig.core.state().start_error = Some(CoreError::Failed("no such program".into()));
    let id = rig.send("again");
    assert_eq!(rig.tick(), "failed");
    assert_eq!(rig.message(&id)["last_error"], "no such program");
}

#[test]
fn a_dm_names_its_sender() {
    let rig = Rig::with_bot(Status::Idle);
    rig.ok("bot.create", json!({"id": "b"}));
    let dm = json!({"from": "b", "to": "a", "text": "psst", "deliver": true});
    assert_eq!(rig.ok("dm", dm)["message"]["kind"], "dm");
    assert_eq!(rig.core.received("t1"), ["[dm from b] psst"]);
    assert_eq!(rig.events("b"), ["sent"]);
    assert_eq!(rig.events("a"), ["queued", "delivering", "delivered"]);
    let to_self = json!({"from": "a", "to": "a", "text": "x"});
    assert_eq!(rig.ask("dm", to_self), Err("invalid".into()));
    let from_nobody = json!({"from": "zed", "to": "a", "text": "x"});
    assert_eq!(rig.ask("dm", from_nobody), Err("not_found".into()));
    let to_nobody = json!({"bot": "zed", "text": "x"});
    assert_eq!(rig.ask("message.send", to_nobody), Err("not_found".into()));
}

#[test]
fn answers_are_in_the_transcript_but_never_in_the_queue() {
    let mut rig = Rig::with_bot(Status::Idle);
    rig.send("hi");
    assert_eq!(rig.tick(), "delivered");
    let long = format!("@b `done` {}", "x".repeat(30_000));
    let reply = json!({"bot": "a", "text": long, "message_id": "codex-1"});
    assert_eq!(rig.ok("bot.reply", reply.clone())["duplicate"], false);
    rig.restart();
    assert_eq!(rig.ok("bot.reply", reply)["duplicate"], true);
    rig.ok("bot.reply", json!({"bot": "a", "text": "again"}));
    assert_eq!(rig.events("a"), ["queued", "delivering", "delivered", "replied", "replied"]);
    let history = rig.ok("history.list", json!({"bot": "a"}));
    let said = &history["entries"][3]["message"];
    assert_eq!((&said["from"], &said["bot"], &said["kind"]), (&json!("a"), &json!("user"), &json!("reply")));
    assert_eq!(said["text"], long);
    let bot = &rig.ok("bot.show", json!({"id": "a"}))["bot"];
    assert_eq!((&bot["message_count"], &bot["queue"]["delivered"]), (&json!(3), &json!(1)));
    rig.core.set_status("t1", Status::Idle);
    assert_eq!(rig.tick(), "empty");
    assert_eq!(rig.core.received("t1"), ["hi"]);
    for (bad, code) in [
        (json!({"bot": "zed", "text": "x"}), "not_found"),
        (json!({"bot": "a", "text": " "}), "invalid"),
        (json!({"bot": "a", "text": "x".repeat(100_001)}), "invalid"),
    ] {
        assert_eq!(rig.ask("bot.reply", bad), Err(code.into()));
    }
}

#[test]
fn only_a_harness_of_its_own_is_told_to_report_answers() {
    let rig = Rig::new();
    let launched = |id: &str, settings: Value| {
        let mut bot = json!({"id": id});
        bot.as_object_mut().unwrap().extend(settings.as_object().unwrap().clone());
        rig.ok("bot.create", bot);
        let started = rig.ok("bot.start", json!({"id": id}));
        let address = started["terminal"]["address"].as_str().unwrap().to_owned();
        rig.core.state().terminals[&address].launch.argv.clone()
    };
    let claude = launched("a", json!({"model": "opus"}));
    assert_eq!(claude[..4], ["claude", "--model", "opus", "--settings"]);
    let settings: Value = serde_json::from_str(&std::fs::read_to_string(&claude[4]).unwrap()).unwrap();
    assert!(settings["hooks"]["Stop"].is_array());
    assert_eq!(launched("b", json!({"command": ["claude", "-c"]})), ["claude", "-c"]);
    rig.ok("bot.delete", json!({"id": "a"}));
    assert!(!Path::new(&claude[4]).exists());
}

/// Holds a send until told, like hc while a person is typing.
struct SlowCore {
    inner: Arc<MemoryCore>,
    entered: mpsc::Sender<()>,
    release: std::sync::Mutex<mpsc::Receiver<()>>,
}

impl CoreClient for SlowCore {
    fn get(&self, address: &str) -> Result<Option<TerminalRecord>, CoreError> {
        self.inner.get(address)
    }

    fn probe(&self) -> Result<CoreInfo, CoreError> {
        self.inner.probe()
    }
    fn find(&self, label: &str, value: &str) -> Result<Option<Terminal>, CoreError> {
        self.inner.find(label, value)
    }
    fn start(&self, launch: &Launch) -> Result<String, CoreError> {
        self.inner.start(launch)
    }
    fn send(&self, terminal: &Terminal, text: &str) -> Result<(), CoreError> {
        self.entered.send(()).unwrap();
        self.release.lock().unwrap().recv().unwrap();
        self.inner.send(terminal, text)
    }
    fn kill(&self, address: &str) -> Result<(), CoreError> {
        self.inner.kill(address)
    }
}

impl Rig {
    /// The same bots behind a [`SlowCore`]: a receiver that hears of each send,
    /// and a sender that lets one go on.
    fn slow(
        &mut self,
        delivery_wait: Duration,
    ) -> (Service, mpsc::Receiver<()>, mpsc::Sender<()>) {
        let (entered, enters) = mpsc::channel();
        let (go, release) = mpsc::channel();
        let slow = SlowCore {
            inner: self.core.clone(),
            entered,
            release: std::sync::Mutex::new(release),
        };
        self.service = None;
        let options = ServiceOptions {
            delivery_wait,
            ..self.options()
        };
        let service = Service::open(&home(self.tmp.path()), Arc::new(slow), options);
        (service.unwrap(), enters, go)
    }

    /// Bots `a` and `b`, idle in `t1` and `t2`, with a message each.
    fn with_two_waiting() -> Self {
        let rig = Self::with_bot(Status::Idle);
        rig.ok("bot.create", json!({"id": "b"}));
        rig.ok("bot.start", json!({"id": "b"}));
        rig.core.set_status("t2", Status::Idle);
        for bot in ["a", "b"] {
            rig.ok("message.send", json!({"bot": bot, "text": "hi"}));
        }
        rig
    }
}

const LONG: Duration = Duration::from_secs(10);

#[test]
fn deleting_waits_for_the_delivery_under_way() {
    let mut rig = Rig::with_bot(Status::Idle);
    rig.send("for the old one");
    rig.send("never typed");
    let (service, enters, go) = rig.slow(LONG);
    thread::scope(|scope| {
        let delivery = scope.spawn(|| service.flush_bot("a", false).unwrap());
        enters.recv_timeout(LONG).unwrap();
        let delete = scope.spawn(|| ask(&service, "bot.delete", json!({"id": "a"})));
        thread::sleep(Duration::from_millis(100));
        assert!(!delete.is_finished());
        assert_eq!(ask(&service, "bot.create", json!({"id": "a"})), Err("already_exists".into()));
        go.send(()).unwrap();
        assert_eq!(json!(delivery.join().unwrap().outcome), "delivered");
        delete.join().unwrap().unwrap();
    });
    // The new bot finds the old terminal, but nothing of the old bot goes there.
    ask(&service, "bot.create", json!({"id": "a"})).unwrap();
    rig.core.set_status("t1", Status::Idle);
    assert_eq!(json!(service.flush_bot("a", true).unwrap().outcome), "empty");
    assert_eq!(rig.core.received("t1"), ["for the old one"]);
    let history = ask(&service, "history.list", json!({"bot": "a"})).unwrap();
    assert_eq!(history["entries"], json!([]));
}

#[test]
fn deleting_gives_up_on_a_delivery_that_does_not_end() {
    let mut rig = Rig::with_bot(Status::Idle);
    rig.send("hi");
    let (service, enters, go) = rig.slow(Duration::from_millis(50));
    thread::scope(|scope| {
        let delivery = scope.spawn(|| service.flush_bot("a", false).unwrap());
        enters.recv_timeout(LONG).unwrap();
        assert_eq!(ask(&service, "bot.delete", json!({"id": "a"})), Err("busy".into()));
        assert!(ask(&service, "bot.show", json!({"id": "a"})).is_ok());
        go.send(()).unwrap();
        delivery.join().unwrap();
    });
    ask(&service, "bot.delete", json!({"id": "a"})).unwrap();
}

#[test]
fn a_new_bot_gets_nothing_from_a_deletion_that_failed_halfway() {
    let mut rig = Rig::with_bot(Status::Idle);
    rig.send("old");
    registry::move_to_trash(&home(rig.tmp.path()), "a").unwrap();
    rig.ok("bot.create", json!({"id": "a"}));
    assert_eq!(rig.tick(), "empty");
    let id = rig.send("new");
    // Trash that could not be removed, and a create that is refused.
    std::fs::create_dir_all(rig.tmp.path().join(".state/trash/a.0")).unwrap();
    assert_eq!(rig.ask("bot.create", json!({"id": "a"})), Err("already_exists".into()));
    assert_eq!(rig.events("a"), ["queued"]);
    rig.restart();
    assert_eq!(rig.message(&id)["text"], "new");
    assert_eq!(rig.events("a"), ["queued"]);
}

#[test]
fn flushing_all_bots_delivers_side_by_side() {
    let mut rig = Rig::with_two_waiting();
    let (service, enters, go) = rig.slow(LONG);
    thread::scope(|scope| {
        let flush = scope.spawn(|| ask(&service, "queue.flush", json!({})).unwrap());
        for _ in 0..2 {
            enters.recv_timeout(LONG).unwrap();
        }
        for _ in 0..2 {
            go.send(()).unwrap();
        }
        let flushed = flush.join().unwrap();
        for (index, bot) in ["a", "b"].into_iter().enumerate() {
            let result = &flushed["results"][index];
            assert_eq!((&result["bot"], &result["outcome"]), (&json!(bot), &json!("delivered")));
        }
    });
}

#[test]
fn a_daemon_answers_a_flush_before_slow_deliveries_end() {
    let mut rig = Rig::with_two_waiting();
    let (service, enters, go) = rig.slow(Duration::from_millis(50));
    let service = Arc::new(service);
    for _ in 0..2 {
        // Asking again changes nothing.
        let flushed = service.handle_served(&request("queue.flush", json!({})));
        for index in 0..2 {
            assert_eq!(flushed.body["results"][index]["outcome"], "busy", "{flushed:?}");
        }
    }
    for _ in 0..2 {
        enters.recv_timeout(LONG).unwrap();
        go.send(()).unwrap();
    }
    let start = Instant::now();
    while ask(&service, "queue.list", json!({})).unwrap()["messages"] != json!([]) {
        assert!(start.elapsed() < LONG);
        thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(rig.core.received("t1"), ["hi"]);
    assert_eq!(rig.core.received("t2"), ["hi"]);
}

#[test]
fn a_hand_edited_bot_cannot_pose_as_the_daemon() {
    let rig = Rig::new();
    rig.ok("bot.create", json!({"id": "a"}));
    let labels = json!({"herdr.botd": "x", "team": "y"});
    let text = json!({"id": "a", "name": "A", "labels": labels}).to_string();
    std::fs::write(rig.tmp.path().join("a").join("bot.json"), text).unwrap();
    rig.ok("bot.start", json!({"id": "a"}));
    assert_eq!(rig.core.find("herdr.botd", "x").unwrap(), None);
    assert!(rig.core.find("team", "y").unwrap().is_some());
}

#[test]
fn a_slow_delivery_blocks_neither_the_store_nor_doubles() {
    let mut rig = Rig::with_bot(Status::Idle);
    let (service, enters, go) = rig.slow(LONG);
    ask(&service, "message.send", json!({"bot": "a", "text": "hi"})).unwrap();
    thread::scope(|scope| {
        let delivery = scope.spawn(|| service.flush_bot("a", false).unwrap());
        enters.recv().unwrap();
        let queue = ask(&service, "queue.list", json!({})).unwrap();
        assert_eq!(queue["messages"][0]["state"], "delivering");
        // Being refused does not free the slot for the next one.
        for _ in 0..2 {
            let other = ask(&service, "queue.flush", json!({"bot": "a"})).unwrap();
            assert_eq!(other["results"][0]["outcome"], "busy");
        }
        go.send(()).unwrap();
        assert_eq!(json!(delivery.join().unwrap().outcome), "delivered");
    });
    assert_eq!(rig.core.received("t1"), ["hi"]);
}

#[test]
fn a_served_daemon_delivers_in_the_background_and_answers_ipc() {
    let mut rig = Rig::with_bot(Status::Working);
    let service = Arc::new(rig.service.take().unwrap());
    let home = home(rig.tmp.path());
    let stop = Arc::new(AtomicBool::new(false));
    let server = {
        let stop = stop.clone();
        thread::spawn(move || ipc::serve_service(service, stop))
    };
    let deadline = Instant::now() + Duration::from_secs(10);
    let until = |what: &str, done: &dyn Fn() -> bool| {
        while !done() {
            assert!(Instant::now() < deadline, "{what}");
            thread::sleep(Duration::from_millis(10));
        }
    };
    until("the daemon answers", &|| ipc::daemon_running(&home));
    let call = |op: &str, params: Value| ipc::call(&home, &request(op, params)).unwrap();

    let sent = call("message.send", json!({"bot": "a", "text": "héllo\n\"there\""}));
    assert!(sent.ok, "{sent:?}");
    thread::sleep(Duration::from_millis(60));
    assert!(rig.core.received("t1").is_empty());
    rig.core.set_status("t1", Status::Idle);
    until("the message arrives", &|| rig.core.received("t1") == ["héllo\n\"there\""]);
    until("history says so", &|| {
        let history = call("history.list", json!({"bot": "a", "limit": 1}));
        history.body["entries"][0]["event"] == "delivered"
    });
    let unknown = call("bot.dance", json!({}));
    assert_eq!((unknown.ok, unknown.code.as_deref()), (false, Some("unknown_op")));
    let second = ipc::serve(&home, rig.core.clone(), Arc::new(AtomicBool::new(false)));
    assert_eq!(second.unwrap_err().kind(), std::io::ErrorKind::AddrInUse);

    stop.store(true, Ordering::Relaxed);
    server.join().unwrap().unwrap();
}

// Rooms

/// Bots a, b and c in room `r`. No terminals: what is queued stays queued.
fn with_room(settings: Value) -> Rig {
    let rig = Rig::new();
    for id in ["a", "b", "c"] {
        rig.ok("bot.create", json!({"id": id}));
    }
    let mut room = json!({"id": "r", "name": "Design", "members": ["a", "b", "c"]});
    room.as_object_mut().unwrap().extend(settings.as_object().unwrap().clone());
    rig.ok("room.create", room);
    rig
}

fn say(rig: &Rig, from: &str, text: &str) -> Value {
    rig.ok("room.send", json!({"room": "r", "from": from, "text": text}))
}

/// `bot state` of each target.
fn targets(message: &Value) -> Vec<String> {
    let targets = message["targets"].as_array().unwrap().iter();
    targets.map(|t| format!("{} {}", t["bot"].as_str().unwrap(), t["state"].as_str().unwrap())).collect()
}

fn queued(rig: &Rig, bot: &str) -> Vec<Value> {
    let queue = rig.ok("queue.list", json!({"bot": bot, "all": true}));
    queue["messages"].as_array().unwrap().clone()
}

#[test]
fn rooms_are_created_listed_changed_and_deleted() {
    let mut rig = with_room(json!({}));
    let room = &rig.ok("room.show", json!({"id": "r"}))["room"];
    assert_eq!(room["members"], json!(["a", "b", "c"]));
    assert_eq!((&room["max_hops"], &room["max_replies_per_turn"]), (&json!(3), &json!(5)));
    assert_eq!(room["created_at"], room["updated_at"]);
    assert!(rig.tmp.path().join(".state/rooms/r.json").is_file());
    for (params, code) in [
        (json!({"id": "r"}), "already_exists"),
        (json!({"id": "../r"}), "invalid"),
        (json!({"id": "x", "members": ["zed"]}), "not_found"),
        (json!({"id": "x", "members": ["a"], "default_host": "b"}), "invalid"),
        (json!({"id": "x", "max_hops": -1}), "invalid"),
        (json!({"id": "x", "hops": 1}), "invalid"),
    ] {
        assert_eq!(rig.ask("room.create", params.clone()), Err(code.into()), "{params}");
    }

    rig.advance(5000);
    rig.ok("room.member.remove", json!({"room": "r", "bot": "c"}));
    rig.ok("room.member.add", json!({"room": "r", "bot": "c"}));
    rig.ok("room.member.add", json!({"room": "r", "bot": "c"})); // again: fine
    let room = &rig.ok("room.update", json!({"id": "r", "default_host": "b", "max_hops": 1}))["room"];
    assert_eq!((&room["default_host"], &room["max_hops"]), (&json!("b"), &json!(1)));
    assert!(room["updated_at"].as_str() > room["created_at"].as_str());
    let left = rig.ok("room.member.remove", json!({"room": "r", "bot": "b"}));
    assert_eq!(left["room"]["members"], json!(["a", "c"]));
    assert!(left["room"].get("default_host").is_none());
    assert_eq!(rig.ask("room.member.remove", json!({"room": "r", "bot": "b"})), Err("not_found".into()));
    assert_eq!(rig.ask("room.member.add", json!({"room": "r", "bot": "zed"})), Err("not_found".into()));

    // A deleted bot leaves its rooms, for good.
    rig.ok("bot.delete", json!({"id": "a"}));
    rig.restart();
    let rooms = rig.ok("room.list", json!({}));
    assert_eq!(rooms["rooms"][0]["members"], json!(["c"]));
    assert_eq!(rig.ok("status", json!({}))["rooms"], 1);
    assert_eq!(rig.ok("room.delete", json!({"id": "r"}))["deleted"], "r");
    for op in ["room.show", "room.delete", "room.update"] {
        assert_eq!(rig.ask(op, json!({"id": "r"})), Err("not_found".into()));
    }
    rig.restart();
    assert_eq!(rig.ok("room.list", json!({}))["rooms"], json!([]));
}

#[test]
fn a_room_message_lands_in_each_mentioned_bots_queue_once() {
    let mut rig = with_room(json!({}));
    let send = json!({"room": "r", "text": "@a and @b, look. @a!", "client_id": "k"});
    let first = rig.ok("room.send", send.clone());
    assert_eq!(targets(&first["message"]), ["a queued", "b queued"]);
    assert_eq!((&first["duplicate"], &first["blocked"]), (&json!(false), &json!([])));
    assert_eq!(first["routed"].as_array().unwrap().len(), 2);
    let id = first["message"]["message_id"].as_str().unwrap();
    assert_eq!(first["message"]["turn_id"], id);
    rig.restart();
    let again = rig.ok("room.send", send);
    assert_eq!(again["duplicate"], true);
    assert_eq!(again["message"], first["message"]);

    let queue = queued(&rig, "a");
    assert_eq!(queue.len(), 1);
    assert_eq!(queue[0]["client_id"], format!("room:r:msg:{id}:to:a:since:1970-01-01T00:16:40.000Z"));
    assert_eq!((&queue[0]["kind"], &queue[0]["from"]), (&json!("room"), &json!("user")));
    let text = queue[0]["text"].as_str().unwrap();
    assert!(text.contains("\"name\": \"Design\"") && text.contains("@a and @b, look. @a!"), "{text}");
    let reply = format!("room send r --from a --hop 1 --turn-id {id} -- ");
    assert!(text.contains(&reply), "{text}");
    assert!(queued(&rig, "c").is_empty());
    let history = rig.ok("room.history", json!({"room": "r"}));
    assert_eq!(history["messages"].as_array().unwrap().len(), 1);
}

#[test]
fn room_history_follows_each_delivery() {
    let rig = with_room(json!({}));
    rig.ok("bot.start", json!({"id": "a"}));
    rig.core.set_status("t1", Status::Idle);
    say(&rig, "user", "@a @b go");
    assert_eq!(rig.tick(), "delivered");
    let received = rig.core.received("t1");
    assert!(received[0].starts_with("[herdr room r] You are @a"), "{received:?}");
    let answer = say(&rig, "a", "done, @user");
    assert_eq!(targets(&answer["message"]), [""; 0]);
    assert_eq!((&answer["message"]["hop"], &answer["message"]["mentions"]["user"]), (&json!(1), &json!(true)));

    let history = rig.ok("room.history", json!({"room": "r"}));
    assert_eq!(history["room"]["message_count"], 2);
    let messages = history["messages"].as_array().unwrap();
    assert_eq!(targets(&messages[0]), ["a delivered", "b queued"]);
    assert_eq!(messages[1]["turn_id"], messages[0]["message_id"]);
    let page = rig.ok("room.history", json!({"room": "r", "limit": 5, "before": messages[1]["seq"]}));
    assert_eq!(page["messages"].as_array().unwrap().len(), 1);
}

#[test]
fn bots_cannot_keep_each_other_busy_forever() {
    let rig = with_room(json!({"max_replies_per_turn": 100}));
    // Two bots that answer everything they are sent, and never mention hops.
    let mut sent = say(&rig, "user", "@a start");
    let mut answers = 0;
    while let Some(bot) = sent["routed"][0]["bot"].as_str().map(str::to_owned) {
        answers += 1;
        assert!(answers < 20, "{sent}");
        sent = say(&rig, &bot, if bot == "a" { "@b" } else { "@a" });
    }
    assert_eq!(answers, 3);
    let blocked = sent;
    assert_eq!(blocked["blocked"], json!([{"bot": "b", "state": "blocked", "reason": "hop_limit"}]));
    let last = rig.ok("room.history", json!({"room": "r", "limit": 1}));
    assert_eq!(last["messages"][0]["targets"], blocked["blocked"]);

    rig.ok("room.update", json!({"id": "r", "max_replies_per_turn": 2}));
    let everyone = say(&rig, "user", "@everyone");
    assert_eq!(targets(&everyone["message"]), ["a queued", "b queued", "c blocked"]);
    assert_eq!(everyone["blocked"][0]["reason"], "turn_limit");
    // One that keeps talking unasked runs into the turn's limit, whatever turns it makes up.
    say(&rig, "user", "@a");
    let routed = (0..20).map(|i| {
        let spam = json!({"room": "r", "from": "a", "text": "@b", "turn_id": format!("t{i}")});
        rig.ok("room.send", spam)["routed"].as_array().unwrap().len()
    });
    assert_eq!(routed.sum::<usize>(), 1);
}

#[test]
fn room_senders_and_parameters_are_checked() {
    let rig = with_room(json!({}));
    rig.ok("bot.create", json!({"id": "d"}));
    for (patch, code) in [
        (json!({"room": "none"}), "not_found"),
        (json!({"from": "d"}), "invalid"),
        (json!({"from": "zed"}), "invalid"),
        (json!({"text": " "}), "invalid"),
        (json!({"hop": "x"}), "invalid"),
        (json!({"turn_id": ""}), "invalid"),
        (json!({"to": "a"}), "invalid"),
    ] {
        let mut send = json!({"room": "r", "text": "hi"});
        send.as_object_mut().unwrap().extend(patch.as_object().unwrap().clone());
        assert_eq!(rig.ask("room.send", send), Err(code.into()), "{patch}");
    }
    assert_eq!(rig.ok("room.history", json!({"room": "r"}))["messages"], json!([]));
    let deepest = json!({"room": "r", "text": "@a", "hop": u32::MAX});
    assert_eq!(targets(&rig.ok("room.send", deepest)["message"]), ["a queued"]);
}

#[test]
fn stopping_and_leaving_take_back_only_the_rooms_queue() {
    let rig = with_room(json!({}));
    rig.send("from me");
    say(&rig, "user", "@everyone one");
    let stopped = rig.ok("room.member.stop", json!({"room": "r", "bot": "a"}));
    assert_eq!(stopped["cancelled"].as_array().unwrap().len(), 1);
    assert_eq!(stopped["terminal"], Value::Null);
    let states = |bot: &str| queued(&rig, bot).iter().map(|m| m["state"].clone()).collect::<Vec<_>>();
    assert_eq!(states("a"), ["queued", "cancelled"]);
    rig.ok("room.member.remove", json!({"room": "r", "bot": "b"}));
    assert_eq!(states("b"), ["cancelled"]);
    let history = rig.ok("room.history", json!({"room": "r"}));
    assert_eq!(targets(&history["messages"][0]), ["a cancelled", "b cancelled", "c queued"]);
    assert_eq!(history["messages"][0]["targets"][0]["last_error"], "stopped");
    rig.ok("room.delete", json!({"id": "r"}));
    assert_eq!(states("c"), ["cancelled"]);
    // Cancelled ones are neither waiting nor in the way.
    let waiting = rig.ok("queue.list", json!({}));
    assert_eq!(waiting["messages"].as_array().unwrap().len(), 1);
    assert_eq!(rig.ok("bot.show", json!({"id": "a"}))["bot"]["queue"]["cancelled"], 1);
}

#[test]
fn deliveries_a_crash_kept_from_the_queue_are_made_up_for() {
    let mut rig = with_room(json!({}));
    say(&rig, "user", "@a @b hi");
    rig.service = None;
    // As if the process had died after recording the message and queueing for a.
    let log = rig.tmp.path().join(".state/rooms/r.jsonl");
    let text = std::fs::read_to_string(&log).unwrap();
    let lines: Vec<&str> = text.lines().collect();
    assert_eq!(lines.len(), 3);
    std::fs::write(&log, format!("{}\n{{\"seq\":2", lines[0])).unwrap();
    std::fs::remove_file(rig.tmp.path().join(".state/messages/b.jsonl")).unwrap();
    rig.restart();
    assert_eq!((queued(&rig, "a").len(), queued(&rig, "b").len()), (1, 1));
    let history = rig.ok("room.history", json!({"room": "r"}));
    assert_eq!(targets(&history["messages"][0]), ["a queued", "b queued"]);
    rig.restart();
    assert_eq!(queued(&rig, "b").len(), 1);
}

#[test]
fn a_member_whose_bot_is_gone_is_reported_not_fatal() {
    let mut rig = with_room(json!({}));
    std::fs::remove_file(rig.tmp.path().join("b/bot.json")).unwrap();
    let sent = say(&rig, "user", "@b @a");
    assert_eq!(targets(&sent["message"]), ["b lost", "a queued"]);
    assert_eq!(sent["message"]["targets"][0]["last_error"], "no bot \"b\"");
    rig.restart();
    assert_eq!(rig.ok("room.list", json!({}))["rooms"][0]["message_count"], 1);
}

#[test]
fn a_message_cancelled_during_its_terminal_lookup_is_not_typed() {
    /// Runs `during` on the first lookup after it is set.
    type Hook = Box<dyn FnOnce() + Send>;
    struct Hooked(Arc<MemoryCore>, std::sync::Mutex<Option<Hook>>);
    impl CoreClient for Hooked {
        fn get(&self, address: &str) -> Result<Option<TerminalRecord>, CoreError> {
            self.0.get(address)
        }
        fn probe(&self) -> Result<CoreInfo, CoreError> {
            self.0.probe()
        }
        fn find(&self, label: &str, value: &str) -> Result<Option<Terminal>, CoreError> {
            let hook = self.1.lock().unwrap().take();
            if let Some(during) = hook {
                during();
            }
            self.0.find(label, value)
        }
        fn start(&self, launch: &Launch) -> Result<String, CoreError> {
            self.0.start(launch)
        }
        fn send(&self, terminal: &Terminal, text: &str) -> Result<(), CoreError> {
            self.0.send(terminal, text)
        }
        fn kill(&self, address: &str) -> Result<(), CoreError> {
            self.0.kill(address)
        }
    }
    let mut rig = with_room(json!({}));
    rig.ok("bot.start", json!({"id": "a"}));
    rig.core.set_status("t1", Status::Idle);
    say(&rig, "user", "@a hi");
    rig.service = None;
    let core = Arc::new(Hooked(rig.core.clone(), Default::default()));
    let service = Service::open(&home(rig.tmp.path()), core.clone(), rig.options()).unwrap();
    let service = Arc::new(service);
    let stopper = service.clone();
    *core.1.lock().unwrap() = Some(Box::new(move || {
        ask(&stopper, "room.member.stop", json!({"room": "r", "bot": "a"})).unwrap();
    }));
    assert_eq!(json!(service.flush_bot("a", false).unwrap().outcome), "empty");
    assert!(rig.core.received("t1").is_empty());
}

#[test]
fn a_bot_that_left_gets_nothing_that_was_still_missing() {
    let mut rig = with_room(json!({}));
    let sent = say(&rig, "user", "@a @b hi");
    rig.service = None;
    // As if queueing for b had failed, and b had left after that.
    let log = rig.tmp.path().join(".state/rooms/r.jsonl");
    let text = std::fs::read_to_string(&log).unwrap();
    std::fs::write(&log, text.lines().take(2).map(|l| format!("{l}\n")).collect::<String>()).unwrap();
    std::fs::remove_file(rig.tmp.path().join(".state/messages/b.jsonl")).unwrap();
    let file = rig.tmp.path().join(".state/rooms/r.json");
    let mut room: Value = serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
    room["members"] = json!(["a", "c"]);
    std::fs::write(&file, room.to_string()).unwrap();
    rig.restart();
    let again = json!({"room": "r", "text": "@a @b hi", "message_id": sent["message"]["message_id"]});
    let again = rig.ok("room.send", again);
    assert_eq!((&again["duplicate"], targets(&again["message"])), (&json!(true), vec!["a queued".into(), "b lost".into()]));
    assert_eq!(again["message"]["targets"][1]["last_error"], "the bot left the room");
    assert!(queued(&rig, "b").is_empty());
}

#[test]
fn removing_a_member_or_room_again_takes_back_what_was_left() {
    let mut rig = with_room(json!({}));
    say(&rig, "user", "@a @b hi");
    rig.service = None;
    // Gone from the files, with the deliveries still queued.
    for name in ["r.json", "r.jsonl"] {
        std::fs::remove_file(rig.tmp.path().join(".state/rooms").join(name)).unwrap();
    }
    rig.restart();
    let leave = json!({"room": "r", "bot": "a"});
    assert_eq!(rig.ask("room.member.remove", leave), Err("not_found".into()));
    assert_eq!(queued(&rig, "a")[0]["state"], "cancelled");
    assert_eq!(rig.ask("room.delete", json!({"id": "r"})), Err("not_found".into()));
    assert_eq!(queued(&rig, "b")[0]["state"], "cancelled");
}

#[test]
fn a_new_room_with_an_old_id_delivers_a_reused_message_id() {
    let rig = with_room(json!({}));
    let send = json!({"room": "r", "text": "@a hi", "message_id": "m-1"});
    rig.ok("room.send", send.clone());
    rig.ok("room.delete", json!({"id": "r"}));
    rig.advance(1);
    rig.ok("room.create", json!({"id": "r", "members": ["a"]}));
    let sent = rig.ok("room.send", send.clone());
    assert_eq!((&sent["duplicate"], targets(&sent["message"])), (&json!(false), vec!["a queued".into()]));
    assert_eq!(rig.ok("room.send", send)["duplicate"], true);
    assert_eq!(queued(&rig, "a").len(), 2);
}

#[test]
fn a_message_stopped_while_it_is_typed_is_not_tried_again() {
    let lost = || CoreError::Failed("lost".into());
    // The last one is the attempt that would be final.
    for errors in [vec![CoreError::NotReady("busy".into())], vec![lost()], vec![lost(), lost(), lost()]] {
        let mut rig = with_room(json!({}));
        rig.ok("bot.start", json!({"id": "a"}));
        rig.core.set_status("t1", Status::Idle);
        say(&rig, "user", "@a hi");
        let before = errors.len() - 1;
        rig.core.state().send_errors = errors;
        for _ in 0..before {
            assert_eq!(rig.tick(), "failed");
            rig.advance(1000);
        }
        let (service, enters, go) = rig.slow(LONG);
        thread::scope(|scope| {
            let delivery = scope.spawn(|| service.flush_bot("a", false).unwrap());
            enters.recv_timeout(LONG).unwrap();
            for _ in 0..2 {
                let stop = ask(&service, "room.member.stop", json!({"room": "r", "bot": "a"})).unwrap();
                assert_eq!(stop["cancelled"], json!([]));
            }
            go.send(()).unwrap();
            delivery.join().unwrap();
        });
        drop(service);
        rig.restart();
        rig.advance(1000);
        assert_eq!(rig.tick(), "empty");
        assert!(rig.events("a").ends_with(&["delivering", "revoked", "cancelled"].map(String::from)));
        assert_eq!(queued(&rig, "a")[0]["state"], "cancelled");
        assert_eq!(queued(&rig, "a")[0]["last_error"], "stopped");
        assert!(rig.core.received("t1").is_empty());
    }
}

#[test]
fn a_new_bot_is_not_in_the_rooms_of_a_deleted_one_with_its_id() {
    let rig = with_room(json!({"default_host": "a"}));
    say(&rig, "user", "@a old");
    // Cut short after the commit: the rooms still list the bot.
    registry::move_to_trash(&home(rig.tmp.path()), "a").unwrap();
    assert_eq!(rig.ok("room.show", json!({"id": "r"}))["room"]["members"], json!(["a", "b", "c"]));
    rig.ok("bot.create", json!({"id": "a"}));
    let room = &rig.ok("room.show", json!({"id": "r"}))["room"];
    assert_eq!(room["members"], json!(["b", "c"]));
    assert!(room["default_host"].is_null());
    assert!(queued(&rig, "a").is_empty());
}

#[test]
fn rooms_work_over_ipc() {
    let mut rig = with_room(json!({"default_host": "c"}));
    let service = Arc::new(rig.service.take().unwrap());
    let home = home(rig.tmp.path());
    let stop = Arc::new(AtomicBool::new(false));
    let server = {
        let stop = stop.clone();
        thread::spawn(move || ipc::serve_service(service, stop))
    };
    let deadline = Instant::now() + Duration::from_secs(10);
    while !ipc::daemon_running(&home) {
        assert!(Instant::now() < deadline, "the daemon answers");
        thread::sleep(Duration::from_millis(10));
    }
    let call = |op: &str, params: Value| ipc::call(&home, &request(op, params)).unwrap();
    let sent = call("room.send", json!({"room": "r", "text": "anyone?"}));
    assert_eq!(sent.body["message"]["to_default_host"], true);
    assert_eq!(sent.body["routed"][0]["bot"], "c");
    let history = call("room.history", json!({"room": "r"}));
    assert_eq!(history.body["messages"][0]["text"], "anyone?");
    let missing = call("room.show", json!({"id": "zed"}));
    assert_eq!((missing.ok, missing.code.as_deref()), (false, Some("not_found")));
    stop.store(true, Ordering::Relaxed);
    server.join().unwrap().unwrap();
}
