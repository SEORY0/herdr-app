//! Commands: each builds one request, sends it to the daemon (or runs it here
//! when no daemon does), and prints the answer.

use serde_json::{Map, Value, json};
use std::cell::Cell;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::AtomicBool;
use std::time::{Duration, Instant};

use herdr_bot_daemon::core::hc::{HcCli, run_args};
use herdr_bot_daemon::service::{ServiceError, ServiceOptions};
use herdr_bot_daemon::shell::quoted;
use herdr_bot_daemon::store::new_message_id;
use herdr_bot_daemon::{BotHome, Request, Response, Service, VERSION, autostart, daemon, ipc, replies, time};

mod background;
mod choices;
mod knowledge;
mod library;
mod mcp;
mod channels;
mod routines;
mod tasks;

const HELP: &str = "\
nightherd-botd: persistent bot daemon for the Nightherd app fork.

Usage: nightherd-botd [--home <dir>] [--hc <file>] <command> [--json]

Daemon
  serve                     listen on the local control endpoint and deliver messages
  status                    ask a running daemon for status
  core ensure               run `nightherd-botd serve` in a kept herdr-core terminal,
                            unless it is up; `autostart on` has it run at login
      [--restart]           replace a running one, e.g. after an update
      [--print]             only print the hc command
  core status               whether herdr-core can be reached
  version                   print the daemon version

Bots
  bot create <id> [options] [-- <program> <args>...]
      --name <name>         shown name (default: the id)
      --harness <name>      claude (default), codex, or any name with a program after --
      --model <model>       for claude and codex
      --autonomy <how>      ask (default): it asks as claude or codex does by itself;
                            edits: it changes files where it works, and asks for the
                            rest; auto: claude's or codex's own reviewer decides what
                            you have to see. From its next start on.
      --cwd <dir>           where it works (default: the bot's own directory)
      --label <key=value>   extra terminal label (repeatable)
      --memory-updates <how>
                            review (default): changes a bot proposes to its memory
                            wait for you; auto: they are made; off: there are none
      --reflect-every <n>   ask it after so many turns what is worth remembering
                            (default 20; 0: never)
      --about <text>        what it is for, in a line: for lists and the main bot
      --color <color>       teal, or #rrggbb: what it is shown in
      --shape <shape>       circle, drop, star...: what it looks like in the app
      --packs <pack,...>    skills of the app that it has beside its own: see library
  bot update <id> [the same options]
                            an empty --model, --cwd, --about, --color, --shape or
                            --packs clears it,
                            --label key= removes one,
                            --no-command goes back to the harness's own program
  bot list
  bot show <id>
  bot status <id>           its terminal: working, blocked, done, idle, error or unknown
  bot context <id>          what it is told of its part, persona, memory and skills
  bot start <id>            start its terminal if it has none
      [--restart]           end the running one first
  bot delete <id>           remove its directory, queue and history
      [--kill]              end its terminal too

Messages
  send <bot> <text>         queue a message; it is typed once the bot is idle or done
  dm <to> <text> --from <bot>
                            the same, from one bot to another
      --ask                 the answer comes back to that bot as a message
      --client-id <key>     sending the same key again returns the first message
      --now                 try to deliver at once
                            (text - reads standard input)
  queue list [--bot <id>] [--all]
                            undelivered messages; --all: delivered ones too
  queue flush [--bot <id>]  try to deliver now, without waiting out a backoff
  history <bot> [--limit <n>] [--before <seq>]
                            every message, delivery step and answer, oldest first
  reply <bot> <text>        record what a bot answered (text - reads standard input);
                            claude and codex do it by themselves. --answers <id>:
                            to the message with [herdr message <id>] at its end
  hook claude|codex <bot>   what they run for that, with their own JSON

Rooms
  room create <id> [options]
                            several bots and you in one conversation
      --name <name>         shown name (default: the id)
      --member <bot>        who is in it (repeatable, or a,b)
      --default-host <bot>  gets your messages that mention nobody
      --max-hops <n>        how long bots may keep answering bots (default 3)
      --max-replies <n>     replies one turn may ask of bots (default 5)
  room update <id> [the same options but --member]
                            an empty --default-host clears it
  room list
  room show <id>
  room delete <id>          remove it with its history; its bots stay
  room join <room> <bot>    (or add-member)
  room leave <room> <bot>   (or remove-member)
  room stop <room> <bot>    take back what the room still has queued for the bot
  room send <room> <text>   record a message and queue it for every member it
                            mentions: @<bot>, @everyone; @user is you
      --from <bot>          a member speaks (default: user)
      --hop <n>             how many bots answered bots before this (default 0)
      --turn-id <id>        the turn this belongs to (default: a new one, or for a
                            bot the one it was last sent)
      --client-id <key>     sending the same key again returns the first message
                            (text - reads standard input)
  room history <room> [--limit <n>] [--before <seq>]
                            messages with each delivery's state, oldest first

%MORE%--json prints one JSON object with \"ok\"; on failure also \"error\" and \"code\".
Exit codes: 0 done, 1 failed, 2 wrong usage.

Without a daemon, commands work on the files directly, and only `send --now`
and `queue flush` deliver.

Home: --home, else $HERDR_BOT_HOME, else $HERDR_APP_HOME/bots, else
~/.config/nightherd/bots. herdr-core: --hc, else $HERDR_BOT_HC, else found
like the desktop app does.
";

enum Failure {
    Usage(String),
    /// A code for programs, and what to tell a person.
    Failed(String, String),
}

fn service_failure(error: impl Into<ServiceError>) -> Failure {
    let error = error.into();
    Failure::Failed(error.code.into(), error.message)
}

type Result<T> = std::result::Result<T, Failure>;

fn usage<T>(message: impl Into<String>) -> Result<T> {
    Err(Failure::Usage(message.into()))
}

fn failed(code: &str, error: impl ToString) -> Failure {
    Failure::Failed(code.into(), error.to_string())
}

/// Runs one command and returns the exit code.
pub fn main(args: Vec<String>) -> i32 {
    // Known early: a usage error is JSON too when asked for.
    let json = args.iter().take_while(|a| *a != "--").any(|a| a == "--json");
    let (code, error, exit) = match run(args) {
        Ok(()) => return 0,
        Err(Failure::Usage(error)) => ("usage".to_owned(), error, 2),
        Err(Failure::Failed(code, error)) => (code, error, 1),
    };
    if json {
        out(&format!("{:#}", json!(Response::err(&code, error))));
    } else if exit == 2 {
        eprintln!("nightherd-botd: {error}\n\nSee nightherd-botd --help.");
    } else {
        eprintln!("nightherd-botd: {error}");
    }
    exit
}

/// Prints a line; a reader that went away is no reason to panic.
fn out(text: &str) {
    let _ = writeln!(std::io::stdout(), "{}", text.trim_end());
}

struct Context {
    home: BotHome,
    hc: Option<PathBuf>,
    json: bool,
    /// Whether the last request ran here because no daemon does.
    direct: Cell<bool>,
}

impl Context {
    fn core(&self) -> HcCli {
        match &self.hc {
            Some(hc) => HcCli::new(Some(hc.clone())),
            None => HcCli::from_env(),
        }
    }

    /// The daemon's answer, or without one this process's own. The store's lock
    /// decides: whoever is refused it asks the other again.
    fn ask(&self, request: &Request) -> Result<Value> {
        let deadline = Instant::now() + Duration::from_secs(15);
        let response = loop {
            match ipc::call(&self.home, request) {
                Ok(response) => break response,
                Err(e) if ipc::nobody_listens(&e) => {}
                Err(e) => return Err(failed("daemon", format!("the daemon did not answer: {e}"))),
            }
            let options = ServiceOptions {
                lock_wait: Duration::from_millis(100),
                ..Default::default()
            };
            match Service::open(&self.home, Arc::new(self.core()), options) {
                Ok(service) => {
                    self.direct.set(true);
                    break service.handle(request);
                }
                Err(e)
                    if e.kind() == std::io::ErrorKind::ResourceBusy
                        && Instant::now() < deadline => {}
                Err(e) => return Err(service_failure(e)),
            }
        };
        body(response)
    }

    /// Prints the answer as JSON, or in words.
    fn show(&self, request: &Request, words: impl FnOnce(&Value) -> String) -> Result<()> {
        let body = self.ask(request)?;
        self.print(body, words);
        Ok(())
    }

    fn print(&self, body: Value, words: impl FnOnce(&Value) -> String) {
        if self.json {
            out(&format!("{:#}", json!(Response::ok(body))));
        } else {
            out(&words(&body));
        }
    }
}

fn body(response: Response) -> Result<Value> {
    if response.ok {
        return Ok(response.body);
    }
    Err(Failure::Failed(
        response.code.unwrap_or_else(|| "failed".into()),
        response.error.unwrap_or_else(|| "the request failed".into()),
    ))
}

/// A command's arguments, split by what the command takes.
#[derive(Debug, Default)]
struct Args {
    positional: Vec<String>,
    values: Vec<(String, String)>,
    switches: Vec<String>,
    /// After `--`.
    rest: Option<Vec<String>>,
}

impl Args {
    fn parse(args: Vec<String>, values: &[&str], switches: &[&str]) -> Result<Self> {
        let mut parsed = Self::default();
        let mut args = args.into_iter();
        while let Some(arg) = args.next() {
            if arg == "--" {
                parsed.rest = Some(args.collect());
                break;
            }
            let Some(flag) = arg.strip_prefix("--") else {
                parsed.positional.push(arg);
                continue;
            };
            let (name, inline) = match flag.split_once('=') {
                Some((name, value)) => (name, Some(value.to_owned())),
                None => (flag, None),
            };
            if values.contains(&name) {
                let Some(value) = inline.or_else(|| args.next()) else {
                    return usage(format!("--{name} needs a value"));
                };
                parsed.values.push((name.to_owned(), value));
            } else if inline.is_none() && (switches.contains(&name) || name == "json") {
                parsed.switches.push(name.to_owned());
            } else {
                return usage(format!("unknown option {arg:?}"));
            }
        }
        Ok(parsed)
    }

    fn exactly<const N: usize>(&self, names: [&str; N]) -> Result<[String; N]> {
        <[String; N]>::try_from(self.positional.clone()).or_else(|given| {
            usage(match names.get(given.len()) {
                Some(missing) => format!("missing <{missing}>"),
                None => format!("unexpected argument {:?}", given[N]),
            })
        })
    }

    fn no_rest(&self) -> Result<()> {
        match &self.rest {
            Some(_) => usage("nothing can follow -- here"),
            None => Ok(()),
        }
    }

    fn value(&self, name: &str) -> Option<&str> {
        let mut values = self.values.iter().rev();
        values.find(|(n, _)| n == name).map(|(_, v)| v.as_str())
    }

    fn switch(&self, name: &str) -> bool {
        self.switches.iter().any(|s| s == name)
    }
}

fn run(mut args: Vec<String>) -> Result<()> {
    let (mut home, mut hc, mut json) = (None, None, false);
    loop {
        let place = match args.first().map(String::as_str) {
            Some("--home") => &mut home,
            Some("--hc") => &mut hc,
            Some("--json") => {
                args.remove(0);
                json = true;
                continue;
            }
            _ => break,
        };
        if args.len() < 2 {
            return usage(format!("{} needs a value", args[0]));
        }
        *place = Some(PathBuf::from(args.remove(1)));
        args.remove(0);
    }
    let command = if args.is_empty() { "help".into() } else { args.remove(0) };
    let asks_help = |a: &String| a == "--help" || a == "-h";
    if ["help", "--help", "-h"].contains(&command.as_str())
        || args.iter().take_while(|a| *a != "--").any(asks_help)
    {
        out(&HELP.replace("%MORE%", &format!("{}\n{}\n{}\n{}\n{}\n{}\n{}\n", choices::HELP, knowledge::HELP, library::HELP, tasks::HELP, routines::HELP, channels::HELP, background::HELP)));
        return Ok(());
    }
    if ["version", "--version", "-V"].contains(&command.as_str()) {
        let args = Args::parse(args, &[], &[])?;
        args.exactly([])?;
        if json || args.switch("json") {
            out(&format!("{:#}", json!(Response::ok(json!({ "version": VERSION })))));
        } else {
            out(&format!("nightherd-botd {VERSION}"));
        }
        return Ok(());
    }
    let home = match home {
        Some(root) => BotHome::at(&root),
        None => BotHome::resolve(),
    };
    let mut context = Context {
        home: home.map_err(|e| failed("home", e))?,
        hc,
        json,
        direct: Cell::new(false),
    };
    let group = ["bot", "choice", "queue", "room", "core", "soul", "memory", "skill", "change", "library", "task", "routine", "channel", "settings", "autostart"].contains(&command.as_str());
    let action = if group && !args.is_empty() { args.remove(0) } else { String::new() };
    let context = &mut context;
    match (command.as_str(), action.as_str()) {
        ("serve", _) => serve(context, args),
        ("status", _) => status(context, args),
        ("core", "ensure") => core_ensure(context, args),
        ("core", "status") => core_status(context, args),
        ("bot", "create") => bot_write(context, args, "bot.create"),
        ("bot", "update") => bot_write(context, args, "bot.update"),
        ("bot", "list") => bot_list(context, args),
        ("bot", "show") => bot_show(context, args),
        ("bot", "context") => bot_context(context, args),
        ("bot", "status") => bot_status(context, args),
        ("bot", "start") => bot_start(context, args),
        ("bot", "delete") => bot_delete(context, args),
        ("send", _) => send(context, args),
        ("dm", _) => dm(context, args),
        ("choice", _) => choices::run(context, &action, args),
        ("queue", "list") => queue_list(context, args),
        ("queue", "flush") => queue_flush(context, args),
        ("history", _) => history(context, args),
        ("reply", _) => reply(context, args),
        ("hook", _) => hook(context, args),
        ("room", "create") => room_write(context, args, "room.create"),
        ("room", "update") => room_write(context, args, "room.update"),
        ("room", "list") => room_list(context, args),
        ("room", "show") => room_show(context, args),
        ("room", "delete") => room_delete(context, args),
        ("room", "join" | "add-member") => room_member(context, args, "room.member.add"),
        ("room", "leave" | "remove-member") => room_member(context, args, "room.member.remove"),
        ("room", "stop") => room_member(context, args, "room.member.stop"),
        ("room", "send") => room_send(context, args),
        ("room", "history") => room_history(context, args),
        ("soul" | "memory" | "skill" | "change", _) => knowledge::run(context, &command, &action, args),
        ("library", _) => library::run(context, &action, args),
        ("task", _) => tasks::run(context, &action, args),
        ("routine", _) => routines::run(context, &action, args),
        ("channel", _) => channels::run(context, &action, args),
        ("overview", _) => background::overview(context, args),
        ("activity", _) => background::activity(context, args),
        ("settings", _) => background::settings(context, &action, args),
        ("autostart", _) => background::autostart(context, &action, args),
        ("mcp", _) => mcp::run(context, args),
        (_, "") if group => usage(format!("{command} needs a subcommand")),
        _ if group => usage(format!("unknown command \"{command} {action}\"")),
        _ => usage(format!("unknown argument {command:?}")),
    }
}

/// Parses a command that takes nothing after `--`.
fn plain<const N: usize>(
    context: &mut Context,
    args: Vec<String>,
    names: [&str; N],
    values: &[&str],
    switches: &[&str],
) -> Result<([String; N], Args)> {
    let args = Args::parse(args, values, switches)?;
    args.no_rest()?;
    context.json |= args.switch("json");
    Ok((args.exactly(names)?, args))
}

// Daemon

fn serve(context: &mut Context, args: Vec<String>) -> Result<()> {
    plain(context, args, [], &[], &[])?;
    // Ends with the process: deliveries cut short are recovered on the next start.
    let stop = Arc::new(AtomicBool::new(false));
    ipc::serve(&context.home, Arc::new(context.core()), stop).map_err(|e| failed("serve", e))
}

/// Always JSON, as it was before `--json` existed.
fn status(context: &mut Context, args: Vec<String>) -> Result<()> {
    plain(context, args, [], &[], &[])?;
    let response = ipc::call(&context.home, &Request::new("status")).map_err(|e| {
        let endpoint = ipc::Endpoint::for_home(&context.home).display();
        failed("not_running", format!("daemon is not running at {endpoint}: {e}"))
    })?;
    context.json = true;
    context.print(body(response)?, |_| String::new());
    Ok(())
}

fn core_ensure(context: &mut Context, args: Vec<String>) -> Result<()> {
    let (_, args) = plain(context, args, [], &[], &["restart", "print"])?;
    let core = context.core();
    let exe = std::env::current_exe().map_err(|e| failed("io", e))?;
    let located = core.locate();
    let hc = located.as_ref().ok().map(|info| info.hc.as_path());
    let launch = daemon::launch(&context.home, &exe, hc);
    let mut command = vec![hc.unwrap_or(Path::new("hc")).to_string_lossy().into_owned()];
    command.extend(run_args(&launch).iter().map(|a| a.to_string_lossy().into_owned()));
    if args.switch("print") {
        let line: Vec<String> = command.iter().map(|arg| quoted(arg)).collect();
        context.print(json!({ "command": command }), |_| line.join(" "));
        return Ok(());
    }
    let restart = args.switch("restart");
    let ensured = daemon::ensure(&context.home, &core, &launch, restart, daemon::START_WAIT)
        .map_err(service_failure)?;
    let mut answer = json!(ensured);
    answer["command"] = json!(command);
    context.print(answer, |_| {
        let place = match &ensured.terminal {
            Some(terminal) => format!("in {terminal}"),
            None => "outside herdr-core".into(),
        };
        let what = if ensured.started { "started" } else { "already running" };
        format!("nightherd-botd {what} {place}")
    });
    Ok(())
}

fn core_status(context: &mut Context, args: Vec<String>) -> Result<()> {
    plain(context, args, [], &[], &[])?;
    context.show(&Request::new("core.status"), |body| {
        let core = &body["core"];
        match core["version"].as_str() {
            Some(version) => format!("{version} at {}", word(&core["hc"])),
            None => format!("unavailable: {}", word(&core["error"])),
        }
    })
}

// Bots

fn bot_write(context: &mut Context, args: Vec<String>, op: &str) -> Result<()> {
    let values = ["name", "harness", "model", "autonomy", "cwd", "label", "memory-updates", "reflect-every", "about", "color", "shape", "packs"];
    let args = Args::parse(args, &values, &["no-command"])?;
    context.json |= args.switch("json");
    let [id] = args.exactly(["id"])?;
    let mut request = by_caller(Request::new(op).with("id", id));
    for name in ["name", "harness", "autonomy"] {
        if let Some(value) = args.value(name) {
            request = request.with(name, value);
        }
    }
    for name in ["model", "about", "color", "shape"] {
        if let Some(value) = args.value(name) {
            request = request.with(name, Some(value).filter(|v| !v.is_empty()));
        }
    }
    if let Some(cwd) = args.value("cwd") {
        // The daemon runs elsewhere: a relative folder is relative to here.
        let cwd = Some(cwd).filter(|c| !c.is_empty()).map(std::path::absolute);
        let cwd = cwd.transpose().map_err(|e| failed("invalid", e))?;
        request = request.with("working_directory", json!(cwd));
    }
    if let Some(packs) = args.value("packs") {
        request = request.with("packs", json!(packs.split(',').map(str::trim).filter(|pack| !pack.is_empty()).collect::<Vec<_>>()));
    }
    if let Some(updates) = args.value("memory-updates") {
        request = request.with("memory_updates", updates);
    }
    request = numbers(request, &args, &[("reflect-every", "reflect_every")])?;
    match (&args.rest, args.switch("no-command")) {
        (Some(_), true) => return usage("--no-command and a program after --"),
        (Some(command), false) => request = request.with("command", json!(command)),
        (None, true) => request = request.with("command", Value::Null),
        (None, false) => {}
    }
    let mut labels = Map::new();
    for (_, label) in args.values.iter().filter(|(name, _)| name == "label") {
        let Some((key, value)) = label.split_once('=') else {
            return usage(format!("--label {label:?} is not key=value"));
        };
        labels.insert(key.into(), value.into());
    }
    if !labels.is_empty() {
        request = request.with("labels", labels);
    }
    let done = if op == "bot.create" { "created" } else { "updated" };
    context.show(&request, |body| {
        let bot = &body["bot"];
        format!("{done} {} in {}", word(&bot["id"]), word(&bot["directory"]))
    })
}

fn bot_list(context: &mut Context, args: Vec<String>) -> Result<()> {
    plain(context, args, [], &[], &[])?;
    context.show(&Request::new("bot.list"), |body| {
        let mut lines: Vec<String> = items(&body["bots"])
            .map(|b| {
                let (id, name) = (word(&b["id"]), word(&b["name"]));
                let queued = &b["queue"]["queued"];
                let main = if b["primary"] == true { "\tthe main bot" } else { "" };
                format!("{id}\t{name}\t{}\t{queued} queued{main}", word(&b["harness"]))
            })
            .collect();
        for problem in items(&body["problems"]) {
            lines.push(format!("{}\tbroken: {}", word(&problem["id"]), word(&problem["error"])));
        }
        or_else(lines, "no bots; make one with nightherd-botd bot create <id>")
    })
}

fn bot_show(context: &mut Context, args: Vec<String>) -> Result<()> {
    let ([id], _) = plain(context, args, ["id"], &[], &[])?;
    context.show(&Request::new("bot.show").with("id", id), |body| {
        fields(&body["bot"])
    })
}

fn bot_context(context: &mut Context, args: Vec<String>) -> Result<()> {
    let ([id], _) = plain(context, args, ["id"], &[], &[])?;
    context.show(&Request::new("context.show").with("bot", id), |body| {
        let mut lines = vec![word(&body["text"]).trim_end().to_owned()];
        lines.extend(items(&body["held"]).map(|s| format!("({} was edited and waits for you; the text from before is used)", word(s))));
        lines.extend(items(&body["problems"]).map(|p| format!("({} cannot be used: {})", word(&p["id"]), word(&p["error"]))));
        or_else(lines.into_iter().filter(|l| !l.is_empty()).collect(), "nothing: no persona, memory or skills")
    })
}

fn bot_status(context: &mut Context, args: Vec<String>) -> Result<()> {
    let ([id], _) = plain(context, args, ["id"], &[], &[])?;
    context.show(&Request::new("bot.status").with("id", id), |body| {
        terminal(&body["terminal"])
    })
}

fn bot_start(context: &mut Context, args: Vec<String>) -> Result<()> {
    let ([id], args) = plain(context, args, ["id"], &[], &["restart"])?;
    let request = Request::new("bot.start")
        .with("id", id)
        .with("restart", args.switch("restart"));
    context.show(&request, |body| {
        let how = if body["started"] == true { "started" } else { "already running" };
        format!("{how}: {}", terminal(&body["terminal"]))
    })
}

fn bot_delete(context: &mut Context, args: Vec<String>) -> Result<()> {
    let ([id], args) = plain(context, args, ["id"], &[], &["kill"])?;
    let request = Request::new("bot.delete")
        .with("id", id)
        .with("kill_terminal", args.switch("kill"));
    context.show(&request, |body| format!("deleted {}", word(&body["deleted"])))
}

// Messages

const MESSAGE_VALUES: [&str; 2] = ["client-id", "from"];

/// `<bot> <text>`, where the text may follow `--` to start with dashes.
fn message(
    context: &mut Context,
    args: Vec<String>,
    op: &str,
    to: &str,
    values: &[&str],
    switches: &[&str],
) -> Result<(Request, Args)> {
    let mut args = Args::parse(args, values, switches)?;
    context.json |= args.switch("json");
    args.positional.extend(args.rest.take().unwrap_or_default());
    let [recipient, text] = args.exactly([to, "text"])?;
    let text = or_stdin(text)?;
    let mut request = Request::new(op).with(to, recipient).with("text", text);
    if switches.contains(&"now") {
        request = request.with("deliver", args.switch("now"));
    }
    request = match args.value("client-id") {
        Some(key) => request.with("client_id", key),
        // Named here, so a transport that has to ask twice queues it once.
        None => request.with("message_id", new_message_id(time::now_ms())),
    };
    Ok((request, args))
}

/// `-` is standard input.
fn or_stdin(mut text: String) -> Result<String> {
    if text == "-" {
        text.clear();
        let read = std::io::stdin().read_to_string(&mut text);
        read.map_err(|e| failed("io", format!("cannot read standard input: {e}")))?;
        text.truncate(text.trim_end().len());
    }
    Ok(text)
}

/// Says which core terminal asks, for what only the person may do.
fn by_caller(request: Request) -> Request {
    let caller = std::env::var("HC_TERMINAL_ID").ok().filter(|id| !id.is_empty());
    request.with("caller", caller)
}

fn send(context: &mut Context, args: Vec<String>) -> Result<()> {
    let (request, args) = message(context, args, "message.send", "bot", &MESSAGE_VALUES, &["now"])?;
    if args.value("from").is_some() {
        return usage("--from is for dm");
    }
    queue(context, &request, sent)
}

fn dm(context: &mut Context, args: Vec<String>) -> Result<()> {
    let (request, args) = message(context, args, "dm", "to", &MESSAGE_VALUES, &["now", "ask"])?;
    let Some(from) = args.value("from") else {
        return usage("dm needs --from <bot>");
    };
    let mut request = request.with("from", from);
    if args.switch("ask") {
        request = request.with("ask", true);
    }
    queue(context, &request, sent)
}

fn reply(context: &mut Context, args: Vec<String>) -> Result<()> {
    let (mut request, args) = message(context, args, "bot.reply", "bot", &["answers"], &[])?;
    if let Some(id) = args.value("answers") {
        request = request.with("answers", id);
    }
    // Its answers have no key of their own.
    request.params.remove("client_id");
    context.show(&request, |body| word(&body["message_id"]))
}

/// Run by a harness at the begin and the end of a turn, and when it would ask the person something.
/// Whatever goes wrong here must not trouble it, so this only complains on standard error. It prints
/// something only when such a question is in the chat instead.
fn hook(context: &mut Context, args: Vec<String>) -> Result<()> {
    let ([harness, bot], input) = match &args[..] {
        [harness, bot] => ([harness, bot], None),
        [harness, bot, input] => ([harness, bot], Some(input.clone())),
        _ => return usage("hook needs a harness and a bot"),
    };
    let input = input.map_or_else(|| std::io::read_to_string(std::io::stdin()), Ok);
    let input = input.map_err(|e| e.to_string());
    let done = input.and_then(|input| replies::parse(harness, &input)).and_then(|report| {
        let request = match report {
            None => return Ok(()),
            Some(replies::Report::Ask { id, questions }) => choices::ask(bot, questions, id),
            Some(replies::Report::Prompt(id)) => Request::new("bot.prompt").with("bot", bot.as_str()).with("message_id", id),
            Some(replies::Report::Reply(reply)) => {
                let mut request = Request::new("bot.reply").with("bot", bot.as_str()).with("text", reply.text).with("message_id", reply.id);
                if reply.failed {
                    request = request.with("failed", true);
                }
                if let Some(turn) = reply.turn {
                    request = request.with("answers", turn.message_id.unwrap_or_default()).with("mixed", turn.mixed);
                }
                request
            }
        };
        let done = context.ask(&request).map_err(|e| match e {
            Failure::Usage(error) | Failure::Failed(_, error) => error,
        })?;
        if done["choices"].is_array() {
            out(&replies::instead(choices::SHOWN));
        }
        Ok(())
    });
    if let Err(error) = done {
        eprintln!("nightherd-botd: what {bot} said was not recorded: {error}");
    }
    Ok(())
}

fn queue(context: &Context, request: &Request, words: fn(&Value) -> String) -> Result<()> {
    context.show(request, words)?;
    if context.direct.get() && !context.json {
        eprintln!("nightherd-botd: no daemon runs to deliver it; start one with nightherd-botd core ensure");
    }
    Ok(())
}

fn sent(body: &Value) -> String {
    let mut text = line(&body["message"]);
    if body["duplicate"] == true {
        text.push_str(" (sent before)");
    }
    if body["delivery"].is_object() {
        text = format!("{text}\n{}", flushed(&body["delivery"]));
    }
    text
}

fn queue_list(context: &mut Context, args: Vec<String>) -> Result<()> {
    let (_, args) = plain(context, args, [], &["bot"], &["all"])?;
    let request = Request::new("queue.list")
        .with("bot", args.value("bot"))
        .with("all", args.switch("all"));
    context.show(&request, |body| {
        let lines = items(&body["messages"]).map(|m| format!("{}: {}", line(m), brief(m)));
        or_else(lines.collect(), "nothing queued")
    })
}

fn queue_flush(context: &mut Context, args: Vec<String>) -> Result<()> {
    let (_, args) = plain(context, args, [], &["bot"], &[])?;
    let request = Request::new("queue.flush").with("bot", args.value("bot"));
    context.show(&request, |body| {
        or_else(items(&body["results"]).map(flushed).collect(), "no bots")
    })
}

fn history(context: &mut Context, args: Vec<String>) -> Result<()> {
    let ([bot], args) = plain(context, args, ["bot"], &["limit", "before"], &[])?;
    let request = Request::new("history.list").with("bot", bot);
    let request = numbers(request, &args, &[("limit", "limit"), ("before", "before")])?;
    context.show(&request, |body| {
        let lines = items(&body["entries"]).map(|e| {
            let message = &e["message"];
            let (at, event) = (word(&e["at"]), word(&e["event"]));
            let mut line = format!("{}\t{at}\t{event}\t{}", e["seq"], word(&message["message_id"]));
            if message["text"].is_string() {
                let (from, to) = (word(&message["from"]), word(&message["bot"]));
                line.push_str(&format!("\t{from} -> {to}: {}", brief(message)));
            } else if message["last_error"].is_string() {
                line.push_str(&format!("\t{}", word(&message["last_error"])));
            }
            line
        });
        or_else(lines.collect(), "no messages")
    })
}

/// Adds options that are numbers under the names the request has for them.
fn numbers(mut request: Request, args: &Args, names: &[(&str, &str)]) -> Result<Request> {
    for (option, param) in names {
        if let Some(value) = args.value(option) {
            let Ok(number) = value.parse::<u64>() else {
                return usage(format!("--{option} needs a number"));
            };
            request = request.with(param, number);
        }
    }
    Ok(request)
}

// Rooms

fn room_write(context: &mut Context, args: Vec<String>, op: &str) -> Result<()> {
    let create = op == "room.create";
    let mut values = vec!["name", "default-host", "max-hops", "max-replies"];
    if create {
        values.push("member");
    }
    let ([id], args) = plain(context, args, ["id"], &values, &[])?;
    let mut request = Request::new(op).with("id", id);
    if let Some(name) = args.value("name") {
        request = request.with("name", name);
    }
    if let Some(host) = args.value("default-host") {
        request = request.with("default_host", Some(host).filter(|h| !h.is_empty()));
    }
    if create {
        let members = args.values.iter().filter(|(name, _)| name == "member");
        let members = members.flat_map(|(_, bots)| bots.split(',')).map(str::trim);
        let members: Vec<&str> = members.filter(|bot| !bot.is_empty()).collect();
        request = request.with("members", members);
    }
    let limits = [("max-hops", "max_hops"), ("max-replies", "max_replies_per_turn")];
    let request = numbers(request, &args, &limits)?;
    let done = if create { "created" } else { "updated" };
    context.show(&request, |body| format!("{done} {}", room_line(&body["room"])))
}

fn room_list(context: &mut Context, args: Vec<String>) -> Result<()> {
    plain(context, args, [], &[], &[])?;
    context.show(&Request::new("room.list"), |body| {
        let mut lines: Vec<String> = items(&body["rooms"]).map(room_line).collect();
        for problem in items(&body["problems"]) {
            lines.push(format!("{}\tbroken: {}", word(&problem["id"]), word(&problem["error"])));
        }
        or_else(lines, "no rooms; make one with nightherd-botd room create <id> --member <bot>")
    })
}

fn room_show(context: &mut Context, args: Vec<String>) -> Result<()> {
    let ([id], _) = plain(context, args, ["id"], &[], &[])?;
    context.show(&Request::new("room.show").with("id", id), |body| fields(&body["room"]))
}

fn room_delete(context: &mut Context, args: Vec<String>) -> Result<()> {
    let ([id], _) = plain(context, args, ["id"], &[], &[])?;
    let request = Request::new("room.delete").with("id", id);
    context.show(&request, |body| format!("deleted {}", word(&body["deleted"])))
}

/// Joining, leaving and stopping.
fn room_member(context: &mut Context, args: Vec<String>, op: &str) -> Result<()> {
    let ([room, bot], _) = plain(context, args, ["room", "bot"], &[], &[])?;
    let request = Request::new(op).with("room", room).with("bot", bot.as_str());
    context.show(&request, |body| {
        let cancelled = items(&body["cancelled"]).count();
        let mut line = match op {
            "room.member.stop" => format!("stopped {bot}: {cancelled} cancelled"),
            _ => room_line(&body["room"]),
        };
        if body["terminal"].is_object() {
            line.push_str(&format!("; its terminal is {}", terminal(&body["terminal"])));
        }
        line
    })
}

fn room_send(context: &mut Context, args: Vec<String>) -> Result<()> {
    let values = ["client-id", "from", "hop", "turn-id"];
    let (mut request, args) = message(context, args, "room.send", "room", &values, &[])?;
    for (option, param) in [("from", "from"), ("turn-id", "turn_id")] {
        if let Some(value) = args.value(option) {
            request = request.with(param, value);
        }
    }
    let request = numbers(request, &args, &[("hop", "hop")])?;
    queue(context, &request, |body| {
        let message = &body["message"];
        let mut line = format!("{} {}", word(&message["message_id"]), reached(message));
        if body["duplicate"] == true {
            line.push_str(" (sent before)");
        }
        for name in items(&message["mentions"]["unknown"]) {
            line.push_str(&format!("\n@{} is not a member", word(name)));
        }
        line
    })
}

fn room_history(context: &mut Context, args: Vec<String>) -> Result<()> {
    let ([room], args) = plain(context, args, ["room"], &["limit", "before"], &[])?;
    let request = Request::new("room.history").with("room", room);
    let request = numbers(request, &args, &[("limit", "limit"), ("before", "before")])?;
    context.show(&request, |body| {
        let lines = items(&body["messages"]).map(|m| {
            let (at, from) = (word(&m["created_at"]), word(&m["from"]));
            format!("{}\t{at}\t{from}: {}\t{}", m["seq"], brief(m), reached(m))
        });
        or_else(lines.collect(), "no messages")
    })
}

// Words

fn items(list: &Value) -> impl Iterator<Item = &Value> {
    list.as_array().into_iter().flatten()
}

fn or_else(lines: Vec<String>, empty: &str) -> String {
    if lines.is_empty() { empty.into() } else { lines.join("\n") }
}

/// A string without its quotes; anything else as JSON.
fn word(value: &Value) -> String {
    value.as_str().map_or_else(|| value.to_string(), str::to_owned)
}

/// An object, one field to a line.
fn fields(object: &Value) -> String {
    let fields = object.as_object().into_iter().flatten();
    let lines = fields.map(|(key, value)| format!("{key}: {}", word(value)));
    lines.collect::<Vec<_>>().join("\n")
}

fn room_line(room: &Value) -> String {
    let members = items(&room["members"]).map(word).collect::<Vec<_>>().join(", ");
    let members = if members.is_empty() { "nobody".into() } else { members };
    format!("{}\t{}\t{members}", word(&room["id"]), word(&room["name"]))
}

/// Whom a room message went to, and how far it got.
fn reached(message: &Value) -> String {
    let targets = items(&message["targets"]).map(|t| {
        let mut text = format!("{} {}", word(&t["bot"]), word(&t["state"]));
        for key in ["reason", "last_error"] {
            if t[key].is_string() {
                text.push_str(&format!(" ({})", word(&t[key])));
            }
        }
        text
    });
    let targets = targets.collect::<Vec<_>>().join(", ");
    if targets.is_empty() { "to nobody".into() } else { format!("to {targets}") }
}

fn terminal(terminal: &Value) -> String {
    if terminal.is_null() {
        return "no terminal".into();
    }
    format!("{} {}", word(&terminal["address"]), word(&terminal["status"]))
}

fn line(message: &Value) -> String {
    let (id, bot) = (word(&message["message_id"]), word(&message["bot"]));
    let mut line = format!("{id} to {bot} {}", word(&message["state"]));
    if message["last_error"].is_string() {
        line.push_str(&format!(" ({})", word(&message["last_error"])));
    }
    line
}

/// The start of a message on one line.
fn brief(message: &Value) -> String {
    let text = word(&message["text"]);
    let first = text.lines().next().unwrap_or_default();
    let mut brief: String = first.chars().take(80).collect();
    if brief.len() < text.len() {
        brief.push('…');
    }
    brief
}

fn flushed(result: &Value) -> String {
    let mut line = format!("{}: {}", word(&result["bot"]), word(&result["outcome"]));
    if result["terminal"].is_object() {
        line.push_str(&format!(" ({})", terminal(&result["terminal"])));
    }
    if result["error"].is_string() {
        line.push_str(&format!(": {}", word(&result["error"])));
    }
    line
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(args: &[&str]) -> Result<Args> {
        let args = args.iter().map(|a| a.to_string()).collect();
        Args::parse(args, &["name", "label"], &["now"])
    }

    #[test]
    fn options_and_arguments_mix_until_the_dashes() {
        let args = parse(&["a", "--name=x", "--label", "k=v", "--now", "b", "--", "--name", "c"]);
        let args = args.ok().unwrap();
        assert_eq!(args.positional, ["a", "b"]);
        assert_eq!(args.value("name"), Some("x"));
        assert_eq!(args.value("label"), Some("k=v"));
        assert!(args.switch("now"));
        assert_eq!(args.rest.unwrap(), ["--name", "c"]);
        for bad in [&["--nope"][..], &["--name"], &["--now=1"]] {
            assert!(matches!(parse(bad), Err(Failure::Usage(_))), "{bad:?}");
        }
    }
}
