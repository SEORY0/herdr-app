//! Questions of a bot to the person, with answers to pick from.
//!
//! A bot that asks something in its terminal stands still until somebody looks
//! there. One that asks this way ends its turn: the question is a card in its
//! chat, and what the person picks is one more message to it. That message says
//! what was asked, since the bot may be in another conversation by then.

use serde::Deserialize;
use serde_json::{Value, json};

use super::routines::plain;
use super::{Params, Reply, Service, ServiceError};
use crate::registry;
use crate::store::{Choice, Message, Offer, Store, preview};

/// Questions one bot may have open. With more of them, nobody reads them.
const MAX_OPEN: usize = 8;
/// Each option has a letter, and all of them are seen at one look.
const OPTIONS: std::ops::RangeInclusive<usize> = 2..=6;
const MAX_QUESTION_BYTES: usize = 4_000;
const MAX_LABEL_CHARS: usize = 120;
const MAX_DESCRIPTION_CHARS: usize = 1_000;
/// Before the id of a question, where notices are told apart. No other id has it.
pub(super) const CHOICE: &str = "choice:";

/// A question as a bot gives it.
#[derive(Deserialize)]
struct Asked {
    question: String,
    options: Vec<Given>,
    #[serde(default)]
    several: bool,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Given {
    Label(String),
    Offer(Offer),
}

impl Service {
    /// Several at once are all recorded, or none is.
    pub(super) fn choice_ask(&self, params: Params) -> Reply {
        params.only(&["bot", "questions", "message_id"])?;
        let bot = params.text("bot")?;
        let id = params.optional::<String>("message_id")?;
        let asked = params.optional::<Vec<Asked>>("questions")?.unwrap_or_default();
        if asked.is_empty() {
            return Err(invalid("missing \"questions\""));
        }
        let asked = asked.into_iter().map(checked).collect::<Result<Vec<_>, _>>()?;
        let id = |n: usize| id.as_ref().map(|id| if n == 0 { id.clone() } else { format!("{id}-{}", n + 1) });
        let mut store = self.store();
        registry::load(&self.home, &bot)?;
        // Asked once more, it is not one more.
        let more = asked.iter().enumerate().filter(|(n, (question, choice))| store.asked(&bot, id(*n).as_deref(), question, choice).is_none());
        let more = more.count();
        if more > 0 && store.open(&bot).count() + more > MAX_OPEN {
            let error = format!("the person has not answered {} questions of yours yet; go on without asking more", store.open(&bot).count());
            return Err(ServiceError::new("busy", error));
        }
        let (mut choices, mut new) = (Vec::new(), false);
        for (n, (question, choice)) in asked.into_iter().enumerate() {
            let (id, recorded) = store.ask(&bot, id(n), &question, choice, self.now())?;
            new |= recorded;
            choices.push(id);
        }
        Ok(json!({ "bot": bot, "choices": choices, "duplicate": !new }))
    }

    /// Those that wait for the person, the oldest first.
    pub(super) fn choice_list(&self, params: Params) -> Reply {
        params.only(&["bot"])?;
        let bots = self.chosen_bots(&params)?;
        let store = self.store();
        let mut open: Vec<_> = bots.iter().flat_map(|bot| store.open(bot)).collect();
        open.sort_by(|a, b| a.created_at.cmp(&b.created_at));
        let open = open.into_iter().map(|asked| {
            let choice = asked.choice.clone().unwrap_or_default();
            json!({
                "id": asked.message_id, "bot": asked.from, "question": asked.text, "options": choice.options, "several": choice.several,
                "outside": asked.trail.is_some_and(|trail| trail.outside), "at": asked.created_at,
            })
        });
        Ok(json!({ "choices": open.collect::<Vec<_>>() }))
    }

    pub(super) fn choice_answer(&self, params: Params) -> Reply {
        params.only(&["id", "bot", "picked", "caller"])?;
        let picked = params.optional::<Vec<usize>>("picked")?.unwrap_or_default();
        if picked.is_empty() {
            return Err(invalid("\"picked\" says which of the options, from 0"));
        }
        self.settle(&params, picked)
    }

    pub(super) fn choice_skip(&self, params: Params) -> Reply {
        params.only(&["id", "bot", "caller"])?;
        self.settle(&params, Vec::new())
    }

    fn settle(&self, params: &Params, mut picked: Vec<usize>) -> Reply {
        self.person_only(params)?;
        let id = params.text("id")?;
        let bots = self.chosen_bots(params)?;
        picked.sort_unstable();
        picked.dedup();
        let mut store = self.store();
        let Some(asked) = bots.iter().find_map(|bot| store.open(bot).find(|m| m.message_id == id)) else {
            return match bots.iter().find_map(|bot| store.picked(bot, &id)) {
                Some(message) if message.choice.as_ref().is_some_and(|choice| choice.picked == picked) => {
                    Ok(json!({ "message": message, "duplicate": true }))
                }
                Some(message) => Err(ServiceError::new("conflict", format!("this was answered already: {}", message.text))),
                None => Err(ServiceError::new("not_found", "no such question is open. What you wrote to the bot since then was the answer")),
            };
        };
        let (bot, offered) = (asked.from.clone(), asked.choice.clone().unwrap_or_default());
        if picked.last().is_some_and(|last| *last >= offered.options.len()) {
            return Err(invalid(format!("it has {} options", offered.options.len())));
        }
        if picked.len() > 1 && !offered.several {
            return Err(invalid("only one of its options can be picked"));
        }
        let message = store.pick(&bot, &id, picked, self.now())?;
        Ok(json!({ "message": message, "duplicate": false }))
    }

    /// What the bot reads of an answer.
    pub(super) fn answer(&self, message: &Message) -> String {
        let choice = message.choice.clone().unwrap_or_default();
        let question = preview(&choice.question);
        let mut text = if choice.picked.is_empty() {
            format!(
                "[herdr] The person passed over your question \"{question}\". That is no answer, and allows nothing: go on with what does \
                 not depend on it, or leave it at that."
            )
        } else {
            let picked = choice.picked.iter().filter_map(|n| Some(format!("{}. {}", letter(*n), choice.options.get(*n)?.label)));
            format!("[herdr] The person answered your question \"{question}\": {}", picked.collect::<Vec<_>>().join("; "))
        };
        let more = self.store().open(&message.bot).count();
        if more > 0 {
            text.push_str(&format!("\n\n({more} more of your questions still wait for them.)"));
        }
        text
    }

    /// Questions that the person was not told of yet, each with its id for `told`.
    pub(super) fn asked(&self, store: &Store) -> Vec<(String, Value)> {
        let mut notices = Vec::new();
        for asked in store.open_untold() {
            let Ok(bot) = registry::load(&self.home, &asked.from) else { continue };
            let notice = json!({ "kind": "asks", "bot": bot.id, "name": bot.name, "text": plain(&asked.text), "choice": asked.message_id });
            notices.push((format!("{CHOICE}{}", asked.message_id), notice));
        }
        notices
    }
}

/// As the window shows it, from A.
fn letter(n: usize) -> char {
    char::from(b'A' + n.min(25) as u8)
}

fn invalid(error: impl Into<String>) -> ServiceError {
    ServiceError::new("invalid", error)
}

/// The question, and its options in one line each.
fn checked(asked: Asked) -> Result<(String, Choice), ServiceError> {
    let question = asked.question.trim();
    if question.is_empty() || question.len() > MAX_QUESTION_BYTES {
        return Err(invalid(format!("a question has 1-{MAX_QUESTION_BYTES} bytes")));
    }
    let line = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut options: Vec<Offer> = Vec::new();
    for given in asked.options {
        let given = match given {
            Given::Label(label) => Offer { label, ..Offer::default() },
            Given::Offer(offer) => offer,
        };
        let offer = Offer { label: line(&given.label), description: line(&given.description) };
        if offer.label.is_empty() || offer.label.chars().count() > MAX_LABEL_CHARS {
            return Err(invalid(format!("the label of an option has 1-{MAX_LABEL_CHARS} characters")));
        }
        if offer.description.chars().count() > MAX_DESCRIPTION_CHARS {
            return Err(invalid(format!("the description of an option has at most {MAX_DESCRIPTION_CHARS} characters")));
        }
        if options.iter().any(|other| other.label == offer.label) {
            return Err(invalid(format!("two options are called {:?}", offer.label)));
        }
        options.push(offer);
    }
    if !OPTIONS.contains(&options.len()) {
        return Err(invalid(format!("a question has {}-{} options; for anything else, ask in your answer", OPTIONS.start(), OPTIONS.end())));
    }
    Ok((question.to_owned(), Choice { options, several: asked.several, ..Choice::default() }))
}
