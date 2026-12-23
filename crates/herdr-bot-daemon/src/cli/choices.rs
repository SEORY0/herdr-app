//! `choice`: questions with answers to pick from, as a bot asks them and as the person answers them.

use super::*;

pub(super) const HELP: &str = "\
Questions with answers to pick from
  choice ask <bot> <question> --option <answer> --option <answer>...
                            the bot asks you: its chat has a button for each answer,
                            2 to 6 of them. What you pick reaches it as a message
      --several             you may pick more than one
  choice list [--bot <id>]  those that wait for you. What you write to the bot instead
                            counts as the answer, too
  choice answer <id> <A|B|...>...
                            by the letter, as listed
  choice skip <id>          the bot is told that you passed it over
";

/// What a bot is told once its question is in the chat.
pub(super) const SHOWN: &str = "The person sees it in their chat with you and picks an answer there. That reaches you as a message, maybe much \
later. Do not ask again, here or in words. Finish what does not depend on the answer, then end your turn with a few words at most: \
they stand below the question.";

pub(super) fn run(context: &mut Context, action: &str, args: Vec<String>) -> Result<()> {
    match action {
        "ask" => {
            let ([bot, question], args) = plain(context, args, ["bot", "question"], &["option"], &["several"])?;
            let options: Vec<_> = args.values.iter().map(|(_, option)| option.clone()).collect();
            let question = json!({ "question": or_stdin(question)?, "options": options, "several": args.switch("several") });
            context.show(&ask(&bot, json!([question]), None), |body| word(&body["choices"][0]))
        }
        "list" => {
            let (_, args) = plain(context, args, [], &["bot"], &[])?;
            context.show(&Request::new("choice.list").with("bot", args.value("bot")), |body| {
                or_else(items(&body["choices"]).map(listed).collect(), "nothing waits for an answer")
            })
        }
        "answer" => {
            let args = Args::parse(args, &["bot"], &[])?;
            args.no_rest()?;
            context.json |= args.switch("json");
            let Some((id, letters)) = args.positional.split_first().filter(|(_, letters)| !letters.is_empty()) else {
                return usage("choice answer needs the question's id and the letter of an answer");
            };
            let picked = letters.iter().map(|letter| place(letter)).collect::<Result<Vec<_>>>()?;
            settle(context, Request::new("choice.answer").with("id", id.as_str()).with("picked", picked), &args)
        }
        "skip" => {
            let ([id], args) = plain(context, args, ["id"], &["bot"], &[])?;
            settle(context, Request::new("choice.skip").with("id", id), &args)
        }
        "" => usage("choice needs a subcommand"),
        _ => usage(format!("unknown command \"choice {action}\"")),
    }
}

/// Named here, so that a transport that has to ask twice records it once.
pub(super) fn ask(bot: &str, questions: Value, id: Option<String>) -> Request {
    let id = id.unwrap_or_else(|| new_message_id(time::now_ms()));
    Request::new("choice.ask").with("bot", bot).with("questions", questions).with("message_id", id)
}

fn settle(context: &Context, request: Request, args: &Args) -> Result<()> {
    let request = match args.value("bot") {
        Some(bot) => request.with("bot", bot),
        None => request,
    };
    queue(context, &by_caller(request), sent)
}

/// A for the first one.
fn place(letter: &str) -> Result<usize> {
    match letter.as_bytes() {
        [letter] if letter.is_ascii_alphabetic() => Ok(usize::from(letter.to_ascii_uppercase() - b'A')),
        _ => usage(format!("{letter:?} is not the letter of an answer")),
    }
}

fn listed(asked: &Value) -> String {
    let mut lines = vec![format!("{}\t{}\t{}", word(&asked["id"]), word(&asked["bot"]), word(&asked["question"]))];
    if asked["several"] == true {
        lines.push("  (more than one can be picked)".into());
    }
    if asked["outside"] == true {
        lines.push("  (somebody outside had written to the bot)".into());
    }
    for (letter, option) in ('A'..).zip(items(&asked["options"])) {
        let mut line = format!("  {letter}. {}", word(&option["label"]));
        if let Some(description) = option["description"].as_str() {
            line.push_str(&format!(": {description}"));
        }
        lines.push(line);
    }
    lines.join("\n")
}
