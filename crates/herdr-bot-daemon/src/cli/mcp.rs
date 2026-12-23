//! `mcp <bot>`: what a bot can do with the daemon, as MCP tools for its
//! harness. JSON-RPC 2.0, one message a line; each call is one request to the daemon.

use super::*;
use herdr_bot_daemon::config::CODING_AGENTS;
use std::io::BufRead;

/// The newest protocol this was written against. Older ones differ in nothing used here.
const PROTOCOL: &str = "2025-06-18";

const INSTRUCTIONS: &str = "Tools of nightherd-botd, the program that runs you as a bot. Use `task` to hand a long or separate \
job to a subagent and go on; its report reaches you as a message, so do not wait or poll for it. Use `start_coding` the same way \
for coding work in a project, and `ask_bot` for what another of the person's bots is for. Use `propose_routine` when \
something should happen again and again, or later; never wait or loop yourself.";

pub(super) fn run(context: &mut Context, args: Vec<String>) -> Result<()> {
    let ([bot], _) = plain(context, args, ["bot"], &[], &[])?;
    let stdin = std::io::stdin().lock();
    for line in stdin.lines() {
        let line = line.map_err(|e| failed("io", e))?;
        if line.trim().is_empty() {
            continue;
        }
        if let Some(answer) = answer(&line, |request| context.ask(request), &bot) {
            let mut stdout = std::io::stdout().lock();
            let sent = writeln!(stdout, "{answer}").and_then(|()| stdout.flush());
            if sent.is_err() {
                break; // the harness ended
            }
        }
    }
    Ok(())
}

/// The answer to one message; none for a notification.
fn answer(line: &str, ask: impl Fn(&Request) -> Result<Value>, bot: &str) -> Option<Value> {
    let error = |id: Value, code: i32, message: String| json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } });
    let Ok(message) = serde_json::from_str::<Value>(line) else {
        return Some(error(Value::Null, -32700, "not JSON".into()));
    };
    let id = message.get("id").filter(|id| !id.is_null())?.clone();
    let params = &message["params"];
    let result = match message["method"].as_str() {
        Some("initialize") => json!({
            "protocolVersion": params["protocolVersion"].as_str().unwrap_or(PROTOCOL),
            "capabilities": { "tools": {} },
            "serverInfo": { "name": "herdr", "title": "Nightherd", "version": VERSION },
            "instructions": INSTRUCTIONS,
        }),
        Some("ping") => json!({}),
        Some("tools/list") => json!({ "tools": tools() }),
        Some("tools/call") => {
            let name = params["name"].as_str().unwrap_or_default();
            let Some(request) = request(name, &params["arguments"], bot) else {
                return Some(error(id, -32602, format!("unknown tool {name:?}")));
            };
            let (text, failed) = match ask(&request) {
                Ok(body) => (said(name, &body, bot), false),
                // For the model to read, not a protocol error.
                Err(Failure::Usage(e) | Failure::Failed(_, e)) => (e, true),
            };
            json!({ "content": [{ "type": "text", "text": text }], "isError": failed })
        }
        Some(method) => return Some(error(id, -32601, format!("unknown method {method:?}"))),
        // An answer to something never asked.
        None => return None,
    };
    Some(json!({ "jsonrpc": "2.0", "id": id, "result": result }))
}

fn tools() -> Value {
    let text = |description: &str| json!({ "type": "string", "description": description });
    let tool = |name: &str, description: &str, properties: Value, required: &[&str]| {
        json!({
            "name": name, "description": description,
            "inputSchema": { "type": "object", "properties": properties, "required": required, "additionalProperties": false },
        })
    };
    let id = text("The subagent's id, as task returned it");
    json!([
        tool(
            "task",
            "Start a subagent: another agent in a terminal of its own that does one job in the background. It knows nothing of this \
             conversation, so put everything it needs in the prompt. Returns at once; its report comes as a message.",
            json!({
                "prompt": text("The whole job"),
                "description": text("What it is about, in a few words"),
                "model": text("Another model than yours"),
                "working_directory": text("An absolute folder, if not yours"),
                "outlive_parent": { "type": "boolean", "description": "Let it go on if your own terminal ends" },
            }),
            &["prompt", "description"]
        ),
        tool(
            replies::CODING,
            "Hand coding work to the person's coding agent: writing, changing, testing or reviewing code. It works in the folder of the \
             project, in a terminal of its own where the person can follow it. It knows nothing of this conversation, so put everything it \
             needs in the job: what should be different in the end, what to leave alone, and how to check it. Returns at once; its report \
             comes as a message.",
            json!({
                "job": text("The whole job"),
                "description": text("What it is about, in a few words"),
                "folder": text("The absolute folder of the project. Ask the person if you do not know it"),
                "agent": { "type": "string", "enum": CODING_AGENTS, "description": "Only when the person asked for this one" },
            }),
            &["job", "description", "folder"]
        ),
        tool("check_subagent", "How one of your subagents or coding agents is doing, or all of them that are under way.", json!({ "id": id }), &[]),
        tool("stop_subagent", "End one of your subagents or coding agents.", json!({ "id": id }), &["id"]),
        tool("list_bots", "The person's other bots, and what each is for.", json!({}), &[]),
        tool(
            "ask_bot",
            "Ask another of the person's bots something, or give it something to do that it is for. It knows nothing of this conversation, \
             so say all it needs. Returns at once; its answer comes as a message.",
            json!({ "bot": text("Its id, as list_bots has it"), "question": text("The whole question or job") }),
            &["bot", "question"]
        ),
        tool(
            "remember",
            "Suggest one fact for your long-term memory, which you see in every conversation. The person may have to accept it. No passwords, keys or private numbers.",
            json!({ "fact": text("One line") }),
            &["fact"]
        ),
        tool(
            "propose_routine",
            "Suggest something you should do by yourself at certain times, or when something happens in another terminal. Nothing \
             happens until the person accepts it. Each time, you get the prompt as a message.",
            json!({
                "name": text("What it is about, in a few words"),
                "prompt": text("What to do each time. Say all it needs: the conversation may be long gone by then"),
                "when": text(
                    "\"every 30m\", \"09:00\", \"weekdays 09:00\", \"mon,wed 18:00\" or cron (\"0 9 * * 1-5\"); or an event: \
                     \"on done of <bot>\", also blocked, error, exited, or \"on label <key>=<value>\""
                ),
                "time_zone": text("Such as Asia/Seoul, if not this machine's"),
                "check": text("A shell script asked first, which costs nothing: exit code 0 to go on (you see what it printed), 1 for nothing to do"),
                "fresh": { "type": "boolean", "description": "In a new session each time instead of this one" },
                "quiet": { "type": "boolean", "description": "Say nothing to the person when nothing is new" },
            }),
            &["name", "prompt", "when"]
        ),
        tool("list_routines", "Your routines, with their state and last run.", json!({}), &[]),
        tool(
            "list_channels",
            "Channels of messengers such as Slack that you are linked to. What people write there reaches you as messages, and your \
             last message of that turn goes back by itself.",
            json!({}),
            &[]
        ),
        tool(
            "post_to_channel",
            "Suggest a message to post in one of your channels, when nobody there asked for it. The person reads it and decides whether it \
             is posted. Not for answers.",
            json!({ "channel": text("Its name, as list_channels has it"), "text": text("The whole message, in Markdown") }),
            &["channel", "text"]
        ),
        tool(
            "read_skill",
            "Read one of your skills before doing the job it is for, or a file that a skill names.",
            json!({ "name": text("The skill's name"), "file": text("Such a file, by its path from the skill") }),
            &["name"]
        ),
        tool(
            "propose_skill",
            "Suggest a skill: instructions that you read before every job of a kind, so that it goes the same way each time. For work that \
             was done once and went well. By the name of a skill you have, it is a better version of that one. The person may have to accept \
             it. No passwords, keys or private numbers.",
            json!({
                "name": text("Lower case letters, digits and hyphens. /<name> starts it"),
                "description": text("What it does and when to use it, in the person's words. It is all you see of it before you read it"),
                "instructions": text("The whole text in Markdown: what is needed, the steps, how to check the result, what to hand over"),
                "why": text("In a line, for the person"),
            }),
            &["name", "description", "instructions"]
        ),
    ])
}

fn request(tool: &str, given: &Value, bot: &str) -> Option<Request> {
    // A wrong type goes through, for the daemon to name.
    let pass = |mut request: Request, names: &[(&str, &str)]| {
        for (name, param) in names {
            if let Some(value) = given.get(*name).filter(|v| !v.is_null()) {
                request = request.with(param, value.clone());
            }
        }
        request
    };
    Some(match tool {
        "task" => {
            let names = [
                ("prompt", "text"), ("description", "title"), ("model", "model"),
                ("working_directory", "working_directory"), ("outlive_parent", "outlive_parent"),
            ];
            by_caller(pass(Request::new("task.start").with("bot", bot), &names))
        }
        replies::CODING => {
            let names = [("job", "text"), ("description", "title"), ("folder", "working_directory"), ("agent", "harness")];
            by_caller(pass(Request::new("task.start").with("bot", bot).with("coding", true), &names))
        }
        "list_bots" => Request::new("bot.list"),
        "ask_bot" => {
            let asked = Request::new("dm").with("from", bot).with("ask", true).with("message_id", new_message_id(time::now_ms()));
            pass(asked, &[("bot", "to"), ("question", "text")])
        }
        "check_subagent" if given["id"].is_string() => pass(Request::new("task.show"), &[("id", "id")]),
        "check_subagent" => Request::new("task.list").with("bot", bot),
        "stop_subagent" => by_caller(pass(Request::new("task.stop"), &[("id", "id")])),
        "propose_routine" => {
            let names = ["name", "prompt", "when", "time_zone", "check", "fresh", "quiet"].map(|name| (name, name));
            by_caller(pass(Request::new("routine.propose").with("bot", bot), &names))
        }
        "list_routines" => Request::new("routine.list").with("bot", bot),
        "remember" => pass(Request::new("memory.propose").with("bot", bot), &[("fact", "add")]),
        "list_channels" => Request::new("channel.links").with("bot", bot),
        "post_to_channel" => by_caller(pass(Request::new("channel.send").with("bot", bot), &[("channel", "link"), ("text", "text")])),
        "read_skill" => pass(Request::new("skill.show").with("bot", bot), &[("name", "name"), ("file", "file")]),
        "propose_skill" => {
            let said = |name: &str| given[name].as_str().unwrap_or_default().trim().to_owned();
            // JSON's quotes are YAML's too, as long as it is one line.
            let description = json!(said("description").split_whitespace().collect::<Vec<_>>().join(" "));
            let text = format!("---\nname: {}\ndescription: {description}\n---\n\n{}\n", said("name"), said("instructions"));
            pass(Request::new("skill.propose").with("bot", bot).with("text", text), &[("name", "name"), ("why", "summary")])
        }
        _ => return None,
    })
}

fn said(tool: &str, body: &Value, bot: &str) -> String {
    match tool {
        replies::CODING => format!(
            "Started coding agent {} ({}). Its report will reach you as a message when it is over; tell the person that it is at work, and end your turn.",
            word(&body["task"]["id"]),
            word(&body["task"]["harness"])
        ),
        "ask_bot" => format!(
            "Asked {}. Its answer will reach you as a message; go on with something else or end your turn.",
            word(&body["message"]["bot"])
        ),
        "list_bots" => {
            let others = items(&body["bots"]).filter(|other| other["id"] != bot).map(|other| {
                let more = [("name", "name"), ("about", "is for"), ("working_directory", "works in"), ("primary", "main bot")];
                let more = more.iter().filter(|(key, _)| !other[*key].is_null() && other[*key] != false);
                let more = more.map(|(key, how)| if *key == "primary" { (*how).into() } else { format!("{how}: {}", word(&other[*key])) });
                format!("{}\t{}", word(&other["id"]), more.collect::<Vec<String>>().join("; "))
            });
            or_else(others.collect(), "no other bots")
        }
        "task" => format!(
            "Started subagent {}. Its report will reach you as a message when it is over; go on with something else or end your turn.",
            word(&body["task"]["id"])
        ),
        "propose_routine" if body["routine"]["state"] == "proposed" => {
            format!("Suggested as {}. It does nothing until the person accepts it; tell them what it is for.", word(&body["routine"]["id"]))
        }
        "post_to_channel" => "Suggested. It is posted if the person accepts it; go on without waiting for that.".into(),
        "remember" if body["change"]["state"] == "pending" => "Suggested. The person decides whether to keep it.".into(),
        "remember" => "Remembered.".into(),
        "read_skill" => {
            let folder = PathBuf::from(word(&body["path"]));
            let folder = folder.parent().unwrap_or(Path::new(""));
            let files = items(&body["files"]).map(|file| {
                let file = PathBuf::from(word(file));
                file.strip_prefix(folder).unwrap_or(&file).to_string_lossy().replace('\\', "/")
            });
            let files = files.collect::<Vec<_>>().join(", ");
            let mut body = body.clone();
            body["files"] = json!([]);
            let page = knowledge::page(&body);
            if files.is_empty() { page } else { format!("{page}\n\n---\n\nFiles beside it, which you get with `file`: {files}") }
        }
        "propose_skill" => "Suggested. It counts once the person accepts it; tell them what it is for and that /<name> starts it.".into(),
        _ => format!("{body:#}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn call(message: Value) -> Option<Value> {
        let ask = |request: &Request| match request.op.as_str() {
            "task.start" if request.params.get("coding").is_some() => Err(Failure::Failed("asked".into(), json!(request.params).to_string())),
            "task.start" => Ok(json!({ "task": { "id": "s-1" }, "asked": request.params })),
            "dm" => Ok(json!({ "message": { "bot": format!("{} by {} ({})", request.params["to"], request.params["from"], request.params["ask"]) } })),
            "bot.list" => Ok(json!({ "bots": [
                { "id": "ada", "name": "Ada", "primary": true },
                { "id": "bob", "name": "Bob", "about": "finds papers", "primary": false },
            ] })),
            "skill.show" => Err(Failure::Failed("not_found".into(), "no such skill".into())),
            _ => Ok(json!({ "op": request.op, "params": request.params })),
        };
        answer(&message.to_string(), ask, "ada")
    }

    #[test]
    fn a_harness_can_shake_hands_and_list_the_tools() {
        let hello = call(json!({"jsonrpc": "2.0", "id": 0, "method": "initialize", "params": {"protocolVersion": "2025-03-26"}})).unwrap();
        assert_eq!(hello["result"]["protocolVersion"], "2025-03-26");
        assert!(hello["result"]["capabilities"]["tools"].is_object());
        assert_eq!(call(json!({"jsonrpc": "2.0", "method": "notifications/initialized"})), None);
        let list = call(json!({"jsonrpc": "2.0", "id": "x", "method": "tools/list"})).unwrap();
        assert_eq!(list["id"], "x");
        let names: Vec<_> = list["result"]["tools"].as_array().unwrap().iter().map(|t| t["name"].as_str().unwrap()).collect();
        let known = [
            "task", "start_coding", "check_subagent", "stop_subagent", "list_bots", "ask_bot", "remember", "propose_routine", "list_routines",
            "list_channels", "post_to_channel", "read_skill", "propose_skill",
        ];
        assert_eq!(names, known);
        assert_eq!(call(json!({"id": 1, "method": "resources/list"})).unwrap()["error"]["code"], -32601);
        assert_eq!(answer("{", |_| Ok(json!({})), "ada").unwrap()["error"]["code"], -32700);
    }

    #[test]
    fn calls_become_requests_for_this_bot() {
        let tool = |name: &str, arguments: Value| {
            call(json!({"id": 1, "method": "tools/call", "params": {"name": name, "arguments": arguments}})).unwrap()
        };
        let text = |answer: &Value| answer["result"]["content"][0]["text"].as_str().unwrap().to_owned();
        let started = tool("task", json!({"prompt": "Do it", "description": "It"}));
        assert_eq!(started["result"]["isError"], false);
        assert!(text(&started).contains("s-1"));
        let listed: Value = serde_json::from_str(&text(&tool("check_subagent", json!({})))).unwrap();
        assert_eq!(listed, json!({"op": "task.list", "params": {"bot": "ada"}}));
        // It cannot speak for another bot.
        let kept: Value = serde_json::from_str(&text(&tool("stop_subagent", json!({"id": "s-2", "bot": "bob"})))).unwrap();
        assert_eq!(kept["params"]["id"], "s-2");
        assert!(kept["params"].get("bot").is_none());
        assert_eq!(text(&tool("list_bots", json!({}))), "bob\tname: Bob; is for: finds papers");
        let asked = tool("ask_bot", json!({"bot": "bob", "question": "Anything new?", "from": "eve"}));
        assert!(text(&asked).starts_with("Asked \"bob\" by \"ada\" (true)."), "{asked}");
        let coding: Value = serde_json::from_str(&text(&tool("start_coding", json!({"job": "Fix it", "description": "It", "folder": "/app"})))).unwrap();
        assert_eq!(
            (&coding["bot"], &coding["coding"], &coding["text"], &coding["working_directory"], coding.get("harness")),
            (&json!("ada"), &json!(true), &json!("Fix it"), &json!("/app"), None)
        );
        let failed = tool("read_skill", json!({"name": "x"}));
        assert_eq!((text(&failed).as_str(), &failed["result"]["isError"]), ("no such skill", &json!(true)));
        assert_eq!(tool("rm", json!({}))["error"]["code"], -32602);
    }
}
