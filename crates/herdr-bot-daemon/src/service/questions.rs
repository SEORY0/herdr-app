//! Bots and subagents that ask the person something in their terminals. While
//! nobody looks at a terminal, nobody would know: a window or the system says
//! it, once for each time.

use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

use super::Service;
use crate::core::{BOT_LABEL, Status, TASK_LABEL};
use crate::registry;
use crate::store::Store;

/// A harness's own reviewer answers what it can within seconds.
const ASKS_MS: u64 = 10_000;
/// A program that just started says nothing of itself for a while. Later than
/// this it more likely asks something first.
const SILENT_MS: u64 = 45_000;
/// Grok Build says nothing of itself at all. After so long without its report
/// somebody had better look.
const QUIET_MS: u64 = 10 * 60_000;
/// Before the id of whoever asks, where notices are told apart. No id has it.
pub(super) const QUESTION: &str = "asks:";

/// Who asks something, and since when. By label and id, such as `herdr.bot=ada`.
pub(super) type Asking = HashMap<String, Question>;

#[derive(Debug)]
pub(super) struct Question {
    since_ms: u64,
    /// It never said a word of itself, so it is not sure that it asks.
    silent: bool,
    told: bool,
}

impl Service {
    /// What nobody was told of yet, each with the id for [`Self::question_told`].
    /// It knows of terminals what core's events said.
    pub(super) fn questions(&self, store: &Store) -> Vec<(String, Value)> {
        let terminals: Vec<_> = {
            let known = self.terminals.lock().unwrap();
            // Core is away, and with it the word on every terminal. What is known to ask may ask still.
            if known.is_empty() {
                return Vec::new();
            }
            // Not those on other machines.
            known.iter().filter(|(address, _)| !address.contains('/')).map(|(address, terminal)| (address.clone(), terminal.clone())).collect()
        };
        let now = self.now();
        let mut asking = self.asking.lock().unwrap();
        let (mut still, mut notices) = (HashSet::new(), Vec::new());
        for (address, terminal) in terminals {
            let silent = matches!(terminal.status, None | Some(Status::Unknown));
            if !silent && !matches!(terminal.status, Some(Status::Blocked | Status::Error)) {
                continue;
            }
            let mut wait = if silent { SILENT_MS } else { ASKS_MS };
            let (key, bot, name) = if let Some(id) = terminal.labels.get(BOT_LABEL) {
                let Ok(config) = registry::load(&self.home, id) else { continue };
                // Without messages it has nothing to begin, and a program of the
                // person's own may never say what it is at.
                let counts = store.counts(Some(id));
                if silent && (config.command.is_some() || counts.queued + counts.delivering == 0) {
                    continue;
                }
                (format!("{BOT_LABEL}={id}"), config.id, config.name)
            } else if let Some(task) = terminal.labels.get(TASK_LABEL).and_then(|id| store.tasks.find(id)) {
                // Its harness says nothing before the job is in.
                if !task.state.open() || silent && !task.at_launch() && (task.sent || !task.known_harness) {
                    continue;
                }
                if silent && task.at_launch() {
                    match &task.cloud {
                        Some(cloud) if cloud.handed => continue,
                        // `claude` asks first whether to trust the folder.
                        Some(_) => {}
                        None => wait = QUIET_MS,
                    }
                }
                (format!("{TASK_LABEL}={}", task.id), task.bot.clone(), task.title.clone())
            } else {
                continue;
            };
            let question = asking.entry(key.clone()).or_insert(Question { since_ms: now, silent, told: false });
            if question.silent && !silent {
                // Now it says so itself.
                *question = Question { since_ms: now, silent, told: question.told };
            }
            if !question.told && now.saturating_sub(question.since_ms) >= wait {
                let text = match silent {
                    true if wait == QUIET_MS => "It has not reported yet, and does not say whether it still works. It may ask something in its terminal.",
                    true => "It has not begun. Its program may ask something first, such as whether to trust the folder.",
                    false => "It asks something in its terminal, and waits for you.",
                };
                notices.push((format!("{QUESTION}{key}"), json!({ "kind": "asks", "bot": bot, "name": name, "text": text, "terminal": address })));
            }
            still.insert(key);
        }
        asking.retain(|key, _| still.contains(key));
        notices.sort_by(|a, b| a.0.cmp(&b.0));
        notices
    }

    pub(super) fn question_told(&self, key: &str) {
        if let Some(question) = self.asking.lock().unwrap().get_mut(key) {
            question.told = true;
        }
    }
}
