//! `overview`, `activity`, `settings` and `autostart`: what goes on while
//! nobody looks, and that it goes on.

use super::*;

pub(super) const HELP: &str = "\
Background
  overview                  everything at one look: bots, rooms, routines, jobs under
                            way, channels, and what waits for you
  activity [options]        what was done lately, the latest first
      --bot <bot>           by one bot
      --since <time>        such as 2026-12-22T09:00:00.000Z
      --limit <n>           (default 50)
  settings show
  settings set keep-awake <off|working|always>
                            whether the machine may fall asleep by itself: never
                            while a bot works, or not while the daemon runs
  autostart on              start the daemon when you log in, and again if it ends
      [--print]             only print what the system would be told
  autostart off             (a running daemon goes on)
  autostart status
";

pub(super) fn overview(context: &mut Context, args: Vec<String>) -> Result<()> {
    plain(context, args, [], &[], &[])?;
    context.show(&Request::new("overview"), |body| {
        let mut lines: Vec<String> = items(&body["bots"])
            .map(|bot| {
                let last = &bot["last"];
                let last = if last.is_object() { format!("{}: {}", word(&last["from"]), word(&last["text"])) } else { "nothing said yet".into() };
                format!("{}\t{}\t{last}", word(&bot["id"]), word(&bot["name"]))
            })
            .collect();
        lines.extend(items(&body["tasks"]).map(|task| format!("under way\t{}\t{}", word(&task["bot"]), word(&task["title"]))));
        lines.extend(items(&body["waiting"]).map(|item| format!("waits for you\t{}", activity_line(item))));
        or_else(lines, "no bots; make one with nightherd-botd bot create <id>")
    })
}

pub(super) fn activity(context: &mut Context, args: Vec<String>) -> Result<()> {
    let (_, args) = plain(context, args, [], &["bot", "since", "limit"], &[])?;
    let request = Request::new("activity").with("bot", args.value("bot")).with("since", args.value("since"));
    context.show(&numbers(request, &args, &[("limit", "limit")])?, |body| {
        or_else(items(&body["activity"]).map(activity_line).collect(), "nothing yet")
    })
}

fn activity_line(item: &Value) -> String {
    let words = ["at", "kind", "bot", "state", "title", "text"].map(|key| item[key].as_str().unwrap_or_default());
    words.into_iter().filter(|word| !word.is_empty()).collect::<Vec<_>>().join("\t")
}

pub(super) fn settings(context: &mut Context, action: &str, args: Vec<String>) -> Result<()> {
    let shown = |body: &Value| format!("keep-awake: {}", word(&body["settings"]["keep_awake"]));
    match action {
        "show" => {
            plain(context, args, [], &[], &[])?;
            context.show(&Request::new("settings.show"), shown)
        }
        "set" => {
            let ([name, value], _) = plain(context, args, ["name", "value"], &[], &[])?;
            if name != "keep-awake" {
                return usage(format!("unknown setting {name:?}; there is keep-awake"));
            }
            context.show(&by_caller(Request::new("settings.update").with("keep_awake", value)), shown)
        }
        "" => usage("settings needs a subcommand"),
        _ => usage(format!("unknown command \"settings {action}\"")),
    }
}

pub(super) fn autostart(context: &mut Context, action: &str, args: Vec<String>) -> Result<()> {
    let print = |context: &Context| {
        let status = autostart::status(&context.home);
        let line = match (status.supported, status.enabled) {
            (false, _) => "not built for this system yet",
            (_, true) => "on: the daemon starts when you log in",
            (_, false) => "off",
        };
        context.print(json!({ "autostart": status }), |_| line.into());
        Ok(())
    };
    match action {
        "status" => {
            plain(context, args, [], &[], &[])?;
            print(context)
        }
        "on" => {
            let (_, args) = plain(context, args, [], &[], &["print"])?;
            let exe = std::env::current_exe().map_err(|e| failed("io", e))?;
            // Only when it was named: core's place may change with an update.
            let plan = autostart::plan(&context.home, &exe, context.hc.as_deref()).map_err(service_failure)?;
            if args.switch("print") {
                let files: Vec<_> = plan.files.iter().map(|(path, text)| json!({ "path": path, "text": text })).collect();
                let text: Vec<_> = plan.files.iter().map(|(path, text)| format!("{}\n\n{text}", path.display())).collect();
                context.print(json!({ "files": files }), |_| text.join("\n"));
                return Ok(());
            }
            the_person_asks(context)?;
            autostart::enable(&plan).map_err(service_failure)?;
            print(context)
        }
        "off" => {
            plain(context, args, [], &[], &[])?;
            the_person_asks(context)?;
            autostart::disable(&context.home).map_err(service_failure)?;
            print(context)
        }
        "" => usage("autostart needs a subcommand"),
        _ => usage(format!("unknown command \"autostart {action}\"")),
    }
}

/// These change the person's system, not the daemon's files, so the daemon
/// only says whether the caller may.
fn the_person_asks(context: &Context) -> Result<()> {
    context.ask(&by_caller(Request::new("person.may"))).map(drop)
}
