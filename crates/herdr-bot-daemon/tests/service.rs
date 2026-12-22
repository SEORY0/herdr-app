//! The service against a core in memory: delivery rules, retries, recovery.

use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, mpsc};
use std::thread;
use std::time::{Duration, Instant};

use herdr_bot_daemon::core::memory::MemoryCore;
use herdr_bot_daemon::core::{
    BOT_LABEL, CoreClient, CoreError, CoreInfo, Launch, SEEN_LABEL, Status, Terminal,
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
        assert_eq!(launch.argv, ["codex", "--no-daemon"]);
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

/// Holds a send until told, like hc while a person is typing.
struct SlowCore {
    inner: Arc<MemoryCore>,
    entered: mpsc::Sender<()>,
    release: std::sync::Mutex<mpsc::Receiver<()>>,
}

impl CoreClient for SlowCore {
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
