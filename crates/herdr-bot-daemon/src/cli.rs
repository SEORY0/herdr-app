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
use herdr_bot_daemon::store::new_message_id;
use herdr_bot_daemon::{BotHome, Request, Response, Service, VERSION, daemon, ipc, time};

const HELP: &str = "\
herdr-botd: persistent bot daemon for the Herdr app fork.

Usage: herdr-botd [--home <dir>] [--hc <file>] <command> [--json]

Daemon
  serve                     listen on the local control endpoint and deliver messages
  status                    ask a running daemon for status
  core ensure               run `herdr-botd serve` in a kept herdr-core terminal,
                            unless it is up; run it again after a reboot
      [--restart]           replace a running one, e.g. after an update
      [--print]             only print the hc command
  core status               whether herdr-core can be reached
  version                   print the daemon version

Bots
  bot create <id> [options] [-- <program> <args>...]
      --name <name>         shown name (default: the id)
      --harness <name>      claude (default), codex, or any name with a program after --
      --model <model>       for claude and codex
      --cwd <dir>           where it works (default: the bot's own directory)
      --label <key=value>   extra terminal label (repeatable)
  bot update <id> [the same options]
                            an empty --model or --cwd clears it, --label key= removes one,
                            --no-command goes back to the harness's own program
  bot list
  bot show <id>
  bot status <id>           its terminal: working, blocked, done, idle, error or unknown
  bot start <id>            start its terminal if it has none
      [--restart]           end the running one first
  bot delete <id>           remove its directory, queue and history
      [--kill]              end its terminal too

Messages
  send <bot> <text>         queue a message; it is typed once the bot is idle or done
  dm <to> <text> --from <bot>
                            the same, from one bot to another
      --client-id <key>     sending the same key again returns the first message
      --now                 try to deliver at once
                            (text - reads standard input)
  queue list [--bot <id>] [--all]
                            undelivered messages; --all: delivered ones too
  queue flush [--bot <id>]  try to deliver now, without waiting out a backoff
  history <bot> [--limit <n>] [--before <seq>]
                            every message and delivery step, oldest first

--json prints one JSON object with \"ok\"; on failure also \"error\" and \"code\".
Exit codes: 0 done, 1 failed, 2 wrong usage.

Without a daemon, commands work on the files directly, and only `send --now`
and `queue flush` deliver.

Home: --home, else $HERDR_BOT_HOME, else $HERDR_APP_HOME/bots, else
~/.config/herdr-app/bots. herdr-core: --hc, else $HERDR_BOT_HC, else found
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
        eprintln!("herdr-botd: {error}\n\nSee herdr-botd --help.");
    } else {
        eprintln!("herdr-botd: {error}");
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
        let deadline = Instant::now() + Duration::from_secs(5);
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
        out(HELP);
        return Ok(());
    }
    if ["version", "--version", "-V"].contains(&command.as_str()) {
        let args = Args::parse(args, &[], &[])?;
        args.exactly([])?;
        if json || args.switch("json") {
            out(&format!("{:#}", json!(Response::ok(json!({ "version": VERSION })))));
        } else {
            out(&format!("herdr-botd {VERSION}"));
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
    let group = ["bot", "queue", "core"].contains(&command.as_str());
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
        ("bot", "status") => bot_status(context, args),
        ("bot", "start") => bot_start(context, args),
        ("bot", "delete") => bot_delete(context, args),
        ("send", _) => send(context, args),
        ("dm", _) => dm(context, args),
        ("queue", "list") => queue_list(context, args),
        ("queue", "flush") => queue_flush(context, args),
        ("history", _) => history(context, args),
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
        format!("herdr-botd {what} {place}")
    });
    Ok(())
}

/// For pasting into a shell: POSIX quoting, or double quotes on Windows.
fn quoted(arg: &str) -> String {
    let safe = |c: char| c.is_ascii_alphanumeric() || "-_=./:\\".contains(c);
    if cfg!(windows) {
        let plain = !arg.is_empty() && arg.chars().all(safe);
        return if plain { arg.into() } else { format!("\"{arg}\"") };
    }
    if !arg.is_empty() && arg.chars().all(|c| safe(c) && c != '\\') {
        arg.into()
    } else {
        format!("'{}'", arg.replace('\'', r"'\''"))
    }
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
    let values = ["name", "harness", "model", "cwd", "label"];
    let args = Args::parse(args, &values, &["no-command"])?;
    context.json |= args.switch("json");
    let [id] = args.exactly(["id"])?;
    let mut request = Request::new(op).with("id", id);
    for name in ["name", "harness"] {
        if let Some(value) = args.value(name) {
            request = request.with(name, value);
        }
    }
    if let Some(model) = args.value("model") {
        request = request.with("model", Some(model).filter(|m| !m.is_empty()));
    }
    if let Some(cwd) = args.value("cwd") {
        // The daemon runs elsewhere: a relative folder is relative to here.
        let cwd = Some(cwd).filter(|c| !c.is_empty()).map(std::path::absolute);
        let cwd = cwd.transpose().map_err(|e| failed("invalid", e))?;
        request = request.with("working_directory", json!(cwd));
    }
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
                format!("{id}\t{name}\t{}\t{queued} queued", word(&b["harness"]))
            })
            .collect();
        for problem in items(&body["problems"]) {
            lines.push(format!("{}\tbroken: {}", word(&problem["id"]), word(&problem["error"])));
        }
        or_else(lines, "no bots; make one with herdr-botd bot create <id>")
    })
}

fn bot_show(context: &mut Context, args: Vec<String>) -> Result<()> {
    let ([id], _) = plain(context, args, ["id"], &[], &[])?;
    context.show(&Request::new("bot.show").with("id", id), |body| {
        let bot = body["bot"].as_object().cloned().unwrap_or_default();
        let lines = bot.iter().map(|(key, value)| format!("{key}: {}", word(value)));
        lines.collect::<Vec<_>>().join("\n")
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
fn message(context: &mut Context, args: Vec<String>, op: &str, to: &str) -> Result<(Request, Args)> {
    let mut args = Args::parse(args, &MESSAGE_VALUES, &["now"])?;
    context.json |= args.switch("json");
    args.positional.extend(args.rest.take().unwrap_or_default());
    let [bot, mut text] = args.exactly(["bot", "text"])?;
    if text == "-" {
        text.clear();
        let read = std::io::stdin().read_to_string(&mut text);
        read.map_err(|e| failed("io", format!("cannot read standard input: {e}")))?;
        text.truncate(text.trim_end().len());
    }
    let mut request = Request::new(op)
        .with(to, bot)
        .with("text", text)
        .with("deliver", args.switch("now"));
    request = match args.value("client-id") {
        Some(key) => request.with("client_id", key),
        // Named here, so a transport that has to ask twice queues it once.
        None => request.with("message_id", new_message_id(time::now_ms())),
    };
    Ok((request, args))
}

fn send(context: &mut Context, args: Vec<String>) -> Result<()> {
    let (request, args) = message(context, args, "message.send", "bot")?;
    if args.value("from").is_some() {
        return usage("--from is for dm");
    }
    queue(context, &request)
}

fn dm(context: &mut Context, args: Vec<String>) -> Result<()> {
    let (request, args) = message(context, args, "dm", "to")?;
    let Some(from) = args.value("from") else {
        return usage("dm needs --from <bot>");
    };
    queue(context, &request.with("from", from))
}

fn queue(context: &Context, request: &Request) -> Result<()> {
    context.show(request, sent)?;
    if context.direct.get() && !context.json {
        eprintln!("herdr-botd: no daemon runs to deliver it; start one with herdr-botd core ensure");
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
    let mut request = Request::new("history.list").with("bot", bot);
    for name in ["limit", "before"] {
        if let Some(value) = args.value(name) {
            let Ok(number) = value.parse::<u64>() else {
                return usage(format!("--{name} needs a number"));
            };
            request = request.with(name, number);
        }
    }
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

    #[test]
    fn printed_commands_can_be_pasted() {
        assert_eq!(quoted("--label"), "--label");
        if cfg!(unix) {
            assert_eq!(quoted("it's here"), r"'it'\''s here'");
            assert_eq!(quoted(""), "''");
        }
    }
}
