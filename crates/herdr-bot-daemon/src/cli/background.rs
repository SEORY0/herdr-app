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
  settings set primary <bot|none>
                            the bot you talk to first: it knows the others and
                            passes work on to them
  settings set coding-agent <claude|codex|grok|none>
                            who does the coding work that bots hand over
                            (none: the bot's own program)
  settings set projects <folder>... | none
  settings set coding-autonomy <ask|edits|auto>
                            what it may do in those folders without asking you
  settings set coding-packs <pack>... | none
                            skills of the app that it works with: see library
  settings set coding-cloud <on|off>
                            whether bots may send work in those folders to a cloud
                            session of Claude Code, which goes on while this
                            machine is off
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
    let shown = |body: &Value| {
        let (settings, coding) = (&body["settings"], &body["settings"]["coding"]);
        let or = |value: &Value, none: &str| if value.is_null() { none.to_owned() } else { word(value) };
        let projects: Vec<_> = items(&coding["projects"]).map(word).collect();
        let lines = [
            ("keep-awake", word(&settings["keep_awake"])),
            ("primary", or(&settings["primary"], "none")),
            ("coding-agent", or(&coding["agent"], "none (the bot's own program)")),
            ("projects", or_else(projects, "none").replace('\n', "\n          ")),
            ("coding-autonomy", word(&coding["autonomy"])),
            ("coding-packs", or_else(items(&coding["packs"]).map(word).collect(), "none").replace('\n', ", ")),
            ("coding-cloud", if coding["cloud"] == true { "on" } else { "off" }.into()),
        ];
        lines.map(|(name, value)| format!("{name}: {value}")).join("\n")
    };
    match action {
        "show" => {
            plain(context, args, [], &[], &[])?;
            context.show(&Request::new("settings.show"), shown)
        }
        "set" => {
            // These two take as many as there are.
            if let Some(name) = args.first().filter(|name| ["projects", "coding-packs"].contains(&name.as_str())).cloned() {
                let args = Args::parse(args, &[], &[])?;
                context.json |= args.switch("json");
                if args.positional.len() < 2 {
                    return usage(format!("settings set {name} needs {}, or none", if name == "projects" { "folders" } else { "packs" }));
                }
                let given = args.positional[1..].iter().filter(|given| *given != "none");
                let request = Request::new("settings.update");
                let request = if name == "projects" {
                    let folders = given.map(std::path::absolute).collect::<std::io::Result<Vec<_>>>();
                    request.with("projects", json!(folders.map_err(|e| failed("invalid", e))?))
                } else {
                    request.with("coding_packs", json!(given.collect::<Vec<_>>()))
                };
                return context.show(&by_caller(request), shown);
            }
            let ([name, value], _) = plain(context, args, ["name", "value"], &[], &[])?;
            if name == "coding-cloud" {
                let on = match value.as_str() {
                    "on" => true,
                    "off" => false,
                    _ => return usage("settings set coding-cloud needs on or off"),
                };
                return context.show(&by_caller(Request::new("settings.update").with("coding_cloud", on)), shown);
            }
            let (param, value) = match name.as_str() {
                "keep-awake" => ("keep_awake", Some(value)),
                "primary" => ("primary", Some(value).filter(|value| value != "none")),
                "coding-agent" => ("coding_agent", Some(value).filter(|value| value != "none")),
                "coding-autonomy" => ("coding_autonomy", Some(value)),
                _ => return usage(format!("unknown setting {name:?}; there are keep-awake, primary, coding-agent, projects, coding-autonomy, coding-packs and coding-cloud")),
            };
            context.show(&by_caller(Request::new("settings.update").with(param, value)), shown)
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
