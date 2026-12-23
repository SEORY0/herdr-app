//! `task`: subagents.

use super::*;

pub(super) const HELP: &str = "\
Subagents
  task start <text> [options] [-- <program> <args>...]
                            hand a job to a program of its own; its report comes
                            back as a message
      --bot <bot>           for whom (default: the bot whose terminal asks)
      --title <title>       how the lists call it (default: the start of the text)
      --harness <name>, --model <model>, --cwd <dir>
                            instead of the bot's own
      --coding              coding work, for the coding agent in the settings
      --cloud               the same in a cloud session of Claude Code, which goes on
                            while this machine is off. It has what is on GitHub, and
                            pushes a branch
      --outlive-parent      go on when the bot's terminal ends
      --keep-open           leave its terminal after the report
      --client-id <key>     starting the same key again returns the first one
  task list [--bot <bot>] [--all] [--limit <n>]
                            those under way; --all: also the last 50, or
                            <n>, that are over
  task show <id>            with the job and the report
  task stop <id>
  task report <id> <text>   what the subagent found; claude and codex do it by
                            themselves when their turn ends
                            (text - reads standard input)
  task hand-over <id>       what the terminal of a job for the cloud runs
  mcp <bot>                 the same as tools for the bot's harness, over MCP on
                            standard input and output
";

pub(super) fn run(context: &mut Context, action: &str, args: Vec<String>) -> Result<()> {
    match action {
        "start" => start(context, args),
        "list" => {
            let (_, args) = plain(context, args, [], &["bot", "limit"], &["all"])?;
            let request = Request::new("task.list").with("bot", args.value("bot")).with("all", args.switch("all"));
            let request = numbers(request, &args, &[("limit", "limit")])?;
            context.show(&request, |body| or_else(items(&body["tasks"]).map(task_line).collect(), "no subagents"))
        }
        "show" => {
            let ([id], _) = plain(context, args, ["id"], &[], &[])?;
            context.show(&Request::new("task.show").with("id", id), |body| fields(&body["task"]))
        }
        "stop" => {
            let ([id], _) = plain(context, args, ["id"], &[], &[])?;
            context.show(&by_caller(Request::new("task.stop").with("id", id)), |body| task_line(&body["task"]))
        }
        "report" => {
            let (request, _) = message(context, args, "task.report", "id", &[], &[])?;
            // The id says all: only the first report counts.
            let mut request = request;
            request.params.remove("message_id");
            context.show(&request, |body| {
                let line = task_line(&body["task"]);
                if body["duplicate"] == true { format!("{line}\t(it was over already)") } else { line }
            })
        }
        "hand-over" => {
            let ([id], _) = plain(context, args, ["id"], &[], &[])?;
            hand_over(context, &id)
        }
        "" => usage("task needs a subcommand"),
        _ => usage(format!("unknown command \"task {action}\"")),
    }
}

fn start(context: &mut Context, args: Vec<String>) -> Result<()> {
    let values = ["bot", "title", "harness", "model", "cwd", "client-id"];
    let args = Args::parse(args, &values, &["coding", "cloud", "outlive-parent", "keep-open"])?;
    context.json |= args.switch("json");
    let [text] = args.exactly(["text"])?;
    let mut request = Request::new("task.start").with("text", or_stdin(text)?);
    for (option, param) in [("bot", "bot"), ("title", "title"), ("harness", "harness"), ("model", "model"), ("client-id", "client_id")] {
        if let Some(value) = args.value(option) {
            request = request.with(param, value);
        }
    }
    if args.value("client-id").is_none() {
        // Named here, so a transport that has to ask twice starts it once.
        request = request.with("client_id", new_message_id(time::now_ms()));
    }
    if let Some(cwd) = args.value("cwd") {
        request = request.with("working_directory", json!(std::path::absolute(cwd).map_err(|e| failed("invalid", e))?));
    }
    if let Some(command) = &args.rest {
        request = request.with("command", json!(command));
    }
    for (switch, param) in [("coding", "coding"), ("cloud", "cloud"), ("outlive-parent", "outlive_parent"), ("keep-open", "keep_open")] {
        if args.switch(switch) {
            request = request.with(param, true);
        }
    }
    context.show(&by_caller(request), |body| task_line(&body["task"]))?;
    if context.direct.get() && !context.json {
        eprintln!("nightherd-botd: no daemon runs to start it; start one with nightherd-botd core ensure");
    }
    Ok(())
}

/// Runs `claude --cloud` in this terminal, where the person can answer what it
/// asks, and says how it ended.
fn hand_over(context: &mut Context, id: &str) -> Result<()> {
    let asked = context.ask(&Request::new("task.hand_over").with("id", id))?;
    let argv: Vec<_> = items(&asked["argv"]).map(word).collect();
    let Some((program, args)) = argv.split_first() else {
        return Err(failed("bad_data", "there is nothing to run"));
    };
    let error = match std::process::Command::new(program).args(args).status() {
        Ok(status) if status.success() => None,
        Ok(status) => Some(format!(
            "{program} did not start a session in the cloud ({status}). Run {program} once in the folder of the project: it may have to \
             be trusted, or you have to sign in"
        )),
        Err(e) => Some(format!("cannot run {program}: {e}")),
    };
    context.ask(&Request::new("task.handed_over").with("id", id).with("failed", error.clone()))?;
    error.map_or(Ok(()), |error| Err(failed("cloud", error)))
}

fn task_line(task: &Value) -> String {
    let mut line = format!("{}\t{}\t{}\t{}", word(&task["id"]), word(&task["bot"]), word(&task["state"]), word(&task["title"]));
    if task["cloud"].is_object() {
        line.push_str("\tin the cloud");
    }
    if task["terminal"].is_string() {
        line.push_str(&format!("\t{}", word(&task["terminal"])));
    }
    if task["error"].is_string() {
        line.push_str(&format!("\t({})", word(&task["error"])));
    }
    line
}
