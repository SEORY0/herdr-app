//! Coding work in the cloud: from the folder to the report, with a folder in
//! place of GitHub and the test in place of the session. No `claude` is run.

mod common;

use common::Rig;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::process::Command;

const MINUTE: u64 = 60_000;

fn git(dir: &Path, args: &[&str]) -> String {
    let mut command = Command::new("git");
    command.arg("-C").arg(dir).args(["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false"]).args(args);
    let out = command.output().unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8(out.stdout).unwrap().trim().to_owned()
}

/// A project here, what is on GitHub, and the session's own copy of that.
struct Places {
    _tmp: tempfile::TempDir,
    app: PathBuf,
    hub: PathBuf,
    session: PathBuf,
}

impl Places {
    fn new() -> Self {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let (app, hub, session) = (root.join("app"), root.join("hub.git"), root.join("session"));
        git(&root, &["init", "-q", "--bare", "-b", "main", "hub.git"]);
        git(&root, &["init", "-q", "-b", "main", "app"]);
        std::fs::write(app.join("a.txt"), "one\n").unwrap();
        git(&app, &["add", "."]);
        git(&app, &["commit", "-qm", "first"]);
        git(&app, &["remote", "add", "origin", hub.to_str().unwrap()]);
        git(&app, &["push", "-q", "origin", "main"]);
        git(&root, &["clone", "-q", hub.to_str().unwrap(), "session"]);
        Self { _tmp: tmp, app, hub, session }
    }

    /// What the session pushes: a change, and a commit with this message.
    fn push(&self, branch: &str, message: &str) {
        git(&self.session, &["checkout", "-q", "-B", branch, "origin/main"]);
        std::fs::write(self.session.join("b.txt"), message).unwrap();
        git(&self.session, &["add", "."]);
        git(&self.session, &["commit", "-qm", "work"]);
        git(&self.session, &["commit", "-q", "--allow-empty", "-m", message]);
        git(&self.session, &["push", "-q", "-f", "origin", branch]);
    }
}

impl Rig {
    fn cloud(&self, app: &Path, more: Value) -> Result<Value, String> {
        let mut params = json!({"bot": "a", "text": "Fix the login", "title": "Login", "cloud": true, "working_directory": app});
        params.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        Ok(self.ask("task.start", params)?["task"].clone())
    }

    fn task(&self, id: &str) -> Value {
        self.ok("task.show", json!({"id": id}))["task"].clone()
    }

    fn step(&self, id: &str) -> String {
        self.service().tend(id).unwrap();
        self.task(id)["state"].as_str().unwrap().to_owned()
    }

    /// Its terminal ran `claude --cloud`, and ended.
    fn handed(&self, id: &str) -> Vec<String> {
        assert_eq!(self.step(id), "running");
        let argv = self.ok("task.hand_over", json!({"id": id}))["argv"].clone();
        self.ok("task.handed_over", json!({"id": id}));
        self.core.state().terminals.remove(self.task(id)["terminal"].as_str().unwrap());
        serde_json::from_value(argv).unwrap()
    }
}

fn id(task: &Value) -> &str {
    task["id"].as_str().unwrap()
}

#[test]
fn a_job_goes_to_the_cloud_and_its_report_comes_back_from_github() {
    let mut rig = Rig::new();
    let places = Places::new();
    let a = rig.bot("a", json!({}));
    // An old branch of another session is nothing new.
    places.push("claude/old", "Old\n\nNightherd-Job: s-0");
    std::fs::write(places.app.join("a.txt"), "two\n").unwrap();
    let task = rig.cloud(&places.app, json!({})).unwrap();
    let id = id(&task);
    assert_eq!((&task["harness"], &task["coding"]), (&json!("claude"), &json!(true)));
    assert_eq!((&task["cloud"]["from_branch"], &task["cloud"]["uncommitted"]), (&json!("main"), &json!(true)));
    assert_eq!(task["cloud"].get("seen"), None);

    // The terminal asks for the job itself: a command line would show it to everybody.
    rig.step(id);
    let terminal = rig.task(id)["terminal"].as_str().unwrap().to_owned();
    let launched = rig.core.state().terminals[&terminal].launch.clone();
    assert_eq!(launched.argv[3..], ["task", "hand-over", id]);
    assert_eq!(launched.cwd, places.app);
    let argv = rig.handed(id);
    assert_eq!(argv[..2], ["claude", "--cloud"]);
    assert!(argv.len() == 3 && argv[2].contains("Fix the login") && argv[2].contains(&format!("\nNightherd-Job: {id}\n")), "{argv:?}");
    // Two runs would be two sessions.
    assert_eq!(rig.ask("task.hand_over", json!({"id": id})), Err("refused".into()));

    assert_eq!(rig.step(id), "running");
    places.push("claude/other", "Not mine\n\nNightherd-Job: s-9");
    rig.advance(MINUTE);
    assert_eq!(rig.step(id), "running");
    // The session goes on while the machine is off, for longer than anybody would wait.
    places.push("claude/fix-login-x1", &format!("Fixed the login\n\n12 tests pass.\n\nNightherd-Job: {id}"));
    git(&places.session, &["commit", "-q", "--allow-empty", "-m", "a review came after it"]);
    git(&places.session, &["push", "-q", "origin", "claude/fix-login-x1"]);
    rig.advance(3 * 24 * 60 * MINUTE);
    rig.restart();
    assert_eq!(rig.step(id), "done");
    let done = rig.task(id);
    assert_eq!((&done["report"], &done["cloud"]["branch"]), (&json!("Fixed the login\n\n12 tests pass."), &json!("claude/fix-login-x1")));
    let read = rig.deliver("a", &a);
    assert!(read.starts_with("[herdr subagent] The coding agent in the cloud you started finished."), "{read}");
    assert!(read.contains("\"branch\": \"claude/fix-login-x1\"") && read.contains("\"without_uncommitted_changes\": true"), "{read}");
    // Nothing here changed but what git knows of GitHub.
    assert_eq!(std::fs::read_to_string(places.app.join("a.txt")).unwrap(), "two\n");
    assert_eq!(git(&places.app, &["branch", "--show-current"]), "main");
    assert_eq!(git(&places.app, &["rev-parse", "origin/claude/fix-login-x1"]), git(&places.session, &["rev-parse", "HEAD"]));
    assert_eq!(rig.step(id), "done");
}

/// The daemon asks GitHub while `claude` starts the session. That takes a moment, in which the terminal may be done and gone.
#[cfg(unix)]
#[test]
fn a_session_that_came_about_during_a_look_at_github_is_there() {
    let rig = Rig::new();
    let places = Places::new();
    rig.bot("a", json!({}));
    let task = rig.cloud(&places.app, json!({})).unwrap();
    let id = id(&task);
    rig.step(id);
    assert_eq!(rig.step(id), "running");
    rig.ok("task.hand_over", json!({"id": id}));
    let (asked, answer) = (places.app.with_extension("asked"), places.app.with_extension("answer"));
    let slow = format!("touch '{}'; while [ ! -e '{}' ]; do sleep 0.02; done; git-upload-pack", asked.display(), answer.display());
    git(&places.app, &["config", "remote.origin.uploadpack", &slow]);
    std::thread::scope(|scope| {
        let look = scope.spawn(|| rig.step(id));
        while !asked.exists() && !look.is_finished() {
            std::thread::yield_now();
        }
        rig.ok("task.handed_over", json!({"id": id}));
        rig.core.state().terminals.remove(rig.task(id)["terminal"].as_str().unwrap());
        std::fs::write(&answer, "").unwrap();
        assert_eq!(look.join().unwrap(), "running");
    });
    assert!(asked.exists());
    assert_eq!(rig.task(id).get("error"), None);
}

#[test]
fn only_what_is_on_github_can_go() {
    let rig = Rig::new();
    let places = Places::new();
    rig.bot("a", json!({}));
    let refused = |dir: &Path, more: Value| rig.cloud(dir, more).unwrap_err();
    assert_eq!(refused(places.app.parent().unwrap(), json!({})), "invalid");
    for more in [json!({"harness": "codex"}), json!({"model": "opus"}), json!({"command": ["x"]})] {
        assert_eq!(refused(&places.app, more.clone()), "invalid", "{more}");
    }
    git(&places.app, &["commit", "-q", "--allow-empty", "-m", "not pushed"]);
    assert_eq!(refused(&places.app, json!({})), "invalid");
    git(&places.app, &["push", "-q", "origin", "main"]);
    rig.cloud(&places.app, json!({})).unwrap();
    git(&places.app, &["checkout", "-q", "-b", "new"]);
    assert_eq!(refused(&places.app, json!({})), "invalid");
    git(&places.app, &["checkout", "-q", "--detach"]);
    assert_eq!(refused(&places.app, json!({})), "invalid");
    git(&places.app, &["checkout", "-q", "main"]);
    git(&places.app, &["remote", "set-url", "origin", "https://gitlab.com/me/app"]);
    assert_eq!(refused(&places.app, json!({})), "invalid");
}

#[test]
fn bots_use_the_cloud_only_as_the_person_allowed() {
    let rig = Rig::new();
    let (places, other) = (Places::new(), Places::new());
    let a = rig.bot("a", json!({}));
    let by_bot = |dir: &Path| rig.cloud(dir, json!({"caller": a})).map(|task| task["cloud"]["from_branch"].clone());
    assert_eq!(by_bot(&places.app), Err("not_allowed".into()));
    rig.ok("settings.update", json!({"projects": [places.app], "primary": "a"}));
    let told = || rig.ok("context.show", json!({"bot": "a"}))["text"].as_str().unwrap().to_owned();
    assert!(!told().contains("go to the cloud"));
    assert_eq!(rig.ask("settings.update", json!({"coding_cloud": true, "caller": a})), Err("not_allowed".into()));
    rig.ok("settings.update", json!({"coding_cloud": true}));
    assert!(told().contains("`cloud` set to true"));
    assert_eq!(by_bot(&places.app), Ok(json!("main")));
    assert_eq!(by_bot(&other.app), Err("not_allowed".into()));
}

#[test]
fn what_goes_wrong_is_told() {
    let rig = Rig::new();
    let places = Places::new();
    let a = rig.bot("a", json!({}));
    let start = || rig.cloud(&places.app, json!({})).unwrap()["id"].as_str().unwrap().to_owned();

    // The person did not trust the folder, or is not signed in.
    let id = start();
    rig.step(&id);
    rig.ok("task.hand_over", json!({"id": id}));
    rig.ok("task.handed_over", json!({"id": id, "failed": "claude did not start a session"}));
    assert_eq!(rig.task(&id)["state"], "failed");
    assert!(rig.deliver("a", &a).contains("claude did not start a session"));

    // Its terminal ended before it ran anything.
    let id = start();
    rig.step(&id);
    rig.core.state().terminals.remove(rig.task(&id)["terminal"].as_str().unwrap());
    assert_eq!(rig.step(&id), "running");
    rig.advance(5_000);
    assert_eq!(rig.step(&id), "failed");
    rig.deliver("a", &a);

    // GitHub cannot be reached: not the end, also not after a day.
    let id = start();
    rig.handed(&id);
    let away = places.hub.with_extension("away");
    std::fs::rename(&places.hub, &away).unwrap();
    rig.advance(25 * 60 * MINUTE);
    assert_eq!(rig.step(&id), "running");
    assert!(rig.task(&id)["error"].as_str().unwrap().contains("cannot look for its report"), "{}", rig.task(&id));
    std::fs::rename(&away, &places.hub).unwrap();
    assert_eq!(rig.step(&id), "running", "not at every step");
    rig.advance(MINUTE);
    assert_eq!(rig.step(&id), "failed");
    assert!(rig.deliver("a", &a).contains("within a day"));

    // It cannot be ended from here, and nobody is told otherwise.
    let id = start();
    rig.handed(&id);
    let stopped = rig.ok("task.stop", json!({"id": id}))["task"].clone();
    assert!(stopped["error"].as_str().unwrap().contains("https://claude.ai/code"), "{stopped}");
    places.push("claude/late", &format!("Late\n\nNightherd-Job: {id}"));
    rig.advance(MINUTE);
    assert_eq!(rig.step(&id), "stopped");
}
