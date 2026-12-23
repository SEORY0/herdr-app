//! `channel`: people outside who may talk to bots, and what goes out to them.

use super::*;
use herdr_bot_daemon::channels::Messenger;
use herdr_bot_daemon::channels::secrets::Secrets;
use std::io::{BufRead, IsTerminal};

pub(super) const HELP: &str = "\
Channels (see Phase 6 in docs/bot-architecture.md for setting up Slack)
  channel connect slack [<id>]
                            connect a Slack app by Socket Mode (default id: slack).
                            The tokens come from HERDR_SLACK_APP_TOKEN and
                            HERDR_SLACK_BOT_TOKEN, or are asked for (one a line on
                            standard input). Again with new ones to replace them
  channel link <channel id> --bot <bot>|--room <room> --allow <id,...> [options]
                            who reads what is written there, and who may write
      --as <name>           how you and bots call it (default: the channel's id)
      --on <id>             the connection, if there are several
      --thread <ts>         only this thread
      --mention-only        only what mentions the app, and what follows in that thread
      --notices             how the bot's routines ended is posted there too
      --per-hour <n>        messages taken in an hour (default 30)
  channel allow <name> <id,...>
                            who may write there, in place of who could
  channel unlink <name>
  channel list              connections, links, who was turned away, what waits for you
  channel send <name> <text>
                            post there; a bot's waits until you approve it
  channel outbox [--all] [--bot <bot>] [--link <name>] [--limit <n>]
                            what wants to go out or could not; --all: what did, too
  channel approve <id>      send it, or send it again
  channel reject <id>
  channel disconnect <id>   forget it, with its links, messages and tokens
";

pub(super) fn run(context: &mut Context, action: &str, args: Vec<String>) -> Result<()> {
    let link = |body: &Value| link_line(&body["link"]);
    match action {
        "connect" => connect(context, args),
        "disconnect" => {
            let ([id], _) = plain(context, args, ["id"], &[], &[])?;
            context.show(&by_caller(Request::new("channel.disconnect").with("id", id)), |body| format!("deleted {}", word(&body["deleted"])))
        }
        "link" => {
            let values = ["bot", "room", "allow", "as", "on", "thread", "per-hour"];
            let ([channel], args) = plain(context, args, ["channel"], &values, &["mention-only", "notices"])?;
            let on = match args.value("on") {
                Some(on) => on.to_owned(),
                None => the_only_one(context)?,
            };
            let allow = ids(args.value("allow").unwrap_or_default());
            let mut request = Request::new("channel.link").with("channel", channel).with("connection", on).with("allow", allow);
            for (option, param) in [("bot", "bot"), ("room", "room"), ("as", "name"), ("thread", "thread")] {
                request = request.with(param, args.value(option));
            }
            request = numbers(request, &args, &[("per-hour", "per_hour")])?;
            let request = request.with("mention_only", args.switch("mention-only")).with("notices", args.switch("notices"));
            context.show(&by_caller(request), link)
        }
        "allow" => {
            let ([name, allow], _) = plain(context, args, ["name", "ids"], &[], &[])?;
            context.show(&by_caller(Request::new("channel.allow").with("name", name).with("allow", ids(&allow))), link)
        }
        "unlink" => {
            let ([name], _) = plain(context, args, ["name"], &[], &[])?;
            context.show(&by_caller(Request::new("channel.unlink").with("name", name)), |body| format!("unlinked {}", word(&body["link"]["name"])))
        }
        "list" => {
            plain(context, args, [], &[], &[])?;
            context.show(&Request::new("channel.list"), |body| {
                let mut lines: Vec<String> = items(&body["connections"]).flat_map(connection_lines).collect();
                lines.extend(items(&body["waiting"]).map(|out| format!("waits for you\t{}", out_line(out))));
                or_else(lines, "no channels; connect one with nightherd-botd channel connect slack")
            })
        }
        "send" => {
            let (mut request, _) = message(context, args, "channel.send", "link", &["client-id"], &[])?;
            // The key that makes it one message when it is asked for twice.
            if let Some(key) = request.params.remove("message_id") {
                request.params.insert("client_id".into(), key);
            }
            context.show(&by_caller(request), |body| out_line(&body["message"]))
        }
        "outbox" => {
            let (_, args) = plain(context, args, [], &["bot", "link", "limit"], &["all"])?;
            let request = Request::new("channel.outbox").with("bot", args.value("bot")).with("link", args.value("link")).with("all", args.switch("all"));
            let request = numbers(request, &args, &[("limit", "limit")])?;
            context.show(&request, |body| or_else(items(&body["messages"]).map(out_line).collect(), "nothing"))
        }
        "approve" | "reject" => {
            let ([id], _) = plain(context, args, ["id"], &[], &[])?;
            context.show(&by_caller(Request::new(format!("channel.{action}")).with("id", id)), |body| out_line(&body["message"]))
        }
        "" => usage("channel needs a subcommand"),
        _ => usage(format!("unknown command \"channel {action}\"")),
    }
}

/// Puts the tokens into their file, and then says that they are there. They are in no request.
fn connect(context: &mut Context, args: Vec<String>) -> Result<()> {
    let args = Args::parse(args, &[], &[])?;
    args.no_rest()?;
    context.json |= args.switch("json");
    let (messenger, id) = match &args.positional[..] {
        [messenger] => (messenger, messenger),
        [messenger, id] => (messenger, id),
        _ => return usage("channel connect needs a messenger: slack"),
    };
    let kind: Messenger = messenger.parse().map_err(|e: std::io::Error| Failure::Usage(e.to_string()))?;
    let bad = |e: std::io::Error| failed("invalid", e);
    let mut tokens = std::collections::BTreeMap::new();
    for token in kind.tokens() {
        let value = match std::env::var(token.variable) {
            Ok(value) if !value.is_empty() => value,
            _ => typed(&format!("{} token ({}…): ", token.name, token.prefix)).map_err(bad)?,
        };
        tokens.insert(token.name.to_owned(), value.trim().to_owned());
    }
    let secrets = Secrets::new(kind, tokens).map_err(bad)?;
    let asked = by_caller(Request::new("channel.connect").with("id", id.as_str()).with("messenger", messenger.as_str()));
    // A bot is refused before it can replace the tokens.
    context.ask(&by_caller(Request::new("channel.may")))?;
    secrets.save(&context.home, id).map_err(bad)?;
    context.show(&asked, |body| {
        let id = word(&body["connection"]["id"]);
        format!("{id}: the daemon connects it; see nightherd-botd channel list\nThen link a channel: nightherd-botd channel link <channel id> --bot <bot> --allow <your member id>")
    })
}

/// A line of standard input, not shown while it is typed where that can be done.
fn typed(prompt: &str) -> std::io::Result<String> {
    let mut line = String::new();
    let stdin = std::io::stdin();
    let shown = stdin.is_terminal();
    let echo = |on: bool| {
        if cfg!(unix) && shown {
            let _ = std::process::Command::new("stty").arg(if on { "echo" } else { "-echo" }).status();
        }
    };
    if shown {
        eprint!("{prompt}");
    }
    echo(false);
    let read = stdin.lock().read_line(&mut line);
    echo(true);
    if shown {
        eprintln!();
    }
    read.map(|_| line)
}

fn ids(list: &str) -> Vec<String> {
    list.split(',').map(str::trim).filter(|id| !id.is_empty()).map(str::to_owned).collect()
}

fn the_only_one(context: &Context) -> Result<String> {
    let body = context.ask(&Request::new("channel.list"))?;
    let ids: Vec<_> = items(&body["connections"]).map(|c| word(&c["id"])).collect();
    match &ids[..] {
        [id] => Ok(id.clone()),
        [] => Err(failed("not_found", "nothing is connected; run nightherd-botd channel connect slack")),
        _ => usage(format!("say on which connection with --on: {}", ids.join(", "))),
    }
}

fn connection_lines(connection: &Value) -> Vec<String> {
    let mut first = format!("{}\t{}\t{}", word(&connection["id"]), word(&connection["messenger"]), word(&connection["state"]));
    if connection["error"].is_string() {
        first.push_str(&format!("\t{}", word(&connection["error"])));
    }
    let links = items(&connection["links"]).map(|link| format!("  {}", link_line(link)));
    let turned = items(&connection["turned_away"]).map(|t| {
        format!("  turned away\t{} in {}\t{}\t{}", word(&t["from"]), word(&t["channel"]), word(&t["why"]), word(&t["at"]))
    });
    [first].into_iter().chain(links).chain(turned).collect()
}

fn link_line(link: &Value) -> String {
    let (kind, id) = match &link["reader"]["room"] {
        Value::String(room) => ("room", room.clone()),
        _ => ("bot", word(&link["reader"]["bot"])),
    };
    let place = [&link["channel"], &link["thread"]].into_iter().filter(|part| part.is_string()).map(word).collect::<Vec<_>>().join("/");
    let allow = items(&link["allow"]).map(word).collect::<Vec<_>>().join(",");
    let mut line = format!("{}\t{place}\t{kind} {id}\tfrom {allow}", word(&link["name"]));
    for (key, says) in [("mention_only", "mentions only"), ("notices", "with notices")] {
        if link[key] == true {
            line.push_str(&format!("\t{says}"));
        }
    }
    line
}

fn out_line(out: &Value) -> String {
    let from = out["bot"].as_str().unwrap_or("you");
    let mut line = format!("{}\t{from} to {}\t{}", word(&out["id"]), word(&out["link"]), word(&out["state"]));
    for part in ["error", "reason"] {
        if let Some(text) = out[part].as_str().filter(|_| out["state"] != "sent") {
            line.push_str(&format!("\t{text}"));
        }
    }
    let text = out["text"].as_str().unwrap_or_default();
    format!("{line}\t{}", text.lines().next().unwrap_or_default())
}
