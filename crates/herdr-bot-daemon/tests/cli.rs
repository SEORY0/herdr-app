//! The `nightherd-botd` program, with and without a daemon, and never with a real hc.

use std::io::Write;
use std::path::Path;
use std::process::{Child, Command, Output, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use herdr_bot_daemon::BotHome;
use herdr_bot_daemon::ipc;
use serde_json::{Value, json};

fn bin(home: &Path) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_nightherd-botd"));
    command
        .env("HERDR_BOT_HOME", home)
        .env("HERDR_BOT_HC", home.join("no-hc-here"))
        .current_dir(home);
    command
}

fn run(home: &Path, args: &[&str]) -> Output {
    bin(home).args(args).output().unwrap()
}

/// The JSON a command prints, checked against its exit code.
fn json(home: &Path, args: &[&str]) -> Value {
    let output = bin(home).arg("--json").args(args).output().unwrap();
    let value: Value = serde_json::from_slice(&output.stdout).unwrap_or_else(|e| {
        panic!("{args:?}: {e}: {output:?}");
    });
    assert_eq!(value["ok"], output.status.success(), "{args:?}: {value}");
    value
}

fn text(home: &Path, args: &[&str]) -> String {
    let output = run(home, args);
    assert!(output.status.success(), "{args:?}: {output:?}");
    String::from_utf8(output.stdout).unwrap()
}

/// `nightherd-botd serve`, killed when the test ends.
struct Daemon(Child);

impl Daemon {
    fn start(home: &Path) -> Self {
        let child = bin(home).arg("serve").stderr(Stdio::null()).spawn().unwrap();
        let daemon = Self(child);
        let start = Instant::now();
        while !ipc::daemon_running(&BotHome::at(home).unwrap()) {
            assert!(start.elapsed() < Duration::from_secs(10), "daemon did not start");
            thread::sleep(Duration::from_millis(20));
        }
        daemon
    }
}

impl Drop for Daemon {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

#[test]
fn version_and_help_print() {
    let tmp = tempfile::tempdir().unwrap();
    assert!(text(tmp.path(), &["version"]).starts_with("nightherd-botd "));
    assert!(json(tmp.path(), &["version"])["version"].is_string());
    let help = text(tmp.path(), &["--help"]);
    for word in ["serve", "status", "core ensure", "bot create", "send", "dm", "queue flush", "history", "room send"] {
        assert!(help.contains(word), "{word}");
    }
    assert_eq!(text(tmp.path(), &["bot", "create", "--help"]), help);
}

#[test]
fn memory_and_skills_from_the_command_line() {
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path();
    text(home, &["bot", "create", "ada", "--memory-updates", "auto", "--reflect-every", "5"]);
    assert_eq!(json(home, &["bot", "show", "ada"])["bot"]["reflect_every"], 5);
    assert!(text(home, &["bot", "context", "ada"]).starts_with("nothing"));
    text(home, &["soul", "write", "ada", "You are Ada."]);
    text(home, &["memory", "propose", "ada", "--add", "--summary", "--summary=why"]);
    assert_eq!(json(home, &["memory", "show", "ada"])["text"], "- --summary\n");
    let skill = "---\nname: diff\ndescription: Read a diff\n---\nLook.\n";
    let mut child = bin(home).args(["skill", "propose", "ada", "diff", "-"]).stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().unwrap();
    child.stdin.take().unwrap().write_all(skill.as_bytes()).unwrap();
    let output = child.wait_with_output().unwrap();
    let line = String::from_utf8(output.stdout).unwrap();
    assert!(line.contains("\tpending\tskill:diff\tby ada"), "{line}");
    let id = line.split('\t').next().unwrap();
    assert!(text(home, &["change", "show", "ada", id]).contains("Before:\n(no file)"));
    assert!(text(home, &["change", "list", "ada", "--pending"]).starts_with(id));
    text(home, &["change", "approve", "ada", id]);
    assert_eq!(text(home, &["skill", "list", "ada"]), "diff\tRead a diff\n");
    assert!(text(home, &["skill", "show", "ada", "diff"]).contains("Look."));
    assert!(text(home, &["bot", "context", "ada"]).contains("You are Ada."));
    text(home, &["change", "undo", "ada", "memory"]);
    assert_eq!(text(home, &["memory", "show", "ada"]), "(empty)\n");
    assert_eq!(json(home, &["memory", "propose", "ada", "password: hunter2hunter2"])["code"], "refused");
    for wrong in [&["memory", "write", "ada"][..], &["skill", "write", "ada", "x"], &["change", "undo", "ada"], &["soul"], &["skill", "eat", "ada"]] {
        assert_eq!(run(home, wrong).status.code(), Some(2), "{wrong:?}");
    }
}

/// What the daemon's tools answer a bot, one after the other: the text, and whether it is an error.
fn tools(home: &Path, bot: &str, calls: &[(&str, Value)]) -> Vec<(String, bool)> {
    let mut mcp = bin(home).args(["mcp", bot]).stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().unwrap();
    let mut input = mcp.stdin.take().unwrap();
    for (id, (name, arguments)) in calls.iter().enumerate() {
        let params = json!({"name": name, "arguments": arguments});
        writeln!(input, "{}", json!({"jsonrpc": "2.0", "id": id, "method": "tools/call", "params": params})).unwrap();
    }
    drop(input);
    let output = String::from_utf8(mcp.wait_with_output().unwrap().stdout).unwrap();
    let answers = output.lines().map(|line| serde_json::from_str::<Value>(line).unwrap()["result"].clone());
    answers.map(|result| (result["content"][0]["text"].as_str().unwrap().to_owned(), result["isError"] == true)).collect()
}

#[test]
fn the_library_from_the_command_line_and_over_mcp() {
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path();
    let list = text(home, &["library", "list"]);
    assert!(list.contains("pstack\t56 skills\tLauren Tan (poteto) (MIT)\t") && list.lines().count() == 3, "{list}");
    let shown = text(home, &["library", "show", "pstack"]);
    assert!(shown.contains("license: MIT\n") && shown.contains("\ninterrogate\t"), "{shown}");
    assert!(text(home, &["library", "show", "pstack", "--file", "LICENSE"]).contains("Lauren Tan"));
    assert!(text(home, &["library", "show", "grok-build", "goal"]).contains("# Goal"));
    assert_eq!(json(home, &["library", "show", "nope"])["code"], "not_found");
    for wrong in [&["library"][..], &["library", "show"], &["library", "show", "pstack", "how", "why"], &["library", "eat"]] {
        assert_eq!(run(home, wrong).status.code(), Some(2), "{wrong:?}");
    }

    text(home, &["bot", "create", "ada", "--packs", "pstack, everyday"]);
    assert_eq!(json(home, &["bot", "show", "ada"])["bot"]["packs"], json!(["pstack", "everyday"]));
    let skills = text(home, &["skill", "list", "ada"]);
    assert!(skills.contains("(from everyday)\n") && skills.contains("(from pstack, only when asked for)\n"), "{skills}");
    let lead = text(home, &["skill", "show", "ada", "poteto-mode"]);
    assert!(lead.starts_with("# Reading pstack") && lead.contains("# Poteto mode") && lead.contains("Files beside it:\n"), "{lead}");
    assert!(text(home, &["skill", "show", "ada", "poteto-mode", "--file", "playbooks/babysit.md"]).starts_with("### Babysit"));
    text(home, &["bot", "update", "ada", "--packs", ""]);
    assert_eq!(text(home, &["skill", "list", "ada"]), "no skills\n");
    text(home, &["bot", "update", "ada", "--packs=pstack"]);

    assert!(text(home, &["settings", "set", "coding-packs", "pstack", "grok-build"]).contains("\ncoding-packs: pstack, grok-build\n"));
    assert_eq!(json(home, &["settings", "set", "coding-packs", "everyday"])["code"], "invalid");
    assert!(text(home, &["settings", "set", "coding-packs", "none"]).contains("\ncoding-packs: none\n"));

    let instructions = "# Notes\n\nOne line for each change.\n---\nNo names.";
    let said = tools(home, "ada", &[
        ("read_skill", json!({"name": "poteto-mode"})),
        ("read_skill", json!({"name": "poteto-mode", "file": "playbooks/babysit.md"})),
        ("read_skill", json!({"name": "poteto-mode", "file": "nope.md"})),
        ("propose_skill", json!({"name": "notes", "description": "Write \"release\"\nnotes: short", "instructions": instructions, "why": "Asked for twice"})),
        ("propose_skill", json!({"name": "Not So", "description": "x", "instructions": "y"})),
    ]);
    assert_eq!(said.iter().map(|(_, failed)| *failed).collect::<Vec<_>>(), [false, false, true, false, true], "{said:?}");
    assert!(said[0].0.starts_with("# Reading pstack"), "{}", said[0].0);
    let files = said[0].0.rsplit_once("which you get with `file`: ").unwrap().1;
    assert!(files.contains("playbooks/babysit.md, ") && files.contains("scripts/worktree-audit.sh"), "{files}");
    assert!(said[1].0.starts_with("### Babysit") && !said[1].0.contains("Files beside it"), "{}", said[1].0);
    let change = text(home, &["change", "list", "ada", "--pending"]);
    assert!(change.contains("\tpending\tskill:notes\tby ada") && change.lines().count() == 1, "{change}");
    text(home, &["change", "approve", "ada", change.split('\t').next().unwrap()]);
    assert!(text(home, &["skill", "list", "ada"]).starts_with("notes\tWrite \"release\" notes: short\n"));
    assert!(text(home, &["skill", "show", "ada", "notes"]).ends_with(&format!("---\n\n{instructions}\n")));
}

#[test]
fn subagents_from_the_command_line_and_over_mcp() {
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path();
    text(home, &["bot", "create", "ada"]);
    let started = json(home, &["task", "start", "Look here", "--bot", "ada", "--client-id", "k", "--", "agent", "-x"]);
    let id = started["task"]["id"].as_str().unwrap().to_owned();
    assert_eq!(started["task"]["argv"], json!(["agent", "-x"]));
    assert_eq!(json(home, &["task", "start", "Look here", "--bot=ada", "--client-id", "k"])["duplicate"], true);
    assert!(text(home, &["task", "list"]).contains("starting\tLook here"));
    assert_eq!(json(home, &["task", "stop", &id])["task"]["state"], "stopped");
    assert_eq!(text(home, &["task", "list"]), "no subagents\n");
    assert_eq!(json(home, &["task", "list", "--all"])["tasks"].as_array().unwrap().len(), 1);

    let mut mcp = bin(home).args(["mcp", "ada"]).stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().unwrap();
    let mut input = mcp.stdin.take().unwrap();
    for message in [
        json!({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-06-18"}}),
        json!({"jsonrpc": "2.0", "method": "notifications/initialized"}),
        json!({"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "task", "arguments": {"prompt": "Dig", "description": "Digging"}}}),
    ] {
        writeln!(input, "{message}").unwrap();
    }
    drop(input);
    let output = String::from_utf8(mcp.wait_with_output().unwrap().stdout).unwrap();
    let answers: Vec<Value> = output.lines().map(|line| serde_json::from_str(line).unwrap()).collect();
    assert_eq!(answers.iter().map(|a| &a["id"]).collect::<Vec<_>>(), [1, 2]);
    assert_eq!(answers[1]["result"]["isError"], false, "{output}");
    assert!(text(home, &["task", "list"]).contains("starting\tDigging"));
    // As the window writes it: a text that looks like an option is none.
    assert!(json(home, &["task", "start", "--bot", "ada", " --look"])["task"]["text"].as_str().unwrap().contains("--look"));
}

#[test]
fn wrong_usage_exits_2_and_failures_exit_1() {
    let tmp = tempfile::tempdir().unwrap();
    for args in [
        &["dance"][..],
        &["bot"],
        &["bot", "dance"],
        &["bot", "create"],
        &["bot", "show", "a", "b"],
        &["bot", "create", "a", "--nope"],
        &["bot", "create", "a", "--label", "x"],
        &["send", "a"],
        &["send", "a", "hi", "--from", "b"],
        &["dm", "a", "hi"],
        &["history", "a", "--limit", "x"],
        &["send", "a", "hi", "--hop", "1"],
        &["room"],
        &["room", "dance"],
        &["room", "create"],
        &["room", "join", "r"],
        &["room", "send", "r"],
        &["room", "send", "r", "hi", "--hop", "x"],
        &["room", "send", "r", "hi", "--now"],
        &["room", "update", "r", "--member", "a"],
    ] {
        let output = run(tmp.path(), args);
        assert_eq!(output.status.code(), Some(2), "{args:?}: {output:?}");
        assert!(output.stdout.is_empty());
        assert_eq!(json(tmp.path(), args)["code"], "usage", "{args:?}");
    }
    let output = run(tmp.path(), &["bot", "show", "nobody"]);
    assert_eq!(output.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&output.stderr).contains("no bot \"nobody\""));
    assert_eq!(json(tmp.path(), &["bot", "show", "nobody"])["code"], "not_found");
    assert_eq!(json(tmp.path(), &["status"])["code"], "not_running");
}

/// The same commands give the same answers whoever runs them.
fn drive(home: &Path) {
    let created = json(home, &[
        "bot", "create", "ada", "--name", "Ada", "--model", "opus", "--cwd", "work", "--label", "team=x",
    ]);
    let bot = &created["bot"];
    assert_eq!((&bot["id"], &bot["name"]), (&json!("ada"), &json!("Ada")));
    // Relative to where the command ran. macOS names its temp folder twice.
    let cwd = Path::new(bot["working_directory"].as_str().unwrap());
    assert!(cwd.is_absolute() && cwd.ends_with("work"), "{cwd:?}");
    for file in ["bot.json", "SOUL.md", "MEMORY.md", "skills"] {
        assert!(home.join("ada").join(file).exists(), "{file}");
    }
    let custom = json(home, &["bot", "create", "bob", "--harness", "mine", "--", "my-agent", "--json"]);
    assert_eq!(custom["bot"]["command"], json!(["my-agent", "--json"]));
    let updated = json(home, &["bot", "update", "ada", "--model", "", "--label", "team="]);
    assert!(updated["bot"].get("model").is_none() && updated["bot"].get("labels").is_none());
    assert_eq!(json(home, &["bot", "show", "ada"])["bot"]["name"], "Ada");

    let first = json(home, &["send", "ada", "hello", "--client-id", "k1"]);
    assert_eq!((&first["duplicate"], &first["message"]["state"]), (&json!(false), &json!("queued")));
    let again = json(home, &["send", "ada", "hello", "--client-id", "k1"]);
    assert_eq!(again["duplicate"], true);
    assert_eq!(again["message"]["message_id"], first["message"]["message_id"]);
    let dm = json(home, &["dm", "ada", "--from", "bob", "--", "--dashes"]);
    assert_eq!(dm["message"]["text"], "--dashes");

    let queue = json(home, &["queue", "list", "--bot", "ada"]);
    assert_eq!(queue["messages"].as_array().unwrap().len(), 2);
    let flushed = json(home, &["queue", "flush", "--bot", "ada"]);
    // The daemon's own loop may be looking at the same moment.
    let outcome = flushed["results"][0]["outcome"].as_str().unwrap();
    assert!(["core_unavailable", "busy"].contains(&outcome), "{flushed}");
    let history = json(home, &["history", "ada"]);
    assert_eq!(history["entries"].as_array().unwrap().len(), 2);
    assert_eq!(history["entries"][0]["event"], "queued");
    assert_eq!(json(home, &["history", "bob"])["entries"][0]["event"], "sent");
    assert_eq!(json(home, &["core", "status"])["core"]["state"], "unavailable");
    assert_eq!(json(home, &["bot", "start", "ada"])["code"], "core_unavailable");

    assert!(text(home, &["bot", "list"]).contains("ada\tAda\tclaude\t2 queued"));
    assert!(text(home, &["queue", "list"]).contains("hello"));
    assert!(text(home, &["history", "ada"]).contains("user -> ada: hello"));

    drive_answers(home);
    drive_choices(home);
    drive_rooms(home);
    assert_eq!(json(home, &["bot", "delete", "bob"])["deleted"], "bob");
    let bots = json(home, &["bot", "list"]);
    assert_eq!(bots["bots"].as_array().unwrap().len(), 1);
}

/// As the harnesses run it at the end of a turn.
fn drive_answers(home: &Path) {
    let quiet = |output: Output| {
        assert!(output.status.success() && output.stdout.is_empty(), "{output:?}");
        String::from_utf8(output.stderr).unwrap()
    };
    let codex = r#"{"type":"agent-turn-complete","turn-id":"7","last-assistant-message":"From codex"}"#;
    for _ in 0..2 {
        assert_eq!(quiet(run(home, &["hook", "codex", "ada", codex])), "");
    }
    let mut claude = bin(home);
    let mut claude = claude.args(["hook", "claude", "ada"]).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().unwrap();
    let input = json!({"hook_event_name": "Stop", "last_assistant_message": "From **claude**\n한글"}).to_string();
    claude.stdin.take().unwrap().write_all(input.as_bytes()).unwrap();
    assert_eq!(quiet(claude.wait_with_output().unwrap()), "");
    text(home, &["reply", "ada", "--", "--by hand"]);
    let history = json(home, &["history", "ada"]);
    let entries = history["entries"].as_array().unwrap().iter();
    let said: Vec<_> = entries.filter(|e| e["event"] == "replied").map(|e| &e["message"]["text"]).collect();
    assert_eq!(said, ["From codex", "From **claude**\n한글", "--by hand"]);
    assert!(text(home, &["history", "ada"]).contains("ada -> user: From codex"));
    // A harness must not fail over it.
    assert!(quiet(run(home, &["hook", "codex", "gone", codex])).contains("not recorded"));
    assert!(quiet(run(home, &["hook", "codex", "ada", "oops"])).contains("not JSON"));
}

/// As a bot asks, in one way or another, and the person answers. For bob, whose queue nobody looks at.
fn drive_choices(home: &Path) {
    let asked = |id: &str| json(home, &["choice", "list", "--bot", "bob"])["choices"].as_array().unwrap().iter().any(|asked| asked["id"] == id);
    let id = text(home, &["choice", "ask", "bob", "Which name?", "--option", "Noa", "--option=Night Owl"]);
    let id = id.trim();
    let list = text(home, &["choice", "list"]);
    assert_eq!(list, format!("{id}\tbob\tWhich name?\n  A. Noa\n  B. Night Owl\n"));
    assert!(text(home, &["overview"]).contains("choice\tbob\tWhich name?"));
    assert_eq!(json(home, &["choice", "answer", id, "C"])["code"], "invalid");
    assert!(text(home, &["choice", "answer", id, "b"]).contains(" to bob queued"));
    assert!(text(home, &["choice", "answer", id, "B"]).contains("(sent before)"));
    assert!(text(home, &["history", "bob"]).contains("user -> bob: Night Owl"));

    let options = json!([{"label": "Red", "description": "loud"}, {"label": "Blue"}]);
    let given = json!({"question": "Which colors?", "options": options, "several": true});
    let (shown, failed) = tools(home, "bob", &[("ask_person", given)]).remove(0);
    assert!(!failed && shown.contains("end your turn"), "{shown}");
    let list = text(home, &["choice", "list", "--bot=bob"]);
    assert!(list.contains("(more than one can be picked)\n  A. Red: loud\n  B. Blue\n"), "{list}");
    let id = list.split('\t').next().unwrap();
    text(home, &["choice", "answer", id, "a", "b"]);
    assert!(tools(home, "bob", &[("ask_person", json!({"question": "Which?", "options": ["one"]}))])[0].1);

    // claude's own way to ask. What it prints keeps that out of the terminal; nothing leaves it there.
    let claude = |bot: &str, options: Value| {
        let mut hook = bin(home).args(["hook", "claude", bot]).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().unwrap();
        let questions = json!([{"question": "Go on?", "header": "Go", "options": options, "multiSelect": false}]);
        let input = json!({"hook_event_name": "PreToolUse", "tool_name": "AskUserQuestion", "tool_use_id": "toolu_1", "tool_input": {"questions": questions}});
        hook.stdin.take().unwrap().write_all(input.to_string().as_bytes()).unwrap();
        let output = hook.wait_with_output().unwrap();
        assert!(output.status.success(), "{output:?}");
        (String::from_utf8(output.stdout).unwrap(), String::from_utf8(output.stderr).unwrap())
    };
    for _ in 0..2 {
        let (said, _) = claude("bob", json!([{"label": "Yes", "description": "now"}, {"label": "No", "description": ""}]));
        let said = serde_json::from_str::<Value>(&said).unwrap()["hookSpecificOutput"].clone();
        assert_eq!((&said["hookEventName"], &said["permissionDecision"]), (&json!("PreToolUse"), &json!("deny")));
        assert!(said["permissionDecisionReason"].as_str().unwrap().contains("reaches you as a message"), "{said}");
    }
    assert!(asked("claude-toolu_1"));
    text(home, &["choice", "skip", "claude-toolu_1", "--bot", "bob"]);
    assert!(!asked("claude-toolu_1") && text(home, &["choice", "list"]).starts_with("nothing"));
    for (bot, options) in [("bob", json!([{"label": "Yes"}])), ("gone", json!([{"label": "Yes"}, {"label": "No"}]))] {
        let (said, complaint) = claude(bot, options);
        assert!(said.is_empty() && complaint.contains("not recorded"), "{said}{complaint}");
    }
    for wrong in [&["choice"][..], &["choice", "ask", "bob"], &["choice", "answer", "x"], &["choice", "answer", "x", "yes"], &["choice", "eat"]] {
        assert_eq!(run(home, wrong).status.code(), Some(2), "{wrong:?}");
    }
}

/// Leaves ada's queue as it was: what the room queued is taken back.
fn drive_rooms(home: &Path) {
    text(home, &["bot", "create", "cy"]);
    let created = json(home, &[
        "room", "create", "design", "--name", "Design", "--member", "ada,bob", "--member", "cy",
        "--default-host", "bob", "--max-hops", "2", "--max-replies", "9",
    ]);
    let room = &created["room"];
    assert_eq!(room["members"], json!(["ada", "bob", "cy"]));
    assert_eq!((&room["default_host"], &room["max_hops"]), (&json!("bob"), &json!(2)));
    assert_eq!(room["max_replies_per_turn"], 9);
    let updated = json(home, &["room", "update", "design", "--default-host", "", "--max-replies", "4"]);
    assert!(updated["room"].get("default_host").is_none());
    assert_eq!(json(home, &["room", "leave", "design", "cy"])["room"]["members"], json!(["ada", "bob"]));
    json(home, &["room", "add-member", "design", "cy"]);
    json(home, &["room", "remove-member", "design", "cy"]);
    assert_eq!(json(home, &["room", "join", "design", "nobody"])["code"], "not_found");

    let first = json(home, &["room", "send", "design", "@bob hi", "--client-id", "k"]);
    assert_eq!(first["routed"][0]["bot"], "bob");
    let turn = first["message"]["turn_id"].as_str().unwrap();
    assert_eq!(json(home, &["room", "send", "design", "@bob hi", "--client-id", "k"])["duplicate"], true);
    let reply = json(home, &[
        "room", "send", "design", "--from", "bob", "--hop", "1", "--turn-id", turn, "--", "@ada @zed over to you",
    ]);
    assert_eq!((&reply["message"]["hop"], &reply["message"]["turn_id"]), (&json!(1), &json!(turn)));
    let blocked = json(home, &["room", "send", "design", "@bob", "--from", "ada", "--hop", "2"]);
    assert_eq!(blocked["blocked"][0]["reason"], "hop_limit");
    assert_eq!(json(home, &["room", "send", "design", "hi", "--from", "cy"])["code"], "invalid");
    let said = text(home, &["room", "send", "design", "@zed?"]);
    assert!(said.contains("to nobody") && said.contains("@zed is not a member"), "{said}");

    let history = json(home, &["room", "history", "design", "--limit", "3"]);
    assert_eq!(history["messages"].as_array().unwrap().len(), 3);
    assert_eq!(history["messages"][0]["message_id"], reply["message"]["message_id"]);
    let words = text(home, &["room", "history", "design"]);
    assert!(words.contains("bob: @ada @zed over to you\tto ada queued"), "{words}");
    assert!(words.contains("to bob blocked (hop_limit)"), "{words}");
    assert!(text(home, &["room", "list"]).contains("design\tDesign\tada, bob"));
    assert!(text(home, &["room", "show", "design"]).contains("max_replies_per_turn: 4"));
    assert_eq!(json(home, &["room", "list"])["rooms"][0]["message_count"], 4);

    assert_eq!(json(home, &["room", "stop", "design", "ada"])["cancelled"].as_array().unwrap().len(), 1);
    assert_eq!(json(home, &["room", "delete", "design"])["deleted"], "design");
    assert_eq!(text(home, &["room", "list"]).lines().count(), 1);
    assert_eq!(json(home, &["room", "show", "design"])["code"], "not_found");
    text(home, &["bot", "delete", "cy"]);
}

#[test]
fn commands_work_without_a_daemon() {
    let tmp = tempfile::tempdir().unwrap();
    drive(tmp.path());
    let output = run(tmp.path(), &["send", "ada", "more"]);
    assert!(String::from_utf8_lossy(&output.stderr).contains("no daemon runs"));
}

#[test]
fn commands_go_through_a_running_daemon_and_outlive_it() {
    let tmp = tempfile::tempdir().unwrap();
    let daemon = Daemon::start(tmp.path());
    drive(tmp.path());

    let output = run(tmp.path(), &["status"]);
    assert!(output.status.success(), "{output:?}");
    let status: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(status["ok"], true);
    assert_eq!(status["pid"], daemon.0.id());
    assert_eq!(status["home"], tmp.path().to_string_lossy().as_ref());
    assert!(status["version"].is_string() && status["endpoint"].is_string());
    assert_eq!((&status["bots"], &status["queue"]["queued"]), (&json!(1), &json!(2)));
    let second = run(tmp.path(), &["serve"]);
    assert_eq!(second.status.code(), Some(1));

    drop(daemon); // killed: no chance to tidy up
    assert_eq!(json(tmp.path(), &["queue", "list"])["messages"].as_array().unwrap().len(), 2);
    let _daemon = Daemon::start(tmp.path());
    assert_eq!(json(tmp.path(), &["queue", "list"])["messages"][0]["text"], "hello");
}

#[test]
fn routines_from_the_command_line() {
    let tmp = tempfile::tempdir().unwrap();
    text(tmp.path(), &["bot", "create", "ada"]);
    let made = json(tmp.path(), &[
        "routine", "create", "ada", "Look at CI", "--when", "weekdays 09:00", "--tz", "Asia/Seoul", "--quiet", "--cooldown", "5m", "--no-notify",
    ]);
    let routine = &made["routine"];
    assert_eq!((&routine["state"], &routine["cooldown_s"], &routine["quiet"], &routine["notify"]), (&json!("active"), &json!(300), &json!(true), &json!(false)));
    let id = routine["id"].as_str().unwrap();
    assert!(text(tmp.path(), &["routine", "list"]).contains("\tada\tactive\tweekdays 09:00\tLook at CI\tnext 20"));
    text(tmp.path(), &["routine", "pause", id]);
    text(tmp.path(), &["routine", "update", id, "--no-quiet", "--check", "exit 1"]);
    let shown = text(tmp.path(), &["routine", "show", id]);
    assert!(shown.contains("state: paused") && shown.contains("quiet: false") && shown.contains("check: exit 1") && shown.ends_with("no runs yet\n"), "{shown}");
    let proposed = text(tmp.path(), &["routine", "propose", "ada", "Again", "--when", "on done of bob"]);
    assert!(proposed.contains("\tproposed\ton done of bob\t"), "{proposed}");
    assert!(text(tmp.path(), &["routine", "notices"]).starts_with("proposed\tada\tAgain"));
    assert_eq!(text(tmp.path(), &["routine", "preview", "on done"]), "when it happens\n");
    assert_eq!(json(tmp.path(), &["routine", "create", "ada", "x", "--when", "soon"])["code"], "invalid");
    assert_eq!(json(tmp.path(), &["routine", "create", "ada", "x"])["code"], "usage");
    assert!(text(tmp.path(), &["routine", "delete", id]).starts_with("deleted r-"));
}

#[test]
fn how_far_a_bot_goes_and_the_look_at_everything_from_the_command_line() {
    let (tmp, work) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let home = tmp.path();
    let dir = work.path().to_str().unwrap();
    text(home, &["bot", "create", "ada", "--autonomy", "edits", "--cwd", dir, "--about", "Reads the logs", "--color", "teal"]);
    let shown = text(home, &["bot", "show", "ada"]);
    assert!(shown.contains("autonomy: edits") && shown.contains("about: Reads the logs") && shown.contains("color: teal"), "{shown}");
    text(home, &["bot", "update", "ada", "--autonomy", "ask", "--about", ""]);
    let shown = text(home, &["bot", "show", "ada"]);
    assert!(shown.contains("autonomy: ask") && !shown.contains("about:"), "{shown}");
    assert_eq!(json(home, &["bot", "update", "ada", "--autonomy", "auto", "--cwd", ""])["code"], "invalid");

    // How it looks is the app's: what this build has never heard of is kept, but only a word.
    text(home, &["bot", "update", "ada", "--shape", "drop"]);
    assert!(text(home, &["bot", "show", "ada"]).contains("shape: drop"));
    assert!(std::fs::read_to_string(home.join("ada/bot.json")).unwrap().contains(r#""shape": "drop""#));
    assert_eq!(json(home, &["bot", "update", "ada", "--shape", "comet"])["bot"]["shape"], "comet");
    assert_eq!(json(home, &["bot", "update", "ada", "--shape", "../drop"])["code"], "invalid");
    let cleared = json(home, &["bot", "update", "ada", "--shape", ""]);
    assert!(cleared["bot"].get("shape").is_none() && cleared["bot"]["color"] == "teal", "{cleared}");
    assert_eq!(json(home, &["bot", "create", "bob", "--shape", "star"])["bot"]["shape"], "star");
    text(home, &["bot", "delete", "bob"]);

    assert_eq!(text(home, &["overview"]), "ada\tada\tnothing said yet\n");
    text(home, &["send", "ada", "Read the logs"]);
    text(home, &["routine", "propose", "ada", "Look at CI", "--when", "daily 09:00", "--name", "CI"]);
    let look = text(home, &["overview"]);
    assert!(look.starts_with("ada\tada\tuser: Read the logs\n") && look.contains("\nwaits for you\t") && look.contains("\troutine\tada\tCI\tLook at CI"), "{look}");
    assert_eq!(text(home, &["activity"]), "nothing yet\n");
    text(home, &["memory", "propose", "ada", "--add", "CI is slow", "--summary", "CI"]);
    assert_eq!(json(home, &["activity", "--bot", "ada", "--limit", "5"])["activity"], json!([]));

    assert!(text(home, &["settings", "show"]).starts_with("keep-awake: off\nprimary: none\ncoding-agent: none"));
    assert_eq!(json(home, &["settings", "set", "volume", "11"])["code"], "usage");
    assert_eq!(json(home, &["settings", "set", "keep-awake", "maybe"])["code"], "invalid");
    if cfg!(any(target_os = "macos", target_os = "linux")) {
        assert!(text(home, &["settings", "set", "keep-awake", "working"]).starts_with("keep-awake: working\n"));
        assert_eq!(json(home, &["settings", "show"])["settings"]["keep_awake"], "working");
    }
    text(home, &["settings", "set", "primary", "ada"]);
    text(home, &["settings", "set", "coding-agent", "grok"]);
    text(home, &["settings", "set", "coding-autonomy", "edits"]);
    let shown = text(home, &["settings", "set", "projects", dir, "/nowhere"]);
    assert!(shown.ends_with(&format!("primary: ada\ncoding-agent: grok\nprojects: {dir}\n          /nowhere\ncoding-autonomy: edits\ncoding-packs: none\ncoding-cloud: off\n")), "{shown}");
    assert!(text(home, &["settings", "set", "coding-cloud", "on"]).ends_with("coding-cloud: on\n"));
    assert_eq!(json(home, &["settings", "set", "coding-cloud", "perhaps"])["code"], "usage");
    assert!(text(home, &["bot", "list"]).contains("the main bot"));
    assert_eq!(json(home, &["settings", "set", "projects", home.to_str().unwrap()])["code"], "invalid");
    assert_eq!(json(home, &["settings", "set", "primary", "nobody"])["code"], "not_found");
    assert_eq!(json(home, &["settings", "set", "projects"])["code"], "usage");
    for name in ["primary", "coding-agent", "projects"] {
        text(home, &["settings", "set", name, "none"]);
    }
    let coding = json(home, &["settings", "show"])["settings"].clone();
    assert_eq!((&coding["primary"], coding["coding"].get("agent"), &coding["coding"]["projects"]), (&Value::Null, None, &json!([])));
}

#[test]
fn bots_ask_each_other_and_hand_over_coding_work_from_the_command_line() {
    let (tmp, app) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let home = tmp.path();
    for bot in ["ada", "bob"] {
        text(home, &["bot", "create", bot]);
    }
    let asked = json(home, &["dm", "bob", "Ready?", "--from", "ada", "--ask"])["message"].clone();
    assert_eq!((&asked["kind"], &asked["trail"]["chain"]), (&json!("question"), &json!(1)));
    assert_eq!(json(home, &["dm", "bob", "psst", "--from", "ada"])["message"]["kind"], "dm");
    text(home, &["reply", "bob", "Yes", "--answers", asked["message_id"].as_str().unwrap()]);
    let back = json(home, &["queue", "list", "--bot", "ada"])["messages"].clone();
    assert_eq!((back.as_array().unwrap().len(), &back[0]["kind"]), (1, &json!("answer")));
    assert!(back[0]["text"].as_str().unwrap().contains("\"answer\": \"Yes\""), "{back}");

    text(home, &["settings", "set", "coding-agent", "codex"]);
    let task = json(home, &["task", "start", "Fix it", "--bot", "ada", "--coding", "--cwd", app.path().to_str().unwrap()])["task"].clone();
    assert_eq!((&task["harness"], &task["coding"]), (&json!("codex"), &json!(true)));
    let task = json(home, &["task", "start", "Look", "--bot", "ada"])["task"].clone();
    assert_eq!((&task["harness"], &task["coding"]), (&json!("claude"), &json!(false)));
}

/// Never with the real launchctl or systemctl, and never in the real home.
#[cfg(any(target_os = "macos", target_os = "linux"))]
#[test]
fn autostart_tells_the_system_and_takes_it_back() {
    use std::os::unix::fs::PermissionsExt;
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path();
    let tool = home.join("tool");
    std::fs::write(&tool, "#!/bin/sh\necho \"$*\" >>\"$(dirname \"$0\")/told\"\n[ ! -e \"$(dirname \"$0\")/broken\" ] || { echo 'Bootstrap failed: 5' >&2; exit 5; }\n").unwrap();
    std::fs::set_permissions(&tool, std::fs::Permissions::from_mode(0o755)).unwrap();
    let run = |args: &[&str]| {
        let mut command = bin(home);
        command.env("HOME", home).env_remove("XDG_CONFIG_HOME").env("HERDR_BOT_SERVICE_TOOL", &tool).env("HC_SESSION", "test");
        let output = command.arg("--json").args(args).output().unwrap();
        serde_json::from_slice::<Value>(&output.stdout).unwrap()
    };
    let status = |answer: &Value| answer["autostart"]["enabled"].clone();
    assert_eq!(status(&run(&["autostart", "status"])), false);
    let printed = run(&["autostart", "on", "--print"]);
    let (path, text) = (printed["files"][0]["path"].as_str().unwrap(), printed["files"].to_string());
    assert!(text.contains("ensure") && text.contains("HC_SESSION") && text.contains("PATH"), "{text}");
    assert!(!Path::new(path).exists() && !home.join("told").exists(), "only printed");

    std::fs::write(home.join("broken"), "").unwrap();
    let failed = run(&["autostart", "on"]);
    assert!(failed["error"].as_str().unwrap().contains("Bootstrap failed: 5"), "{failed}");
    assert_eq!(status(&run(&["autostart", "status"])), false);
    std::fs::remove_file(home.join("broken")).unwrap();

    assert_eq!(status(&run(&["autostart", "on"])), true);
    // Again, e.g. after an update moved the program.
    assert_eq!(status(&run(&["autostart", "on"])), true);
    assert!(Path::new(path).starts_with(home) && Path::new(path).is_file(), "{path}");
    assert_eq!(run(&["overview"])["autostart"]["enabled"], true);
    assert_eq!(status(&run(&["autostart", "off"])), false);
    assert_eq!(status(&run(&["autostart", "off"])), false);
    let told = std::fs::read_to_string(home.join("told")).unwrap();
    let on = if cfg!(target_os = "macos") { "bootstrap gui/" } else { "--user enable --now " };
    assert!(told.contains(on) && told.contains("dev.nightherd.botd-"), "{told}");
}

#[test]
fn text_can_come_from_standard_input() {
    let tmp = tempfile::tempdir().unwrap();
    text(tmp.path(), &["bot", "create", "ada"]);
    let mut child = bin(tmp.path())
        .args(["send", "ada", "-", "--json"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    child.stdin.take().unwrap().write_all(b"one\ntwo\n").unwrap();
    let output = child.wait_with_output().unwrap();
    let sent: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(sent["message"]["text"], "one\ntwo");
}

#[test]
fn concurrent_commands_without_a_daemon_lose_nothing() {
    let tmp = tempfile::tempdir().unwrap();
    text(tmp.path(), &["bot", "create", "ada"]);
    let children: Vec<Child> = (0..8)
        .map(|i| {
            let mut command = bin(tmp.path());
            command.args(["send", "ada", &format!("m{i}")]);
            command.stdout(Stdio::null()).stderr(Stdio::null());
            command.spawn().unwrap()
        })
        .collect();
    for mut child in children {
        assert!(child.wait().unwrap().success());
    }
    let queue = json(tmp.path(), &["queue", "list"]);
    assert_eq!(queue["messages"].as_array().unwrap().len(), 8);
}

#[test]
fn core_ensure_prints_the_command_and_fails_clearly_without_hc() {
    let tmp = tempfile::tempdir().unwrap();
    let printed = json(tmp.path(), &["core", "ensure", "--print"]);
    let command: Vec<&str> = printed["command"]
        .as_array()
        .unwrap()
        .iter()
        .map(|arg| arg.as_str().unwrap())
        .collect();
    assert_eq!(command[..5], ["hc", "run", "--json", "--bg", "--keep"]);
    assert_eq!(*command.last().unwrap(), "serve");
    let home = tmp.path().to_string_lossy();
    assert!(command.windows(2).any(|w| w == ["--home", &home]), "{command:?}");
    assert!(text(tmp.path(), &["core", "ensure", "--print"]).starts_with("hc run --json"));
    assert_eq!(json(tmp.path(), &["core", "ensure"])["code"], "core_unavailable");
}

/// The whole path through the program: `serve` finds the bot's terminal with
/// hc and sends to it once it is idle. The hc is a script.
#[cfg(unix)]
#[test]
fn a_daemon_delivers_through_hc() {
    use std::os::unix::fs::PermissionsExt;
    let tmp = tempfile::tempdir().unwrap();
    let hc = tmp.path().join("hc");
    let script = r#"#!/bin/sh
dir=$(dirname "$0")
case "$1" in
  --version) echo "hc 0.1.23" ;;
  server) echo '{}' ;;
  ls) printf '{"terminals":[{"address":"t1","state":"live","status":"%s"}]}\n' "$(cat "$dir/word")" ;;
  send) for last; do :; done; printf '%s\n' "$last" >>"$dir/got"; echo working >"$dir/word"; echo '{"turn":1}' ;;
esac
"#;
    std::fs::write(&hc, script).unwrap();
    std::fs::set_permissions(&hc, std::fs::Permissions::from_mode(0o755)).unwrap();
    std::fs::write(tmp.path().join("word"), "blocked").unwrap();
    text(tmp.path(), &["bot", "create", "ada"]);
    text(tmp.path(), &["send", "ada", "do it"]);
    let mut serve = bin(tmp.path());
    let serve = serve.args(["--hc", hc.to_str().unwrap(), "serve"]).stderr(Stdio::null());
    let _daemon = Daemon(serve.spawn().unwrap());
    thread::sleep(Duration::from_millis(500));
    assert!(!tmp.path().join("got").exists());
    std::fs::write(tmp.path().join("word"), "idle").unwrap();
    let start = Instant::now();
    while json(tmp.path(), &["queue", "list", "--all"])["messages"][0]["state"] != "delivered" {
        assert!(start.elapsed() < Duration::from_secs(20));
        thread::sleep(Duration::from_millis(100));
    }
    assert_eq!(std::fs::read_to_string(tmp.path().join("got")).unwrap(), "do it\n");
}

#[cfg(unix)]
#[test]
fn a_job_for_the_cloud_is_handed_over_once() {
    use std::os::unix::fs::PermissionsExt;
    let tmp = tempfile::tempdir().unwrap();
    let (home, bin) = (tmp.path().join("home"), tmp.path().join("bin"));
    for dir in [&home, &bin] {
        std::fs::create_dir_all(dir).unwrap();
    }
    text(&home, &["bot", "create", "ada"]);
    // Recorded as if its branch was on GitHub.
    let start = || {
        let id = json(&home, &["task", "start", "Fix the login", "--bot", "ada"])["task"]["id"].as_str().unwrap().to_owned();
        let log = home.join(".state/tasks/ada.jsonl");
        let lines = std::fs::read_to_string(&log).unwrap();
        let mut line: Value = serde_json::from_str(lines.lines().last().unwrap()).unwrap();
        line["seq"] = json!(line["seq"].as_u64().unwrap() + 1);
        line["task"]["argv"] = json!(["claude", "--cloud"]);
        line["task"]["cloud"] = json!({"from_branch": "main", "from_commit": "0"});
        std::fs::write(&log, format!("{lines}{line}\n")).unwrap();
        id
    };
    let hand_over = |id: &str, script: &str| {
        let claude = bin.join("claude");
        std::fs::write(&claude, format!("#!/bin/sh\n{script}\n")).unwrap();
        std::fs::set_permissions(&claude, std::fs::Permissions::from_mode(0o755)).unwrap();
        let mut command = std::process::Command::new(env!("CARGO_BIN_EXE_nightherd-botd"));
        command.args(["--home", home.to_str().unwrap(), "task", "hand-over", id]).env("PATH", format!("{}:/usr/bin:/bin", bin.display()));
        command.output().unwrap()
    };
    let id = start();
    let out = hand_over(&id, "printf '%s|' \"$@\"");
    let said = String::from_utf8_lossy(&out.stdout).into_owned();
    assert!(out.status.success() && said.starts_with("--cloud|You do one job") && said.contains("Fix the login"), "{said}");
    assert_eq!(json(&home, &["task", "show", &id])["task"]["cloud"]["handed"], true);
    assert!(!hand_over(&id, "echo again").status.success());

    let id = start();
    let out = hand_over(&id, "exit 1");
    assert!(!out.status.success());
    let task = json(&home, &["task", "show", &id])["task"].clone();
    assert!(task["state"] == "failed" && task["error"].as_str().unwrap().contains("did not start a session"), "{task}");
}
