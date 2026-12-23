//! `library`: the skills that come with the app.

use super::*;

pub(super) const HELP: &str = "\
Library
  library list              packs of skills that come with the app. Switch one on
                            with `bot update <id> --packs <pack>,...`, or for all
                            coding work with `settings set coding-packs <pack>...`
  library show <pack> [<skill>] [--file <path>]
                            what is in one, one of its skills, or another file
";

pub(super) fn run(context: &mut Context, action: &str, args: Vec<String>) -> Result<()> {
    match action {
        "list" => {
            plain(context, args, [], &[], &[])?;
            context.show(&Request::new("library.list"), |body| {
                let packs = items(&body["packs"]).map(|pack| {
                    let count = items(&pack["skills"]).count();
                    format!("{}\t{} skills\t{} ({})\t{}", word(&pack["id"]), count, word(&pack["by"]), word(&pack["license"]), word(&pack["about"]))
                });
                packs.collect::<Vec<_>>().join("\n")
            })
        }
        "show" => {
            let args = Args::parse(args, &["file"], &[])?;
            args.no_rest()?;
            context.json |= args.switch("json");
            let (pack, skill) = match &args.positional[..] {
                [pack] => (pack.clone(), None),
                [pack, skill] => (pack.clone(), Some(skill.clone())),
                [] => return usage("missing <pack>"),
                [_, _, more, ..] => return usage(format!("unexpected argument {more:?}")),
            };
            let request = Request::new("library.show").with("pack", pack).with("name", skill).with("file", args.value("file"));
            context.show(&request, |body| {
                let pack = &body["pack"];
                if !pack.is_object() {
                    return knowledge::page(body);
                }
                let mut lines: Vec<_> = ["title", "about", "by", "license", "source", "version", "cost"]
                    .into_iter()
                    .filter(|key| pack[*key].is_string())
                    .map(|key| format!("{key}: {}", word(&pack[key])))
                    .collect();
                lines.push(format!("files: {}\n", word(&body["path"])));
                lines.extend(items(&pack["skills"]).map(|skill| format!("{}\t{}", word(&skill["name"]), word(&skill["description"]))));
                lines.join("\n")
            })
        }
        "" => usage("library needs a subcommand"),
        _ => usage(format!("unknown command \"library {action}\"")),
    }
}
