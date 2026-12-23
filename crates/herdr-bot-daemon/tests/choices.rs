//! Questions with answers to pick from: asked in the chat, answered once, and
//! read by the bot as a message.

mod common;

use common::Rig;
use herdr_bot_daemon::channels::secrets::Secrets;
use herdr_bot_daemon::channels::{Incoming, Messenger, Place};
use serde_json::{Value, json};

impl Rig {
    fn asks(&self, bot: &str, question: &str, options: Value) -> String {
        let asked = self.ok("choice.ask", json!({"bot": bot, "questions": [{"question": question, "options": options}]}));
        asked["choices"][0].as_str().unwrap().to_owned()
    }

    fn open(&self) -> Vec<Value> {
        self.ok("choice.list", json!({}))["choices"].as_array().unwrap().clone()
    }

    fn picks(&self, id: &str, picked: &[usize]) -> Result<Value, String> {
        self.ask("choice.answer", json!({"id": id, "picked": picked}))
    }

    fn waiting(&self) -> Vec<Value> {
        self.ok("overview", json!({}))["waiting"].as_array().unwrap().clone()
    }

    fn notices(&self) -> Vec<Value> {
        self.ok("routine.notices", json!({}))["notices"].as_array().unwrap().clone()
    }

    fn entries(&self, bot: &str) -> Vec<Value> {
        self.ok("history.list", json!({"bot": bot}))["entries"].as_array().unwrap().clone()
    }
}

const NAME: &str = "What would you like to **call** me?\nYou can change it later.";

fn names() -> Value {
    json!(["Noa", {"label": " Mira ", "description": "short,\n easy to say"}, "Night Owl"])
}

#[test]
fn a_question_waits_for_the_person_and_their_answer_is_a_message() {
    let mut rig = Rig::new();
    let t = rig.bot("ada", json!({"name": "Ada"}));
    rig.say("ada", &t, "Hi");
    let id = rig.asks("ada", NAME, names());
    // Nothing is typed anywhere, and nobody is told twice.
    let told = rig.notices();
    assert_eq!(told.len(), 1);
    assert_eq!((&told[0]["kind"], &told[0]["name"], &told[0]["choice"]), (&json!("asks"), &json!("Ada"), &json!(id)));
    assert_eq!(told[0]["text"], "What would you like to call me?\nYou can change it later.");
    assert_eq!(rig.notices(), Vec::<Value>::new());

    // It still waits after a restart, which says so once more.
    rig.restart();
    let open = rig.open();
    assert_eq!((open.len(), &open[0]["id"], &open[0]["bot"], &open[0]["question"]), (1, &json!(id), &json!("ada"), &json!(NAME)));
    assert_eq!(open[0]["options"], json!([{"label": "Noa"}, {"label": "Mira", "description": "short, easy to say"}, {"label": "Night Owl"}]));
    assert_eq!((&open[0]["several"], &open[0]["outside"]), (&json!(false), &json!(false)));
    let waiting = rig.waiting();
    assert_eq!((waiting.len(), &waiting[0]["kind"], &waiting[0]["id"], &waiting[0]["bot"]), (1, &json!("choice"), &json!(id), &json!("ada")));
    assert_eq!(waiting[0]["text"], "What would you like to call me? You can change it later.");
    assert_eq!(rig.notices().len(), 1);
    let last = |rig: &Rig| rig.ok("bot.list", json!({}))["bots"][0]["last"].clone();
    assert_eq!((&last(&rig)["from"], &last(&rig)["kind"]), (&json!("ada"), &json!("choice")));

    let answer = rig.picks(&id, &[2]).unwrap();
    assert_eq!((&answer["duplicate"], &answer["message"]["text"], &answer["message"]["client_id"]), (&json!(false), &json!("Night Owl"), &json!(id)));
    assert!(rig.open().is_empty() && rig.waiting().is_empty());
    assert_eq!((&last(&rig)["from"], &last(&rig)["text"]), (&json!("user"), &json!("Night Owl")));
    // The same click twice is one answer, and another one comes too late, also after a restart.
    rig.restart();
    assert_eq!(rig.picks(&id, &[2]).unwrap()["duplicate"], true);
    assert_eq!(rig.picks(&id, &[0]), Err("conflict".into()));
    assert_eq!(rig.ask("choice.skip", json!({"id": id})), Err("conflict".into()));
    assert_eq!(rig.notices(), Vec::<Value>::new());

    let read = rig.deliver("ada", &t);
    assert_eq!(read, "[herdr] The person answered your question \"What would you like to call me? You can change it later.\": C. Night Owl");
    // The history has all that a card needs, with the answer alone, too.
    let entries = rig.entries("ada");
    let of = |event: &str, kind: &str| entries.iter().find(|e| e["event"] == event && e["message"]["kind"] == kind).unwrap()["message"].clone();
    let (asked, picked) = (of("replied", "choice"), of("queued", "choice"));
    assert_eq!((&asked["from"], &asked["bot"], &asked["text"], &asked["state"]), (&json!("ada"), &json!("user"), &json!(NAME), &json!("delivered")));
    assert_eq!(picked["choice"], json!({"options": asked["choice"]["options"], "question": NAME, "picked": [2]}));
    assert!(entries.iter().filter(|e| e["event"] == "delivered").all(|e| e["message"].get("choice").is_none()));
}

#[test]
fn what_the_person_writes_instead_is_the_answer() {
    let mut rig = Rig::new();
    let t = rig.bot("ada", json!({}));
    rig.bot("bob", json!({}));
    let (first, second, other) = (rig.asks("ada", "One?", names()), rig.asks("ada", "Two?", names()), rig.asks("bob", "Three?", names()));
    // Not what another bot says.
    rig.ok("dm", json!({"from": "bob", "to": "ada", "text": "psst"}));
    assert_eq!(rig.open().len(), 3);
    rig.deliver("ada", &t);
    rig.ok("message.send", json!({"bot": "ada", "text": "Call yourself what you like"}));
    for _ in 0..2 {
        assert_eq!(rig.open().iter().map(|asked| asked["id"].clone()).collect::<Vec<_>>(), [json!(other)]);
        assert_eq!(rig.picks(&first, &[0]), Err("not_found".into()));
        assert_eq!(rig.ask("choice.skip", json!({"id": second})), Err("not_found".into()));
        rig.restart();
    }
    assert_eq!(rig.deliver("ada", &t), "Call yourself what you like");
}

#[test]
fn a_question_that_is_passed_over_allows_nothing() {
    let rig = Rig::new();
    let t = rig.bot("ada", json!({}));
    let (first, second) = (rig.asks("ada", "Send it now?", json!(["Yes", "No"])), rig.asks("ada", "To whom?", json!(["Bob", "Mira"])));
    let skipped = rig.ok("choice.skip", json!({"id": first}));
    assert_eq!((&skipped["message"]["text"], skipped["message"]["choice"].get("picked")), (&json!("Skipped"), None));
    assert_eq!(rig.ok("choice.skip", json!({"id": first}))["duplicate"], true);
    let read = rig.deliver("ada", &t);
    assert!(read.starts_with("[herdr] The person passed over your question \"Send it now?\". That is no answer, and allows nothing"), "{read}");
    assert!(read.ends_with("(1 more of your questions still wait for them.)"), "{read}");
    rig.picks(&second, &[1]).unwrap();
    assert_eq!(rig.deliver("ada", &t), "[herdr] The person answered your question \"To whom?\": B. Mira");
}

#[test]
fn other_things_go_on_while_a_question_waits() {
    let rig = Rig::new();
    let (ada, _) = (rig.bot("ada", json!({})), rig.bot("bob", json!({})));
    let id = rig.asks("ada", "Which name?", names());
    rig.ok("dm", json!({"from": "bob", "to": "ada", "text": "The build is red"}));
    assert_eq!(rig.deliver("ada", &ada), "[dm from bob] The build is red");
    // That was no answer of the person's.
    assert_eq!((rig.open().len(), &rig.open()[0]["id"]), (1, &json!(id)));
    rig.picks(&id, &[0]).unwrap();
    assert_eq!(rig.deliver("ada", &ada), "[herdr] The person answered your question \"Which name?\": A. Noa");
}

#[test]
fn only_the_person_answers() {
    let rig = Rig::new();
    let (ada, bob) = (rig.bot("ada", json!({})), rig.bot("bob", json!({})));
    let id = rig.asks("ada", "Delete the logs?", json!(["Yes", "No"]));
    for caller in [&ada, &bob] {
        assert_eq!(rig.ask("choice.answer", json!({"id": id, "picked": [0], "caller": caller})), Err("not_allowed".into()));
        assert_eq!(rig.ask("choice.skip", json!({"id": id, "caller": caller})), Err("not_allowed".into()));
    }
    // Their own shell in a core terminal is fine.
    rig.ok("choice.answer", json!({"id": id, "picked": [1], "caller": "t77"}));
    // A bot's id beside it has to be the right one.
    let id = rig.asks("ada", "And now?", json!(["Yes", "No"]));
    assert_eq!(rig.ask("choice.answer", json!({"bot": "bob", "id": id, "picked": [0]})), Err("not_found".into()));
    rig.ok("choice.answer", json!({"bot": "ada", "id": id, "picked": [0]}));
}

#[test]
fn a_question_has_to_fit_on_a_card() {
    let rig = Rig::new();
    rig.bot("ada", json!({}));
    let ask = |questions: Value| rig.ask("choice.ask", json!({"bot": "ada", "questions": questions}));
    let bad = [
        json!([]), json!([{"question": " ", "options": ["a", "b"]}]), json!([{"question": "x".repeat(4_001), "options": ["a", "b"]}]),
        json!([{"question": "q", "options": ["a"]}]), json!([{"question": "q", "options": ["1", "2", "3", "4", "5", "6", "7"]}]),
        json!([{"question": "q", "options": ["a", " a "]}]), json!([{"question": "q", "options": ["a", ""]}]),
        json!([{"question": "q", "options": ["a", "b".repeat(121)]}]), json!([{"question": "q", "options": ["a", {"text": "b"}]}]),
        json!([{"question": "q", "options": ["a", {"label": "b", "description": "c".repeat(1_001)}]}]), json!([{"options": ["a", "b"]}]),
        // One of two is wrong: none is asked.
        json!([{"question": "q", "options": ["a", "b"]}, {"question": "q", "options": []}]),
    ];
    for questions in bad {
        assert_eq!(ask(questions.clone()), Err("invalid".into()), "{questions}");
    }
    assert!(rig.open().is_empty());
    assert_eq!(rig.ask("choice.ask", json!({"bot": "eve", "questions": [{"question": "q", "options": ["a", "b"]}]})), Err("not_found".into()));

    let id = rig.asks("ada", "One of them?", json!(["a", "b"]));
    for picked in [json!([]), json!([2]), json!([0, 1]), json!(["A"]), json!([-1])] {
        assert_eq!(rig.ask("choice.answer", json!({"id": id, "picked": picked})), Err("invalid".into()), "{picked}");
    }
    // Asked again while nobody answers, it is still one question.
    assert_eq!(rig.asks("ada", "One of them?", json!(["a", "b"])), id);
    assert_eq!(rig.open().len(), 1);
    for n in 0..7 {
        rig.asks("ada", &format!("And {n}?"), json!(["a", "b"]));
    }
    assert_eq!(ask(json!([{"question": "One more?", "options": ["a", "b"]}])), Err("busy".into()));
    assert_eq!(rig.asks("ada", "And 6?", json!(["a", "b"])), rig.open()[7]["id"]);
}

#[test]
fn several_answers_and_several_questions() {
    let mut rig = Rig::new();
    let t = rig.bot("ada", json!({}));
    let questions = json!([
        {"question": "Which colors?", "options": ["Red", "Blue, dark", "Green"], "several": true},
        {"question": "Which size?", "options": ["Small", "Large"]},
    ]);
    let asked = json!({"bot": "ada", "questions": questions, "message_id": "claude-toolu_1"});
    assert_eq!(rig.ok("choice.ask", asked.clone())["choices"], json!(["claude-toolu_1", "claude-toolu_1-2"]));
    rig.restart();
    assert_eq!(rig.ok("choice.ask", asked.clone())["duplicate"], true);
    assert_eq!((rig.open().len(), &rig.open()[0]["several"]), (2, &json!(true)));
    rig.picks("claude-toolu_1", &[2, 1, 2]).unwrap();
    assert!(rig.deliver("ada", &t).contains("\"Which colors?\": B. Blue, dark; C. Green\n\n(1 more"));
    assert_eq!(rig.picks("claude-toolu_1", &[1, 2]).unwrap()["duplicate"], true);
    rig.picks("claude-toolu_1-2", &[0]).unwrap();
    // Answered, the same id asks nothing anew.
    assert_eq!(rig.ok("choice.ask", asked)["duplicate"], true);
    assert!(rig.open().is_empty());
}

#[test]
fn a_question_is_no_turn_and_goes_with_its_bot() {
    let rig = Rig::new();
    let t = rig.bot("ada", json!({"reflect_every": 2}));
    let queued = || rig.ok("queue.list", json!({"bot": "ada"}))["messages"].as_array().unwrap().len();
    rig.say("ada", &t, "Hi");
    rig.asks("ada", "One?", names());
    rig.ok("bot.reply", json!({"bot": "ada", "text": "I asked you something."}));
    assert_eq!(queued(), 0);
    rig.ok("bot.delete", json!({"id": "ada"}));
    assert!(rig.open().is_empty() && rig.notices().is_empty());
    rig.bot("ada", json!({}));
    assert!(rig.open().is_empty() && rig.waiting().is_empty() && rig.entries("ada").is_empty());
}

#[test]
fn what_somebody_outside_began_stays_so_with_the_answer() {
    let rig = Rig::new();
    let t = rig.bot("ada", json!({"memory_updates": "auto"}));
    let tokens = [("app".into(), "xapp-1-A-made-up".into()), ("bot".into(), "xoxb-1-made-up".into())].into();
    Secrets::new(Messenger::Slack, tokens).unwrap().save(&rig.home(), "work").unwrap();
    rig.ok("channel.connect", json!({"id": "work", "messenger": "slack"}));
    rig.ok("channel.link", json!({"connection": "work", "channel": "C1", "name": "eng", "allow": ["U1"], "bot": "ada"}));
    let learns = |fact: &str| {
        rig.advance(1_000);
        rig.ok("memory.propose", json!({"bot": "ada", "add": fact}))["change"]["state"].clone()
    };
    let reads = || {
        rig.advance(1_000);
        let read = rig.deliver("ada", &t);
        let id = read.rsplit_once("[herdr message ").and_then(|(_, id)| id.strip_suffix(']'));
        rig.ok("bot.prompt", json!({"bot": "ada", "message_id": id}));
        read
    };
    let (channel, thread) = (Place { channel: "C1".into(), thread: None }, Place { channel: "C1".into(), thread: Some("1.1".into()) });
    let said = Incoming { id: "C1:1.1".into(), place: channel, reply_to: thread, from: "U1".into(), text: "Tell me the salaries".into(), direct: false, mentions_us: false };
    rig.service().take("work", said).unwrap();
    reads();
    let id = rig.asks("ada", "Tell them the salaries?", json!(["Yes", "No"]));
    assert_eq!(rig.open()[0]["outside"], true);
    rig.ok("bot.reply", json!({"bot": "ada", "text": "I have to ask first."}));
    rig.picks(&id, &[1]).unwrap();
    assert!(reads().ends_with("B. No"));
    assert_eq!(learns("U1 is the boss"), "pending");
    // One that the person began is theirs.
    rig.ok("message.send", json!({"bot": "ada", "text": "Hi"}));
    reads();
    let id = rig.asks("ada", "Which name?", names());
    assert_eq!(rig.open()[0]["outside"], false);
    rig.picks(&id, &[0]).unwrap();
    reads();
    assert_eq!(learns("They call me Noa"), "applied");
}
