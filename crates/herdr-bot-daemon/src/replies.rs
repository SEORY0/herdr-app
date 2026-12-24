//! How a bot's own answers get into its transcript: its harness is started so
//! that it runs `nightherd-botd hook` at the end of each turn, with what it said last.
//! claude runs it also when it is about to ask the person something in its
//! terminal, so that the question gets into the chat instead (see `service::choices`).
//!
//! Only for the harnesses' own programs. A custom command is used exactly as
//! given; it can run `nightherd-botd reply` itself.

use serde_json::{Value, json};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use crate::files::write_atomic;
use crate::paths::{BotHome, validate_bot_id};
use crate::shell::quoted;
use crate::store::{Turn, create_private_dir, marked_message};

pub const CLAUDE: &str = "claude";
pub const CODEX: &str = "codex";
/// Grok Build. It has no hooks for one start alone, so it takes jobs and is no bot.
pub const GROK: &str = "grok";
/// A longer answer is cut: it has to fit in one request to the daemon.
pub const MAX_REPLY_BYTES: usize = 100_000;

/// Tools of ours that no harness need ask for: they only look, ask another bot, or suggest what the person then
/// decides about. Without this, a bot stands still at its first look into a skill while nobody is there.
const HARMLESS: [&str; 11] = [
    "ask_bot", "ask_person", "check_subagent", "list_bots", "list_channels", "list_routines", "post_to_channel", "propose_routine", "propose_skill",
    "read_skill", "remember",
];
/// One more, once the person said who does the coding work.
pub const CODING: &str = "start_coding";

/// What a bot may use without a question in its terminal. claude has it from its settings (`launch_args`),
/// and codex from what the tools say of themselves (`cli/mcp.rs`). `coding` is as in `Runs::Bot`.
pub fn unasked(coding: bool) -> impl Iterator<Item = &'static str> {
    HARMLESS.into_iter().chain(coding.then_some(CODING))
}

/// claude's own tool for a question with answers to pick from.
const ASKS: &str = "AskUserQuestion";

/// Whom a harness is started for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Runs {
    /// A bot, and whether it hands over coding work without asking.
    Bot { coding: bool },
    /// A subagent. It has no chat, so it asks in its terminal.
    Job,
}

/// What a chat shows when a turn's messages, asked or answered, did not fit on a Windows command line.
const OMITTED: &str = "(Codex could not pass on this turn: its report was too long. The bot's terminal has it.)";

/// What a harness adds to its command line to report `bot`'s answers.
/// `program` is this nightherd-botd.
pub fn launch_args(home: &BotHome, harness: &str, bot: &str, program: &str, runs: Runs) -> io::Result<Vec<String>> {
    let root = home.root().to_string_lossy().into_owned();
    let hook = ["--home", &root, "hook", harness, bot];
    match harness {
        CLAUDE => {
            let run = json!([{ "hooks": [{ "type": "command", "command": program, "args": hook, "timeout": 30 }] }]);
            let mut allow: Vec<_> = unasked(runs == Runs::Bot { coding: true }).map(|tool| format!("mcp__herdr__{tool}")).collect();
            // What it is told to read, outside of its folder: the skills of the app, and its own context.
            create_private_dir(&home.state_dir())?;
            allow.extend(may_read(&home.state_dir(), "library/**"));
            allow.extend(may_read(&home.state_dir(), &format!("context/{bot}.md")));
            // The second one runs instead when the turn ends in an API error, the third when one begins.
            let mut settings = json!({
                "hooks": { "Stop": run, "StopFailure": run, "UserPromptSubmit": run },
                "permissions": { "allow": allow },
            });
            if runs != Runs::Job {
                let mut asks = run.clone();
                asks[0]["matcher"] = json!(ASKS);
                settings["hooks"]["PreToolUse"] = asks;
            }
            // A file: JSON as an argument would not survive every Windows launcher.
            let path = settings_path(home, bot)?;
            if let Some(dir) = path.parent() {
                fs::create_dir_all(dir)?;
            }
            write_atomic(&path, format!("{settings:#}\n").as_bytes())?;
            Ok(vec!["--settings".into(), path.to_string_lossy().into_owned()])
        }
        CODEX => {
            let argv = [program].into_iter().chain(hook).map(toml_string).collect::<Vec<_>>();
            Ok(vec!["-c".into(), format!("notify=[{}]", argv.join(","))])
        }
        // It runs this itself, and nobody may be there to allow it.
        GROK => {
            let report = [program, "--home", &root, "task", "report", bot].map(quoted).join(" ");
            Ok(vec!["--allow".into(), format!("Bash({report}:*)")])
        }
        _ => Ok(Vec::new()),
    }
}

/// claude's rules to read something in `dir` without asking. Behind a link, it looks for both names of a place.
fn may_read(dir: &Path, what: &str) -> Vec<String> {
    let mut places = vec![dir.to_path_buf()];
    places.extend(dir.canonicalize().ok().filter(|real| real != dir));
    places.iter().map(|place| format!("Read(/{}/{what})", posix(&place.to_string_lossy()))).collect()
}

/// A path as claude compares it: `C:\Users` is `/c/Users`.
fn posix(path: &str) -> String {
    let path = path.strip_prefix(r"\\?\").unwrap_or(path);
    match path.split_once(r":\") {
        Some((drive, rest)) if drive.len() == 1 => format!("/{}/{}", drive.to_lowercase(), rest.replace('\\', "/")),
        _ => path.to_owned(),
    }
}

/// What a harness adds to its command line to give `bot` the daemon's tools
/// (`nightherd-botd mcp`). It has nothing after it on the line that is no option:
/// claude takes every such word for one more file.
pub fn tool_args(home: &BotHome, harness: &str, bot: &str, program: &str) -> io::Result<Vec<String>> {
    let root = home.root().to_string_lossy().into_owned();
    let args = ["--home", &root, "mcp", bot];
    match harness {
        CLAUDE => {
            let path = settings_path(home, bot)?.with_extension("mcp.json");
            if let Some(dir) = path.parent() {
                fs::create_dir_all(dir)?;
            }
            let config = json!({ "mcpServers": { "herdr": { "command": program, "args": args } } });
            write_atomic(&path, format!("{config:#}\n").as_bytes())?;
            Ok(vec!["--mcp-config".into(), path.to_string_lossy().into_owned()])
        }
        CODEX => {
            let args = args.map(toml_string).join(",");
            Ok(vec!["-c".into(), format!("mcp_servers.herdr={{command={},args=[{args}]}}", toml_string(program))])
        }
        _ => Ok(Vec::new()),
    }
}

fn settings_path(home: &BotHome, bot: &str) -> io::Result<PathBuf> {
    validate_bot_id(bot)?;
    Ok(home.state_dir().join("harness").join(format!("{bot}.json")))
}

/// After the bot is deleted. What is left behind does no harm.
pub fn forget(home: &BotHome, bot: &str) {
    if let Ok(path) = settings_path(home, bot) {
        let _ = fs::remove_file(path.with_extension("mcp.json"));
        let _ = fs::remove_file(path);
    }
}

/// A literal string where possible: no double quotes for a launcher to trip over.
pub fn toml_string(text: &str) -> String {
    if text.contains('\'') || text.chars().any(char::is_control) {
        // JSON's escapes are TOML's too.
        Value::from(text).to_string()
    } else {
        format!("'{text}'")
    }
}

/// An answer, and an id that makes reporting it twice harmless, if the harness has one.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Reply {
    pub text: String,
    pub id: Option<String>,
    /// The turn ended in an error, and the text says which.
    pub failed: bool,
    /// What began the turn, if the harness says so here.
    pub turn: Option<Turn>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Report {
    /// A turn begins, with one of the daemon's messages or with something else.
    Prompt(Option<String>),
    Reply(Reply),
    /// It is about to ask the person something, with answers to pick from: the
    /// questions as `choice.ask` takes them, and an id for them.
    Ask { id: Option<String>, questions: Value },
}

/// Reads what a harness gives its hook. `None` when the turn ended without words.
pub fn parse(harness: &str, input: &str) -> Result<Option<Report>, String> {
    let input: Value = serde_json::from_str(input).map_err(|e| format!("not JSON: {e}"))?;
    if harness == CLAUDE && input["hook_event_name"] == "UserPromptSubmit" {
        // Only which message it was: what the person types is nobody's business.
        return Ok(Some(Report::Prompt(marked_message(input["prompt"].as_str().unwrap_or_default()))));
    }
    if harness == CLAUDE && input["hook_event_name"] == "PreToolUse" {
        return Ok((input["tool_name"] == ASKS).then(|| asked(&input)));
    }
    let (text, id) = match harness {
        CLAUDE => (&input["last_assistant_message"], None),
        CODEX if input["type"] != "agent-turn-complete" => return Ok(None),
        CODEX => (&input["last-assistant-message"], input["turn-id"].as_str()),
        _ => return Err(format!("unknown harness {harness:?}")),
    };
    if harness == CODEX && input["input-messages"][0].as_str().is_some_and(names_the_conversation) {
        return Ok(None);
    }
    let omitted = harness == CODEX && input["messages-omitted"] == true;
    let text = clipped(text.as_str().unwrap_or(if omitted { OMITTED } else { "" }));
    let id = id.map(|id| format!("{harness}-{id}"));
    let failed = input["hook_event_name"] == "StopFailure";
    let prompts = input["input-messages"].as_array().filter(|prompts| harness == CODEX && !prompts.is_empty());
    let turn = prompts.map(|prompts| {
        let mut ids = prompts.iter().map(|prompt| marked_message(prompt.as_str().unwrap_or_default()));
        let first = ids.next().flatten();
        Turn { mixed: first.is_some() && ids.next().is_some(), message_id: first }
    });
    Ok((!text.is_empty()).then_some(Report::Reply(Reply { text, id, failed, turn })))
}

fn asked(input: &Value) -> Report {
    let questions = input["tool_input"]["questions"].as_array().into_iter().flatten();
    let questions = questions.map(|asked| json!({ "question": asked["question"], "options": asked["options"], "several": asked["multiSelect"] == true }));
    Report::Ask { id: input["tool_use_id"].as_str().map(|id| format!("{CLAUDE}-{id}")), questions: questions.collect() }
}

/// What claude's hook prints for it not to ask in the terminal, and to read `why`.
pub fn instead(why: &str) -> String {
    json!({ "hookSpecificOutput": { "hookEventName": "PreToolUse", "permissionDecision": "deny", "permissionDecisionReason": why } }).to_string()
}

/// codex has its model name each new conversation, and tells of that turn like
/// of any other. What was typed is quoted at the end of it, our mark included,
/// so the name would pass for the answer.
fn names_the_conversation(prompt: &str) -> bool {
    let instructions = prompt.split_once("\n\nUser prompt:\n").map(|(before, _)| before);
    instructions.is_some_and(|text| text.starts_with("Generate a ") && text.contains(" title "))
}

fn clipped(text: &str) -> String {
    let text = text.trim().replace('\0', "");
    if text.len() <= MAX_REPLY_BYTES {
        return text;
    }
    format!("{}…", &text[..text.floor_char_boundary(MAX_REPLY_BYTES - '…'.len_utf8())])
}

#[cfg(test)]
mod tests {
    use super::*;

    fn home() -> (tempfile::TempDir, BotHome) {
        let tmp = tempfile::tempdir().unwrap();
        let home = BotHome::at(&tmp.path().join("it's here")).unwrap();
        (tmp, home)
    }

    #[test]
    fn claude_gets_a_settings_file_with_its_hooks() {
        let (_tmp, home) = home();
        let args = launch_args(&home, CLAUDE, "ada", "/opt/a b/nightherd-botd", Runs::Bot { coding: false }).unwrap();
        assert_eq!(args[0], "--settings");
        let settings: Value = serde_json::from_str(&fs::read_to_string(&args[1]).unwrap()).unwrap();
        for event in ["Stop", "StopFailure", "UserPromptSubmit"] {
            let hook = &settings["hooks"][event][0]["hooks"][0];
            assert_eq!(hook["command"], "/opt/a b/nightherd-botd");
            assert_eq!(hook["args"], json!(["--home", home.root(), "hook", "claude", "ada"]));
        }
        // Only a bot has a chat to ask in.
        let asks = &settings["hooks"]["PreToolUse"][0];
        assert_eq!((&asks["matcher"], &asks["hooks"]), (&json!("AskUserQuestion"), &settings["hooks"]["Stop"][0]["hooks"]));
        assert!(settings["hooks"]["Stop"][0].get("matcher").is_none());
        let job = launch_args(&home, CLAUDE, "s-1", "x", Runs::Job).unwrap();
        assert!(!fs::read_to_string(&job[1]).unwrap().contains("PreToolUse"));
        let allowed = settings["permissions"]["allow"].as_array().unwrap();
        assert!(allowed.contains(&json!("mcp__herdr__read_skill")) && !allowed.contains(&json!("mcp__herdr__task")));
        assert!(!allowed.contains(&json!("mcp__herdr__start_coding")));
        // What it is told to read it may read, by both names where a link leads there.
        let state = home.state_dir();
        for place in [state.clone(), state.canonicalize().unwrap()] {
            for what in ["library/**", "context/ada.md"] {
                let rule = format!("Read(/{}/{what})", posix(&place.to_string_lossy()));
                assert!(allowed.contains(&json!(rule)) && rule.starts_with("Read(//"), "{rule}: {allowed:?}");
            }
        }
        assert_eq!(posix(r"C:\Users\Ada B"), "/c/Users/Ada B");
        assert_eq!(posix(r"\\?\C:\Users\ada"), "/c/Users/ada");
        launch_args(&home, CLAUDE, "ada", "x", Runs::Bot { coding: true }).unwrap();
        assert!(fs::read_to_string(&args[1]).unwrap().contains("mcp__herdr__start_coding"));
        forget(&home, "ada");
        assert!(!PathBuf::from(&args[1]).exists());
    }

    #[test]
    fn codex_gets_a_notify_program() {
        let (_tmp, home) = home();
        let args = launch_args(&home, CODEX, "ada", r"C:\bin\nightherd-botd.exe", Runs::Bot { coding: false }).unwrap();
        let root = Value::from(home.root().to_string_lossy()).to_string();
        let notify = format!(r"notify=['C:\bin\nightherd-botd.exe','--home',{root},'hook','codex','ada']");
        assert_eq!(args, ["-c".to_owned(), notify]);
        assert!(launch_args(&home, "mine", "ada", "x", Runs::Job).unwrap().is_empty());
    }

    #[test]
    fn known_harnesses_get_the_daemons_tools() {
        let (_tmp, home) = home();
        let args = tool_args(&home, CLAUDE, "ada", "/opt/a b/nightherd-botd").unwrap();
        let config: Value = serde_json::from_str(&fs::read_to_string(&args[1]).unwrap()).unwrap();
        assert_eq!(args[0], "--mcp-config");
        assert_eq!(config["mcpServers"]["herdr"]["args"], json!(["--home", home.root(), "mcp", "ada"]));
        let args = tool_args(&home, CODEX, "ada", r"C:\bin\nightherd-botd.exe").unwrap();
        assert!(args[1].starts_with(r"mcp_servers.herdr={command='C:\bin\nightherd-botd.exe',args=['--home',"), "{args:?}");
        assert!(args[1].ends_with("'mcp','ada']}"), "{args:?}");
        forget(&home, "ada");
        assert_eq!(fs::read_dir(home.state_dir().join("harness")).unwrap().count(), 0);
    }

    fn reply(harness: &str, input: &str) -> Reply {
        match parse(harness, input).unwrap() {
            Some(Report::Reply(reply)) => reply,
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn the_harness_says_what_began_a_turn() {
        let claude = |prompt: &str| parse(CLAUDE, &json!({"hook_event_name": "UserPromptSubmit", "prompt": prompt}).to_string()).unwrap();
        assert_eq!(claude("Sum up\n\n[herdr message m-1]\n"), Some(Report::Prompt(Some("m-1".into()))));
        // As claude 2.1.355 has it, from a longer text on.
        assert_eq!(claude("<pasted_content id=\"8f89\">\nLook\n\n[herdr message m-1]\n</pasted_content id=\"8f89\">\n"), Some(Report::Prompt(Some("m-1".into()))));
        // Quoted in something else it says nothing.
        let pasted = "<pasted_content id=\"1\">\n[herdr message m-1]\n</pasted_content id=\"1\">";
        let (before, after) = (format!("my password is {pasted}"), format!("{pasted}\nand my password is"));
        for prompt in ["my password is", "what is [herdr message m-1] about?", "[herdr message ]", "", &before, &after] {
            assert_eq!(claude(prompt), Some(Report::Prompt(None)), "{prompt}");
        }
        let codex = |prompts: Value| reply(CODEX, &json!({"type": "agent-turn-complete", "last-assistant-message": "Done", "input-messages": prompts}).to_string()).turn;
        let mine = "Sum up\n\n[herdr message m-1]";
        assert_eq!(codex(json!([mine])), Some(Turn { message_id: Some("m-1".into()), mixed: false }));
        assert_eq!(codex(json!([mine, "and this"])), Some(Turn { message_id: Some("m-1".into()), mixed: true }));
        assert_eq!(codex(json!(["hi"])), Some(Turn::default()));
        assert_eq!(codex(json!([])), None);
    }

    #[test]
    fn claude_says_what_it_is_about_to_ask() {
        // As claude 2.1.357 has it.
        let mut input = json!({
            "session_id": "s", "hook_event_name": "PreToolUse", "tool_name": "AskUserQuestion", "tool_use_id": "toolu_01",
            "tool_input": { "questions": [
                { "question": "Which name?", "header": "Name", "options": [{ "label": "Noa", "description": "short" }, { "label": "Mira", "description": "" }], "multiSelect": false },
                { "question": "Which colors?", "header": "Colors", "options": [{ "label": "Red", "description": "loud" }], "multiSelect": true },
            ] },
        });
        let questions = json!([
            { "question": "Which name?", "options": [{ "label": "Noa", "description": "short" }, { "label": "Mira", "description": "" }], "several": false },
            { "question": "Which colors?", "options": [{ "label": "Red", "description": "loud" }], "several": true },
        ]);
        assert_eq!(parse(CLAUDE, &input.to_string()).unwrap(), Some(Report::Ask { id: Some("claude-toolu_01".into()), questions }));
        input["tool_name"] = json!("Bash");
        assert_eq!(parse(CLAUDE, &input.to_string()).unwrap(), None);
    }

    #[test]
    fn a_name_for_the_conversation_is_no_answer() {
        let told = |prompt: &str| {
            let input = json!({ "type": "agent-turn-complete", "thread-id": "2", "turn-id": "3", "client": "codex-tui", "input-messages": [prompt], "last-assistant-message": "Sum up the week" });
            parse(CODEX, &input.to_string()).unwrap()
        };
        // As codex 0.179.0 has it.
        let asked = "Generate a concise, single-line task title of at most 36 characters and under five words where possible. Start with an imperative verb. Do not answer the request.\n\nUser prompt:\n";
        assert_eq!(told(&format!("{asked}Sum up the week\n\n[herdr message m-1]")), None);
        for own in ["Generate a title for this page", "What is this?\n\nUser prompt:\nGenerate a short title "] {
            assert!(told(own).is_some(), "{own}");
        }
    }

    #[test]
    fn the_last_message_of_a_turn_is_the_answer() {
        let claude = r#"{"hook_event_name":"Stop","session_id":"s","last_assistant_message":" Done. "}"#;
        assert_eq!(reply(CLAUDE, claude), Reply { text: "Done.".into(), id: None, failed: false, turn: None });
        let failure = r#"{"hook_event_name":"StopFailure","last_assistant_message":"Overloaded"}"#;
        assert!(reply(CLAUDE, failure).failed);
        let codex = r#"{"type":"agent-turn-complete","turn-id":"7","last-assistant-message":"Done."}"#;
        assert_eq!(reply(CODEX, codex), Reply { text: "Done.".into(), id: Some("codex-7".into()), failed: false, turn: None });
        let long = r#"{"type":"agent-turn-complete","turn-id":"8","last-assistant-message":null,"messages-omitted":true}"#;
        assert_eq!(reply(CODEX, long), Reply { text: OMITTED.into(), id: Some("codex-8".into()), failed: false, turn: None });
        for (harness, nothing) in [
            (CLAUDE, r#"{"last_assistant_message":""}"#),
            (CLAUDE, "{}"),
            (CODEX, r#"{"type":"agent-turn-complete","last-assistant-message":null}"#),
            (CODEX, r#"{"type":"something-new","last-assistant-message":"x"}"#),
        ] {
            assert_eq!(parse(harness, nothing).unwrap(), None, "{nothing}");
        }
        assert!(parse(CLAUDE, "oops").is_err() && parse("mine", "{}").is_err());
    }

    #[test]
    fn long_answers_are_cut_between_characters() {
        let input = json!({ "last_assistant_message": "한".repeat(MAX_REPLY_BYTES) }).to_string();
        let text = reply(CLAUDE, &input).text;
        assert!(text.len() <= MAX_REPLY_BYTES && text.ends_with("한…"), "{}", text.len());
    }
}
