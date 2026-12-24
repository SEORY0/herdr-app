//! `routine`: what bots do by themselves.

use super::*;

pub(super) const HELP: &str = "\
Routines
  routine create <bot> <prompt> --when <when> [options]
                            what the bot does by itself, at a time or after an event
      --when <when>         \"every 30m\", \"09:00\", \"weekdays 09:00\", \"mon,wed 18:00\",
                            cron (\"0 9 * * 1-5\"), or \"on done|blocked|error|exited\",
                            \"on label <key>[=<value>]\", with \"of <bot>\" or
                            \"where <key>=<value>\" after it
      --name <name>         how the lists call it (default: the start of the prompt)
      --tz <zone>           such as Asia/Seoul (default: this machine's)
      --check <script>      a shell script asked first: exit code 0 to go on (the bot
                            sees what it printed), 1 for nothing to do
      --fresh, --no-fresh   in a new session each time, beside the bot's own
      --quiet, --no-quiet   say nothing when nothing is new
      --no-notify, --notify no notification when a run ends
      --retries <n>         more attempts after a failure (default 1)
      --grace <time>        how late it may start after the machine was off (default 1h)
      --cooldown <time>     the least time between two starts (default 0, after events 5m)
      --max-per-day <n>     (default 300, after events 20)
  routine propose <bot> <prompt> --when <when> [the same options]
                            for bots: it waits until you approve it
  routine update <id> [the same options, and --prompt <prompt>]
  routine list [--bot <bot>]
  routine show <id> [--limit <n>]
                            with its last runs
  routine approve <id>      accept what a bot proposed
  routine pause <id>
  routine resume <id>
  routine run <id>          now, whatever the time and the limits
  routine stop <id>         take back the run under way
  routine delete <id>
  routine preview <when> [--tz <zone>]
                            its next times
  routine notices           what your screen should tell you, once (for the app)
";

/// The last one only for `update`.
const VALUES: [&str; 9] = ["when", "name", "tz", "check", "retries", "grace", "cooldown", "max-per-day", "prompt"];
const SWITCHES: [&str; 6] = ["fresh", "no-fresh", "quiet", "no-quiet", "notify", "no-notify"];

pub(super) fn run(context: &mut Context, action: &str, args: Vec<String>) -> Result<()> {
    let one = |body: &Value| routine_line(&body["routine"]);
    match action {
        "create" | "propose" => {
            let ([bot, prompt], args) = plain(context, args, ["bot", "prompt"], &[&VALUES[..8], &["client-id"]].concat(), &SWITCHES)?;
            if args.value("when").is_none() {
                return usage("say when with --when");
            }
            // Named here, so a transport that has to ask twice makes it once.
            let key = args.value("client-id").map_or_else(|| new_message_id(time::now_ms()), str::to_owned);
            let request = Request::new(format!("routine.{action}")).with("bot", bot).with("prompt", or_stdin(prompt)?).with("client_id", key);
            context.show(&by_caller(settings(request, &args)?), one)?;
            if context.direct.get() && !context.json {
                eprintln!("nightherd-botd: no daemon runs to start it; start one with nightherd-botd core ensure");
            }
            Ok(())
        }
        "update" => {
            let ([id], args) = plain(context, args, ["id"], &VALUES, &SWITCHES)?;
            context.show(&by_caller(settings(Request::new("routine.update").with("id", id), &args)?), one)
        }
        "list" => {
            let (_, args) = plain(context, args, [], &["bot"], &[])?;
            let request = Request::new("routine.list").with("bot", args.value("bot"));
            context.show(&request, |body| or_else(items(&body["routines"]).map(routine_line).collect(), "no routines"))
        }
        "show" => {
            let ([id], args) = plain(context, args, ["id"], &["limit"], &[])?;
            let request = numbers(Request::new("routine.show").with("id", id), &args, &[("limit", "limit")])?;
            context.show(&request, |body| {
                let runs: Vec<_> = items(&body["runs"]).map(run_line).collect();
                let mut routine = body["routine"].clone();
                routine.as_object_mut().map(|routine| routine.remove("last_run"));
                format!("{}\n\n{}", fields(&routine), or_else(runs, "no runs yet"))
            })
        }
        "approve" | "pause" | "resume" => {
            let ([id], _) = plain(context, args, ["id"], &[], &[])?;
            context.show(&by_caller(Request::new(format!("routine.{action}")).with("id", id)), one)
        }
        "run" => {
            let ([id], _) = plain(context, args, ["id"], &[], &[])?;
            context.show(&by_caller(Request::new("routine.run").with("id", id)), |body| run_line(&body["run"]))
        }
        "stop" => {
            let ([id], _) = plain(context, args, ["id"], &[], &[])?;
            context.show(&by_caller(Request::new("routine.stop").with("id", id)), |body| match body["stopped"].as_u64() {
                Some(0) => "nothing is under way".into(),
                _ => "stopped".into(),
            })
        }
        "delete" => {
            let ([id], _) = plain(context, args, ["id"], &[], &[])?;
            context.show(&by_caller(Request::new("routine.delete").with("id", id)), |body| format!("deleted {}", word(&body["deleted"])))
        }
        "preview" => {
            let ([when], args) = plain(context, args, ["when"], &["tz"], &[])?;
            let request = Request::new("routine.preview").with("when", when).with("time_zone", args.value("tz"));
            context.show(&request, |body| match body["event"] == true {
                true => "when it happens".into(),
                false => items(&body["next"]).map(word).collect::<Vec<_>>().join("\n"),
            })
        }
        "notices" => {
            plain(context, args, [], &[], &[])?;
            context.show(&Request::new("routine.notices"), |body| {
                let line = |n: &Value| format!("{}\t{}\t{}\t{}", word(&n["kind"]), word(&n["bot"]), word(&n["name"]), word(&n["text"]));
                items(&body["notices"]).map(line).collect::<Vec<_>>().join("\n")
            })
        }
        "" => usage("routine needs a subcommand"),
        _ => usage(format!("unknown command \"routine {action}\"")),
    }
}

fn settings(mut request: Request, args: &Args) -> Result<Request> {
    for (option, param) in [("when", "when"), ("name", "name"), ("tz", "time_zone"), ("check", "check"), ("prompt", "prompt")] {
        if let Some(value) = args.value(option) {
            request = request.with(param, or_stdin(value.to_owned())?);
        }
    }
    request = numbers(request, args, &[("retries", "retries"), ("max-per-day", "max_per_day")])?;
    for (option, param) in [("grace", "grace_s"), ("cooldown", "cooldown_s")] {
        if let Some(value) = args.value(option) {
            request = request.with(param, seconds(option, value)?);
        }
    }
    for name in ["fresh", "quiet", "notify"] {
        let (yes, no) = (args.switch(name), args.switch(&format!("no-{name}")));
        if yes || no {
            request = request.with(name, yes);
        }
    }
    Ok(request)
}

/// `90s`, `5m`, `2h`, `1d`, or seconds.
fn seconds(option: &str, text: &str) -> Result<u64> {
    let (number, unit) = match text.char_indices().last() {
        Some((at, 's')) => (&text[..at], 1),
        Some((at, 'm')) => (&text[..at], 60),
        Some((at, 'h')) => (&text[..at], 3_600),
        Some((at, 'd')) => (&text[..at], 86_400),
        _ => (text, 1),
    };
    let seconds = number.parse::<u64>().ok().and_then(|n| n.checked_mul(unit));
    seconds.map_or_else(|| usage(format!("--{option} needs a time such as 5m or 2h")), Ok)
}

fn routine_line(routine: &Value) -> String {
    let mut line = format!(
        "{}\t{}\t{}\t{}\t{}",
        word(&routine["id"]), word(&routine["bot"]), word(&routine["state"]), word(&routine["when"]), word(&routine["name"])
    );
    if routine["next_at"].is_string() {
        line.push_str(&format!("\tnext {}", word(&routine["next_at"])));
    }
    line
}

fn run_line(run: &Value) -> String {
    let mut line = format!("{}\t{}\t{}", word(&run["due_at"]), word(&run["cause"]), word(&run["state"]));
    if run["count"].as_u64().unwrap_or(1) > 1 {
        line.push_str(&format!(" ({} times)", run["count"]));
    }
    if run["nothing_new"] == true {
        line.push_str("\tnothing new");
    }
    for part in ["error", "answer"] {
        if let Some(text) = run[part].as_str() {
            line.push_str(&format!("\t{}", text.lines().next().unwrap_or_default()));
        }
    }
    line
}
