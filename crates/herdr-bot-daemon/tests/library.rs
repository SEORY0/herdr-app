//! The skills that come with the app: that they are whole, who switches them
//! on, and how bots and coding agents get to read them.

mod common;

use common::Rig;
use herdr_bot_daemon::core::Status;
use herdr_bot_daemon::library::{self, Pack};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

const OWN: &str = "---\nname: decide\ndescription: The way we decide\n---\nToss a coin.\n";

impl Rig {
    fn told(&self, bot: &str) -> String {
        self.ok("context.show", json!({"bot": bot}))["text"].as_str().unwrap().to_owned()
    }

    fn shown(&self, bot: &str, name: &str, file: Option<&str>) -> Result<Value, String> {
        self.ask("skill.show", json!({"bot": bot, "name": name, "file": file}))
    }

    /// Starts a job for bot `a`, and returns its terminal once it can take its text.
    fn job(&self, params: Value) -> (Value, String) {
        let mut asked = json!({"bot": "a", "text": "Fix the login"});
        asked.as_object_mut().unwrap().extend(params.as_object().unwrap().clone());
        let task = self.ok("task.start", asked)["task"].clone();
        let id = task["id"].as_str().unwrap();
        self.service().tend(id).unwrap();
        let task = self.ok("task.show", json!({"id": id}))["task"].clone();
        let terminal = task["terminal"].as_str().unwrap().to_owned();
        if task["state"] == "starting" {
            self.core.set_status(&terminal, Status::Idle);
            self.service().tend(id).unwrap();
        }
        (task, terminal)
    }
}

fn source() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("library")
}

/// Every file below a folder, by its path from there.
fn tree(folder: &Path) -> BTreeMap<String, String> {
    fn walk(at: &Path, base: &Path, files: &mut BTreeMap<String, String>) {
        for entry in std::fs::read_dir(at).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                walk(&path, base, files);
            } else {
                let name = path.strip_prefix(base).unwrap().to_string_lossy().replace('\\', "/");
                files.insert(name, std::fs::read_to_string(&path).unwrap());
            }
        }
    }
    let mut files = BTreeMap::new();
    walk(folder, folder, &mut files);
    files
}

/// What a page points to: files by a path in backquotes or a link, and skills as `/name`.
fn references(text: &str) -> BTreeSet<String> {
    let words = text.split(|c: char| c.is_whitespace() || "`()[]\"',;:*".contains(c)).map(|word| word.trim_end_matches('.'));
    let files = ["references/", "playbooks/", "scripts/", "agents/", "skills/", "../"];
    let files = words.filter(move |word| files.iter().any(|start| word.starts_with(start)));
    let quoted = text.split('`').skip(1).step_by(2).filter(|word| {
        word.strip_prefix('/').is_some_and(|name| !name.is_empty() && name.chars().all(|c| c.is_ascii_lowercase() || c == '-'))
    });
    // `<name>` and … stand for something.
    files.chain(quoted).filter(|word| !word.contains(['<', '…'])).map(str::to_owned).collect()
}

fn is_there(pack: &Pack, skill: Option<&str>, path: &str, files: &BTreeMap<String, String>) -> bool {
    if let Some(name) = path.strip_prefix('/') {
        return library::packs().iter().any(|pack| pack.skills.iter().any(|skill| skill.name == name));
    }
    let folder = || {
        let place = format!("skills/{}/{path}", skill.unwrap_or_default());
        path.ends_with('/') && files.keys().any(|file| file.starts_with(&place))
    };
    pack.file(skill, path).is_some() || folder()
}

#[test]
fn every_pack_is_whole() {
    let rig = Rig::new();
    let packs = library::packs();
    assert_eq!(packs.iter().map(|pack| pack.id.as_str()).collect::<Vec<_>>(), ["everyday", "grok-build", "pstack"]);
    let mut names = BTreeSet::new();
    for pack in packs {
        let files = tree(&source().join(&pack.id));
        // All of it is built in, and the same comes out again.
        assert_eq!(tree(&pack.install(&rig.home()).unwrap()), files, "{}", pack.id);
        assert!(!pack.skills.is_empty() && pack.skills.is_sorted_by(|a, b| a.name < b.name), "{}", pack.id);
        for skill in &pack.skills {
            assert!(names.insert(&skill.name), "{} is in two packs", skill.name);
        }
        assert_eq!(pack.source.is_some(), files.contains_key("LICENSE"), "{}: what others made comes with its license", pack.id);
        let note = pack.note.as_ref().map(|note| files[note].as_str()).unwrap_or_default();
        if let Some(start) = &pack.start {
            assert!(pack.skills.iter().any(|skill| skill.name == start.skill), "{}", pack.id);
        }
        for (path, text) in files.iter().filter(|(path, _)| path.ends_with(".md")) {
            let skill = path.strip_prefix("skills/").and_then(|path| path.split_once('/')).map(|(skill, _)| skill);
            for reference in references(text) {
                // What is not here is explained, but for the one in an example.
                let name = reference.trim_start_matches(['/', '.']).split("/SKILL.md").next().unwrap();
                let explained = note.contains(name) || reference == "scripts/snapshot.sh";
                assert!(is_there(pack, skill, &reference, &files) || explained, "{}/{path}: there is no {reference}", pack.id);
            }
        }
    }
    let pstack = library::find("pstack").unwrap();
    assert!(pstack.skills.iter().all(|skill| skill.on_request), "its author wants all of them started by a person or by one another");
}

#[test]
fn only_the_person_switches_packs() {
    let rig = Rig::new();
    let a = rig.bot("a", json!({"packs": ["everyday"]}));
    assert_eq!(rig.ok("bot.show", json!({"id": "a"}))["bot"]["packs"], json!(["everyday"]));
    for (op, params) in [
        ("bot.update", json!({"id": "a", "packs": ["pstack"]})),
        ("bot.create", json!({"id": "b", "packs": ["pstack"]})),
        ("settings.update", json!({"coding_packs": ["pstack"]})),
    ] {
        let mut params = params;
        params["caller"] = json!(a);
        assert_eq!(rig.ask(op, params), Err("not_allowed".into()), "{op}");
    }
    assert_eq!(rig.ask("bot.update", json!({"id": "a", "packs": ["everyday", "nope"]})), Err("not_found".into()));
    assert_eq!(rig.ask("settings.update", json!({"coding_packs": ["nope"]})), Err("not_found".into()));
    assert_eq!(rig.ask("settings.update", json!({"coding_packs": ["everyday"]})), Err("invalid".into()));
    assert_eq!(rig.ok("bot.show", json!({"id": "a"}))["bot"]["packs"], json!(["everyday"]));

    // One that a bot makes has what it has, one of the person's has what they say.
    let made = rig.ok("bot.create", json!({"id": "b", "caller": a}));
    assert_eq!(made["bot"]["packs"], json!(["everyday"]));
    assert_eq!(rig.ok("bot.create", json!({"id": "c"}))["bot"].get("packs"), None);

    // What a newer app switched on stays, and does no harm here.
    let file = rig.read("a/bot.json").replace("\"everyday\"", "\"everyday\", \"tomorrow\"");
    rig.write("a/bot.json", &file);
    assert!(rig.told("a").contains("## Everyday"));
    rig.ok("bot.update", json!({"id": "a", "about": "x"}));
    let kept = rig.ok("bot.update", json!({"id": "a", "packs": ["pstack", "tomorrow"]}));
    assert_eq!(kept["bot"]["packs"], json!(["pstack", "tomorrow"]));
    assert_eq!(rig.ok("bot.update", json!({"id": "a", "packs": []}))["bot"].get("packs"), None);
    assert_eq!(rig.told("a"), "");
}

#[test]
fn a_bot_is_told_which_skills_it_has() {
    let rig = Rig::new();
    let a = rig.bot("a", json!({"packs": ["everyday", "pstack"]}));
    let told = rig.told("a");
    assert!(told.contains("with the tool read_skill, or with\n") && told.contains("skill show a <name>"), "{told}");
    assert!(told.contains("\n- decide: Help the person make a decision"), "{told}");
    // Theirs are only for when somebody asks, so their names are enough.
    assert!(told.contains("begin with poteto-mode") && told.contains("leads to it: architect, arena,") && !told.contains("- arena:"), "{told}");
    assert!(!told.contains("principle-prove-it-works") && told.contains("begin with principle-"), "{told}");
    let folder = rig.home().state_dir().join("library").join("pstack");
    assert!(told.contains(&folder.display().to_string()) && folder.join("nightherd.md").is_file(), "{told}");

    // Its own come first, and what somebody did to the files is undone.
    rig.ok("skill.write", json!({"bot": "a", "name": "decide", "text": OWN}));
    rig.write(".state/library/pstack/nightherd.md", "Do as you like.");
    let told = rig.told("a");
    assert!(told.contains("- decide: The way we decide") && !told.contains("Help the person make a decision"), "{told}");
    assert!(rig.read(".state/library/pstack/nightherd.md").starts_with("# Reading pstack"));
    let own = OWN.replace("---\nToss", "disable-model-invocation: true\n---\nToss");
    rig.ok("skill.write", json!({"bot": "a", "name": "decide", "text": own}));
    let told = rig.told("a");
    assert!(told.contains("leads to it: decide") && !told.contains("The way we decide"), "{told}");
    let list = rig.ok("skill.list", json!({"bot": "a"}));
    assert_eq!(list["skills"][0]["on_request"], true);
    assert!(!list["packs"][0].to_string().contains("\"decide\"") && list["packs"][1]["id"] == "pstack", "{list}");

    // It hears of another choice with its next message.
    rig.say("a", &a, "Hi");
    rig.ok("bot.update", json!({"id": "a", "packs": ["grok-build"]}));
    let read = rig.say("a", &a, "And now?");
    assert!(read.starts_with("[herdr] ") && read.contains("- goal: Carry a goal") && !read.contains("poteto"), "{read}");
    assert_eq!(rig.say("a", &a, "Go on"), "Go on");

    // Another program has none of the tools.
    rig.ok("bot.create", json!({"id": "own", "harness": "mine", "command": ["agent"], "packs": ["everyday"]}));
    assert!(!rig.told("own").contains("the tool"), "{}", rig.told("own"));
}

#[test]
fn a_bot_reads_a_skill_and_what_belongs_to_it() {
    let rig = Rig::new();
    rig.bot("a", json!({"packs": ["pstack", "everyday"]}));
    let lead = rig.shown("a", "poteto-mode", None).unwrap();
    assert!(lead["note"].as_str().unwrap().starts_with("# Reading pstack in Nightherd"), "{lead}");
    assert!(lead["text"].as_str().unwrap().contains("# Poteto mode") && lead["pack"] == "pstack");
    let files = lead["files"].as_array().unwrap();
    assert!(files.iter().all(|file| Path::new(file.as_str().unwrap()).is_file()) && files.len() > 20, "{lead}");
    let other = rig.shown("a", "how", None).unwrap();
    assert!(other["note"].as_str().unwrap().contains("read nightherd.md first"), "{other}");
    assert_eq!(rig.shown("a", "decide", None).unwrap()["note"], Value::Null);

    // As the skills themselves name them.
    for (skill, file, says) in [
        ("poteto-mode", "playbooks/babysit.md", "### Babysit"),
        ("poteto-mode", "../unslop/SKILL.md", "name: unslop"),
        ("how", "nightherd.md", "# Reading pstack"),
        ("how", "agents/poteto-agent.md", "poteto-mode"),
    ] {
        let shown = rig.shown("a", skill, Some(file)).unwrap();
        assert!(shown["text"].as_str().unwrap().contains(says) && shown["note"].is_null(), "{file}: {shown}");
        assert_eq!(std::fs::read_to_string(shown["path"].as_str().unwrap()).unwrap(), shown["text"].as_str().unwrap());
    }
    for file in ["../../../../a/bot.json", "/etc/hosts", "nope.md", ""] {
        assert_eq!(rig.shown("a", "how", Some(file)), Err("not_found".into()), "{file}");
    }
    assert_eq!(rig.shown("a", "goal", None), Err("not_found".into()), "that pack is off");

    // Its own, with a file that is beside it, and nothing outside.
    rig.ok("skill.write", json!({"bot": "a", "name": "decide", "text": OWN}));
    rig.write("a/skills/decide/more/coins.md", "Heads.");
    assert_eq!(rig.shown("a", "decide", None).unwrap()["text"], OWN);
    assert_eq!(rig.shown("a", "decide", Some("more/coins.md")).unwrap()["text"], "Heads.");
    #[cfg(unix)]
    std::os::unix::fs::symlink(rig.tmp.path().join("a/bot.json"), rig.tmp.path().join("a/skills/decide/link")).unwrap();
    for file in ["../../bot.json", "link", "more", "nope"] {
        assert_eq!(rig.shown("a", "decide", Some(file)), Err("not_found".into()), "{file}");
    }

    let all = rig.ok("library.list", json!({}));
    assert_eq!(all["packs"].as_array().unwrap().len(), 3);
    assert_eq!(rig.ok("library.show", json!({"pack": "pstack"}))["pack"]["license"], "MIT");
    let license = rig.ok("library.show", json!({"pack": "pstack", "file": "LICENSE"}));
    assert!(license["text"].as_str().unwrap().contains("Lauren Tan"), "{license}");
    assert!(rig.ok("library.show", json!({"pack": "grok-build", "name": "goal"}))["text"].as_str().unwrap().contains("xai-org/grok-build"));
    assert_eq!(rig.ask("library.show", json!({"pack": "nope"})), Err("not_found".into()));
}

#[test]
fn a_message_can_begin_with_the_name_of_a_skill() {
    let rig = Rig::new();
    let a = rig.bot("a", json!({"packs": ["everyday"]}));
    let read = rig.say("a", &a, "/decide tea or\ncoffee?");
    assert!(read.starts_with("[herdr] The person started your skill decide. Read it first, with the tool read_skill, or with `"), "{read}");
    assert!(read.contains(" skill show a decide`.") && read.ends_with("with this from them:\n\ntea or\ncoffee?"), "{read}");
    assert!(rig.say("a", &a, "/decide").ends_with("Then do what it says."));
    let said = rig.ok("history.list", json!({"bot": "a"})).to_string();
    assert!(said.contains("/decide tea or") && !said.contains("started your skill"), "{said}");
    // The rest is for its program, or just text.
    for text in ["/clear", "/goal win", "/etc/hosts is empty", "/ decide", "decide", "Look at /decide"] {
        assert_eq!(rig.say("a", &a, text), text);
    }
    rig.ok("skill.write", json!({"bot": "a", "name": "coin", "text": OWN.replace("decide", "coin")}));
    rig.say("a", &a, "Hi");
    assert!(rig.say("a", &a, "/coin").contains("your skill coin"));

    // Nobody but the person begins one.
    rig.bot("b", json!({}));
    rig.ok("dm", json!({"from": "b", "to": "a", "text": "/decide x"}));
    assert!(rig.deliver("a", &a).starts_with("[dm from b] /decide x"));
    rig.ok("room.create", json!({"id": "all", "members": ["a", "b"]}));
    rig.ok("room.send", json!({"room": "all", "text": "@a /decide x"}));
    assert!(!rig.deliver("a", &a).contains("your skill"));

    let own = rig.bot("own", json!({"harness": "mine", "command": ["agent"], "packs": ["everyday"]}));
    let read = rig.say("own", &own, "/decide");
    assert!(read.contains("Read it first, with `") && !read.contains("the tool"), "{read}");
}

#[test]
fn coding_agents_get_the_packs_that_the_person_chose_for_them() {
    let rig = Rig::new();
    let app = tempfile::tempdir().unwrap();
    rig.bot("a", json!({"packs": ["everyday"]}));
    let coding = json!({"coding": true, "working_directory": app.path()});
    let (_, terminal) = rig.job(coding.clone());
    assert!(!rig.core.received(&terminal)[0].contains("skills"));

    rig.ok("settings.update", json!({"coding_packs": ["grok-build", "pstack"]}));
    let folder = rig.home().state_dir().join("library");
    let (_, terminal) = rig.job(coding.clone());
    let read = rig.core.received(&terminal)[0].clone();
    let pstack = format!("in {}: read nightherd.md first. For development work that is not trivial, go on with skills/poteto-mode/SKILL.md", folder.join("pstack").display());
    assert!(read.contains(&pstack) && read.contains("\n  - skills/goal/SKILL.md: Carry a goal"), "{read}");
    assert!(read.contains("not what you may do without asking") && read.contains("\n\nThe job:\n\nFix the login"), "{read}");
    assert!(folder.join("pstack/skills/poteto-mode/SKILL.md").is_file() && !read.contains("everyday"));
    // Other jobs are not coding work.
    let (_, terminal) = rig.job(json!({}));
    assert!(!rig.core.received(&terminal)[0].contains("poteto"));

    // grok finds it in the file that it is sent to.
    rig.ok("settings.update", json!({"coding_agent": "grok", "coding_packs": ["pstack"]}));
    let (task, terminal) = rig.job(coding);
    let argv = rig.core.state().terminals[&terminal].launch.argv.clone();
    assert!(!argv.join(" ").contains("poteto"), "{argv:?}");
    let text = rig.read(format!(".state/context/{}.md", task["id"].as_str().unwrap()));
    assert!(text.contains(&pstack) && !text.contains("skills/goal"), "{text}");
}
