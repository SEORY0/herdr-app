//! What goes on while nobody looks: how far a bot may go, coming back after a
//! reboot, the look at everything, and keeping the machine awake.

mod common;

use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use common::Rig;
use herdr_bot_daemon::core::{CoreEvent, Seen, Status};
use herdr_bot_daemon::Service;
use serde_json::{Value, json};

const HOUR: u64 = 3_600_000;

fn argv(rig: &Rig, address: &str) -> String {
    rig.core.state().terminals[address].launch.argv.join(" ")
}

fn flush(rig: &Rig, bot: &str) -> Value {
    json!(rig.service().flush_bot(bot, false).unwrap().outcome)
}

/// A subagent "Logs" that has its job, and its terminal.
fn under_way(rig: &Rig, bot: &str) -> (String, String) {
    let task = rig.ok("task.start", json!({"bot": bot, "text": "Read the logs", "title": "Logs"}))["task"]["id"].as_str().unwrap().to_owned();
    rig.service().tend(&task).unwrap();
    let terminal = rig.ok("task.show", json!({"id": task}))["task"]["terminal"].as_str().unwrap().to_owned();
    rig.core.set_status(&terminal, Status::Idle);
    rig.service().tend(&task).unwrap();
    (task, terminal)
}

/// A folder to work in, apart from the bots' own.
fn place() -> tempfile::TempDir {
    tempfile::tempdir().unwrap()
}

#[test]
fn a_bot_whose_program_a_reboot_took_starts_again_for_its_next_message() {
    let rig = Rig::new();
    let first = rig.bot("a", json!({}));
    rig.core.lose_program(&first);
    // Nobody wants anything of it.
    assert_eq!(flush(&rig, "a"), "empty");
    rig.ok("message.send", json!({"bot": "a", "text": "Good morning"}));
    assert_eq!(flush(&rig, "a"), "starting");
    let second = rig.ok("bot.status", json!({"id": "a"}))["terminal"]["address"].as_str().unwrap().to_owned();
    assert_ne!(first, second);
    assert!(!rig.core.state().terminals.contains_key(&first), "the empty shell is gone");
    assert!(argv(&rig, &second).starts_with("claude"));
    // Only once: the new one is still starting.
    assert_eq!(flush(&rig, "a"), "not_ready");
    rig.core.set_status(&second, Status::Idle);
    assert_eq!(flush(&rig, "a"), "delivered");
    assert_eq!(rig.core.received(&second), ["Good morning"]);

    // The same when the person starts it, without --restart.
    rig.core.lose_program(&second);
    assert_eq!(rig.ok("bot.start", json!({"id": "a"}))["started"], true);
    assert!(!rig.core.state().terminals.contains_key(&second));
}

#[test]
fn a_shell_that_is_the_bots_own_program_is_left_alone() {
    let rig = Rig::new();
    let shell = rig.bot("a", json!({"harness": "sh", "command": ["/bin/zsh", "-l"]}));
    rig.core.set_status(&shell, Status::Unknown);
    rig.ok("message.send", json!({"bot": "a", "text": "ls"}));
    assert_eq!(flush(&rig, "a"), "not_ready");
    assert!(rig.core.state().terminals.contains_key(&shell));
}

#[test]
fn a_routine_cut_off_by_a_reboot_fails_and_goes_on_at_its_next_time() {
    let rig = Rig::new();
    let first = rig.bot("a", json!({}));
    let made = rig.ok("routine.create", json!({"bot": "a", "prompt": "Sum up", "when": "every 1h", "retries": 0}));
    let id = made["routine"]["id"].clone();
    let tick = || {
        for run in rig.service().routine_tick() {
            rig.service().step_run(&run).unwrap();
        }
    };
    let last = || rig.ok("routine.show", json!({"id": id}))["runs"][0].clone();
    rig.advance(HOUR + 1_000);
    tick();
    rig.deliver("a", &first);
    tick();
    assert_eq!(last()["state"], "running");
    rig.core.lose_program(&first);
    tick();
    // The answer could still be on its way.
    assert_eq!(last()["state"], "running");
    rig.advance(60_000);
    tick();
    assert_eq!((&last()["state"], &last()["error"]), (&json!("failed"), &json!("the bot's program ended")));
    rig.advance(HOUR);
    tick();
    assert_eq!(last()["state"], "queued");
    assert_eq!(flush(&rig, "a"), "starting");
}

#[test]
fn only_the_person_says_how_far_a_bot_goes_and_where() {
    let rig = Rig::new();
    let work = place();
    let b = rig.bot("b", json!({}));
    let set = |params: Value| {
        let mut all = json!({"id": "a"});
        all.as_object_mut().unwrap().extend(params.as_object().unwrap().clone());
        rig.ask("bot.update", all)
    };
    rig.ok("bot.create", json!({"id": "a"}));
    for refused in [
        json!({"autonomy": "edits", "working_directory": work.path(), "caller": b}),
        json!({"command": ["claude", "--dangerously-skip-permissions"], "caller": b}),
    ] {
        assert_eq!(set(refused), Err("not_allowed".into()));
    }
    // Where the bots' settings are it could change them.
    for refused in [json!({}), json!({"working_directory": rig.home().root().join("a")}), json!({"working_directory": rig.home().root().parent()})] {
        let mut params = refused;
        params["autonomy"] = json!("edits");
        assert_eq!(set(params.clone()), Err("invalid".into()), "{params}");
    }
    assert_eq!(set(json!({"autonomy": "everything"})), Err("invalid".into()));
    let set_up = set(json!({"autonomy": "edits", "working_directory": work.path()})).unwrap();
    assert_eq!(set_up["bot"]["autonomy"], "edits");
    // Another bot may not send it elsewhere, but may ask it to be careful again.
    for refused in [json!({"working_directory": "/", "caller": b}), json!({"harness": "codex", "caller": b}), json!({"autonomy": "auto", "caller": b})] {
        assert_eq!(set(refused), Err("not_allowed".into()));
    }
    set(json!({"about": "Reads the logs", "color": "teal", "shape": "owl", "caller": b})).unwrap();
    let address = rig.start("a");
    assert!(argv(&rig, &address).starts_with("claude --permission-mode acceptEdits"));
    set(json!({"autonomy": "ask", "caller": b})).unwrap();
    // One that was edited by hand does not get further than this either.
    let file = rig.home().root().join("a/bot.json");
    let text = std::fs::read_to_string(&file).unwrap();
    let mut config: Value = serde_json::from_str(&text).unwrap();
    config["autonomy"] = json!("auto");
    config.as_object_mut().unwrap().remove("working_directory");
    std::fs::write(&file, config.to_string()).unwrap();
    assert!(rig.ask("bot.start", json!({"id": "a", "restart": true})).is_err());
}

#[test]
fn subagents_go_as_far_as_their_bot_and_only_where_it_works() {
    let rig = Rig::new();
    let (work, elsewhere) = (place(), place());
    std::fs::create_dir(work.path().join("sub")).unwrap();
    rig.bot("a", json!({"autonomy": "auto", "working_directory": work.path()}));
    let argv = |more: Value| {
        let mut all = json!({"bot": "a", "text": "Look"});
        all.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        let id = rig.ok("task.start", all)["task"]["id"].clone();
        let task = rig.ok("task.show", json!({"id": id}))["task"].clone();
        rig.ok("task.stop", json!({"id": id}));
        task["argv"].as_array().unwrap().iter().map(|arg| arg.as_str().unwrap()).collect::<Vec<_>>().join(" ")
    };
    assert_eq!(argv(json!({})), "claude --permission-mode auto");
    assert_eq!(argv(json!({"working_directory": work.path().join("sub")})), "claude --permission-mode auto");
    assert_eq!(argv(json!({"harness": "codex"})), "codex --no-daemon --approve-for-me");
    assert_eq!(argv(json!({"working_directory": elsewhere.path()})), "claude");
    assert_eq!(argv(json!({"working_directory": work.path().join("sub/../..")})), "claude");
    assert_eq!(argv(json!({"command": ["my-agent"]})), "my-agent");
}

#[test]
fn the_last_words_are_what_somebody_said() {
    let mut rig = Rig::new();
    let a = rig.bot("a", json!({"reflect_every": 1, "memory_updates": "auto"}));
    let last = |rig: &Rig, bot: &str| {
        let bots = rig.ok("bot.list", json!({}))["bots"].as_array().unwrap().clone();
        bots.into_iter().find(|b| b["id"] == bot).unwrap()["last"].clone()
    };
    assert_eq!(last(&rig, "a"), Value::Null);
    rig.ok("message.send", json!({"bot": "a", "text": "## How is\n**CI**?"}));
    assert_eq!((&last(&rig, "a")["from"], &last(&rig, "a")["text"]), (&json!("user"), &json!("How is CI?")));
    rig.deliver("a", &a);
    rig.ok("bot.reply", json!({"bot": "a", "text": format!("Red. {}", "긴 ".repeat(200))}));
    let said = last(&rig, "a");
    assert!(said["text"].as_str().unwrap().starts_with("Red. 긴 긴") && said["text"].as_str().unwrap().ends_with('…'), "{said}");
    // What it answers to the question what is worth remembering is not for lists.
    assert!(rig.deliver("a", &a).contains("remember"));
    rig.ok("bot.reply", json!({"bot": "a", "text": "Nothing to keep."}));
    assert_eq!(last(&rig, "a"), said);
    rig.restart();
    assert_eq!(last(&rig, "a"), said);
    rig.bot("b", json!({}));
    rig.ok("dm", json!({"from": "a", "to": "b", "text": "Can you look?"}));
    for bot in ["a", "b"] {
        assert_eq!((&last(&rig, bot)["from"], &last(&rig, bot)["kind"]), (&json!("a"), &json!("dm")));
    }
    rig.ok("bot.reply", json!({"bot": "a", "text": "API Error: 529", "failed": true}));
    assert_eq!(last(&rig, "a")["failed"], true);
}

#[test]
fn one_look_shows_what_there_is_and_what_waits_for_the_person() {
    let rig = Rig::new();
    let a = rig.bot("a", json!({"about": "Watches CI"}));
    let empty = rig.ok("overview", json!({}));
    assert_eq!((&empty["waiting"], &empty["tasks"], &empty["problems"]), (&json!([]), &json!([]), &json!([])));
    assert_eq!(empty["bots"][0]["about"], "Watches CI");
    assert_eq!(empty["settings"]["keep_awake"], "off");

    rig.ok("memory.propose", json!({"bot": "a", "add": "CI runs on every push", "summary": "How CI runs"}));
    rig.advance(1_000);
    rig.ok("routine.propose", json!({"bot": "a", "prompt": "Look at CI", "when": "daily 09:00", "name": "CI", "caller": a}));
    rig.advance(1_000);
    let (task, terminal) = under_way(&rig, "a");
    rig.core.set_status(&terminal, Status::Blocked);
    rig.service().tend(&task).unwrap();
    let look = rig.ok("overview", json!({}));
    let waiting: Vec<_> = look["waiting"].as_array().unwrap().iter().map(|w| (w["kind"].as_str().unwrap(), w["title"].as_str().unwrap(), w["text"].as_str().unwrap())).collect();
    assert_eq!(waiting, [("change", "memory", "How CI runs"), ("routine", "CI", "Look at CI"), ("task", "Logs", "")]);
    assert_eq!((&look["waiting"][2]["terminal"], look["tasks"].as_array().unwrap().len()), (&json!(terminal), 1));
    assert_eq!(look["routines"][0]["state"], "proposed");

    // A file broken by hand hides nothing else.
    rig.write(".state/settings.json", "{");
    let look = rig.ok("overview", json!({}));
    assert_eq!((&look["settings"], &look["problems"][0]["id"]), (&Value::Null, &json!("settings")));
    assert_eq!(look["bots"].as_array().unwrap().len(), 1);
}

#[test]
fn activity_tells_what_was_done_the_latest_first() {
    let rig = Rig::new();
    let a = rig.bot("a", json!({"memory_updates": "auto"}));
    rig.bot("b", json!({}));
    let all = |params: Value| rig.ok("activity", params);
    assert_eq!(all(json!({})), json!({"activity": [], "done": 0, "failed": 0, "more": false}));

    let made = rig.ok("routine.create", json!({"bot": "a", "prompt": "Sum up", "when": "every 1h", "name": "Hourly"}));
    let id = made["routine"]["id"].clone();
    let tick = || {
        for run in rig.service().routine_tick() {
            rig.service().step_run(&run).unwrap();
        }
    };
    rig.ok("routine.run", json!({"id": id}));
    tick();
    rig.deliver("a", &a);
    rig.ok("bot.reply", json!({"bot": "a", "text": "All **green**.\nNothing else."}));
    tick();
    rig.advance(1_000);
    let since = all(json!({}))["activity"][0]["at"].clone();
    rig.ok("memory.propose", json!({"bot": "a", "add": "Green is good", "summary": "What green means"}));
    // The person's own edits are no news to them.
    rig.ok("memory.write", json!({"bot": "b", "text": "Mine"}));
    rig.advance(1_000);
    let (task, _) = under_way(&rig, "b");
    rig.ok("bot.reply", json!({"bot": task, "text": "Two errors."}));
    let stopped = rig.ok("task.start", json!({"bot": "b", "text": "Never mind"}))["task"]["id"].clone();
    rig.ok("task.stop", json!({"id": stopped}));

    let look = all(json!({}));
    let told: Vec<_> = look["activity"].as_array().unwrap().iter().map(|i| [&i["kind"], &i["bot"], &i["title"], &i["text"]].map(|v| v.as_str().unwrap().to_owned())).collect();
    assert_eq!(told, [
        ["task", "b", "Logs", "Two errors."],
        ["change", "a", "memory", "What green means"],
        ["run", "a", "Hourly", "All green. Nothing else."],
    ]);
    assert_eq!((&look["done"], &look["failed"], &look["more"]), (&json!(2), &json!(0), &json!(false)));
    let cut = all(json!({"limit": 1}));
    assert_eq!((cut["activity"].as_array().unwrap().len(), &cut["done"], &cut["more"]), (1, &json!(2), &json!(true)));
    assert_eq!(all(json!({"bot": "b"}))["activity"].as_array().unwrap().len(), 1);
    assert_eq!(all(json!({"bot": "a", "since": since}))["activity"].as_array().unwrap().len(), 2);
    assert_eq!(rig.ask("activity", json!({"bot": "nobody"})), Err("not_found".into()));
    assert_eq!(rig.ask("activity", json!({"since": "yesterday"})), Err("invalid".into()));
}

/// What a window is told when it asks: of whom, and in what words.
fn told(rig: &Rig) -> Vec<(String, String)> {
    let notices = rig.ok("routine.notices", json!({}))["notices"].as_array().unwrap().clone();
    let asks = notices.iter().filter(|n| n["kind"] == "asks");
    asks.map(|n| (n["name"].as_str().unwrap().to_owned(), n["text"].as_str().unwrap().split('.').next().unwrap().to_owned())).collect()
}

/// Core says how a terminal of a bot (`herdr.bot`) or subagent (`herdr.task`) is.
fn say(rig: &Rig, address: &str, label: &str, id: &str, status: Status) {
    rig.service().on_event(CoreEvent::Started(Seen { address: address.into(), status, labels: [(label.to_owned(), id.to_owned())].into() }));
}

#[test]
fn a_question_in_a_terminal_is_told_once_each_time() {
    let rig = Rig::new();
    let a = rig.bot("a", json!({"name": "Ada"}));
    let asks = ("Ada".to_owned(), "It asks something in its terminal, and waits for you".to_owned());
    let blocked = |status| say(&rig, &a, "herdr.bot", "a", status);
    blocked(Status::Blocked);
    assert_eq!(told(&rig), [], "its harness may answer by itself");
    rig.advance(10_000);
    assert_eq!(told(&rig), std::slice::from_ref(&asks));
    rig.advance(HOUR);
    assert_eq!(told(&rig), [], "said once");
    // Core goes away and comes back: the same question still.
    rig.service().on_event(CoreEvent::Snapshot(vec![]));
    assert_eq!(told(&rig), []);
    blocked(Status::Blocked);
    rig.advance(HOUR);
    assert_eq!(told(&rig), []);
    // Answered, and another one later.
    blocked(Status::Working);
    assert_eq!(told(&rig), []);
    blocked(Status::Error);
    assert_eq!(told(&rig), []);
    rig.advance(10_000);
    assert_eq!(told(&rig), [asks]);

    // Not of a terminal on another machine, nor of somebody else's bot.
    say(&rig, "mbp/t1", "herdr.bot", "a", Status::Blocked);
    say(&rig, "t80", "herdr.bot", "zoe", Status::Blocked);
    say(&rig, "t81", "job", "a", Status::Blocked);
    assert_eq!(told(&rig), []);
    rig.advance(HOUR);
    assert_eq!(told(&rig), []);
}

#[test]
fn a_program_that_says_nothing_while_messages_wait_is_told_too() {
    let rig = Rig::new();
    let a = rig.bot("a", json!({"name": "Ada"}));
    rig.bot("own", json!({"harness": "mine", "command": ["my-agent"]}));
    let silent = || say(&rig, &a, "herdr.bot", "a", Status::Unknown);
    silent();
    say(&rig, "t82", "herdr.bot", "own", Status::Unknown);
    rig.ok("message.send", json!({"bot": "own", "text": "Hello"}));
    rig.advance(HOUR);
    assert_eq!(told(&rig), [], "nothing waits for it, and the other never says what it is at");
    rig.ok("message.send", json!({"bot": "a", "text": "Hello"}));
    assert_eq!(told(&rig), []);
    rig.advance(44_000);
    assert_eq!(told(&rig), [], "it may be starting");
    rig.advance(1_000);
    assert_eq!(told(&rig), [("Ada".to_owned(), "It has not begun".to_owned())]);
    // What it asked was how to go on, and it says so now: no news.
    say(&rig, &a, "herdr.bot", "a", Status::Blocked);
    rig.advance(HOUR);
    assert_eq!(told(&rig), []);

    // A subagent asks the same way.
    let task = rig.ok("task.start", json!({"bot": "a", "text": "Read the logs", "title": "Logs"}))["task"]["id"].as_str().unwrap().to_owned();
    say(&rig, "t83", "herdr.task", &task, Status::Unknown);
    assert_eq!(told(&rig), []);
    rig.advance(45_000);
    assert_eq!(told(&rig), [("Logs".to_owned(), "It has not begun".to_owned())]);
    // Over is over.
    rig.ok("task.stop", json!({"id": task}));
    say(&rig, "t83", "herdr.task", &task, Status::Blocked);
    rig.advance(HOUR);
    assert_eq!(told(&rig), []);
}

#[test]
fn a_question_is_told_by_the_system_while_no_window_asks() {
    let shown: Arc<std::sync::Mutex<Vec<String>>> = Arc::default();
    let mut rig = Rig::new();
    rig.service = None;
    let mut options = rig.options();
    let to = shown.clone();
    options.notify = Some(Box::new(move |title, _| {
        to.lock().unwrap().push(title.to_owned());
        Ok(())
    }));
    rig.service = Some(Arc::new(Service::open(&rig.home(), rig.core.clone(), options).unwrap()));
    let a = rig.bot("a", json!({"name": "Ada"}));
    // The loop follows core because there is a bot; no routine waits for an event.
    let stop = Arc::new(AtomicBool::new(false));
    let flusher = {
        let (service, stop) = (rig.service().clone(), stop.clone());
        thread::spawn(move || service.run_flusher(&stop))
    };
    let start = Instant::now();
    let until = |done: &dyn Fn() -> bool| {
        while !done() {
            assert!(start.elapsed() < Duration::from_secs(10));
            thread::sleep(Duration::from_millis(5));
        }
    };
    let labels = [("herdr.bot".to_owned(), "a".to_owned())].into();
    rig.core.state().events = vec![CoreEvent::Snapshot(vec![Seen { address: a, status: Status::Blocked, labels }])];
    until(&|| {
        rig.advance(1_000);
        !shown.lock().unwrap().is_empty()
    });
    thread::sleep(Duration::from_millis(50));
    assert_eq!(*shown.lock().unwrap(), ["Ada needs you (@a)"]);
    stop.store(true, Ordering::Relaxed);
    flusher.join().unwrap();
}

#[test]
fn the_machine_stays_awake_as_the_person_set_it() {
    let mut rig = Rig::new();
    let a = rig.bot("a", json!({}));
    assert_eq!(rig.ask("settings.update", json!({"keep_awake": "always", "caller": a})), Err("not_allowed".into()));
    assert_eq!(rig.ask("settings.update", json!({"keep_awake": "sometimes"})), Err("invalid".into()));
    let (held, asked) = (Arc::new(AtomicBool::new(false)), Arc::new(AtomicUsize::new(0)));
    let mut options = rig.options();
    options.awake = Some({
        let (held, asked) = (held.clone(), asked.clone());
        Box::new(move |on| {
            held.store(on, Ordering::Relaxed);
            asked.fetch_add(1, Ordering::Relaxed);
            Ok(())
        })
    });
    rig.service = None;
    rig.service = Some(Arc::new(Service::open(&rig.home(), rig.core.clone(), options).unwrap()));
    let stop = Arc::new(AtomicBool::new(false));
    let flusher = {
        let (service, stop) = (rig.service().clone(), stop.clone());
        thread::spawn(move || service.run_flusher(&stop))
    };
    // Two whole looks from now on.
    let after_a_look = || {
        let (from, start) = (asked.load(Ordering::Relaxed), Instant::now());
        while asked.load(Ordering::Relaxed) < from + 2 {
            assert!(start.elapsed() < Duration::from_secs(10));
            thread::sleep(Duration::from_millis(5));
        }
        held.load(Ordering::Relaxed)
    };
    rig.core.set_status(&a, Status::Working);
    assert!(!after_a_look(), "off to begin with");
    if cfg!(any(target_os = "macos", target_os = "linux")) {
        rig.ok("settings.update", json!({"keep_awake": "always"}));
        assert!(after_a_look());
        rig.core.set_status(&a, Status::Idle);
        rig.ok("settings.update", json!({"keep_awake": "working"}));
        assert!(!after_a_look());
        rig.core.set_status(&a, Status::Working);
        rig.advance(20_000);
        assert!(after_a_look());
        // Not at once when it is done, for the next thing to begin.
        rig.core.set_status(&a, Status::Idle);
        rig.advance(20_000);
        assert!(after_a_look());
        rig.advance(90_000);
        assert!(!after_a_look());
        rig.ok("settings.update", json!({"keep_awake": "always"}));
        assert!(after_a_look());
    }
    stop.store(true, Ordering::Relaxed);
    flusher.join().unwrap();
    assert!(!held.load(Ordering::Relaxed), "it lets go at its end");
}
