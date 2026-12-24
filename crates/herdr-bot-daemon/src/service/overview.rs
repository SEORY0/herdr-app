//! Everything at one look, for a window: what there is, what is under way, what
//! waits for the person, and what was done lately.

use serde_json::{Map, Value, json};

use super::channels::for_the_person;
use super::{Params, Reply, Service, ServiceError};
use crate::autostart;
use crate::changes::{BY_FILE, BY_USER, ChangeState};
use crate::channels::store::OutState;
use crate::registry;
use crate::routines::{RoutineState, Run, RunState};
use crate::store::{Store, preview};
use crate::tasks::{Task, TaskState};
use crate::time;

const DEFAULT_ACTIVITY: usize = 50;

impl Service {
    /// The lists that have an operation of their own, as those give them. Jobs
    /// are those under way.
    pub(super) fn overview(&self, params: Params) -> Reply {
        params.only(&[])?;
        let none = Map::new();
        let mut bots = self.bot_list()?;
        let waiting = self.waiting(&self.store());
        let mut problems = bots["problems"].take();
        // Edited by hand, it may not be readable. The rest still is.
        let settings = self.settings_json().unwrap_or_else(|e| {
            if let Some(problems) = problems.as_array_mut() {
                problems.push(json!({ "id": "settings", "error": e.message }));
            }
            Value::Null
        });
        Ok(json!({
            "daemon": self.status()?,
            "problems": problems,
            "bots": bots["bots"].take(),
            "rooms": self.room_list(Params(&none))?["rooms"],
            "routines": self.routine_list(Params(&none))?["routines"],
            "tasks": self.task_list(Params(&none))?["tasks"],
            "channels": self.channel_list(Params(&none))?["connections"],
            "waiting": waiting,
            "settings": settings,
            "autostart": autostart::status(&self.home),
        }))
    }

    /// What only the person can decide, the oldest first.
    fn waiting(&self, store: &Store) -> Vec<Value> {
        let mut all = Vec::new();
        for bot in registry::list(&self.home).map(|(bots, _)| bots).unwrap_or_default() {
            for change in store.changes.list(&bot.id).iter().filter(|c| c.state == ChangeState::Pending) {
                let text = change.summary.as_ref().or(change.append.as_ref()).or(change.after.as_ref());
                all.push(json!({
                    "kind": "change", "id": change.id, "bot": bot.id, "title": change.subject,
                    "text": preview(text.map_or("", |text| text)), "at": change.created_at,
                }));
            }
            for asked in store.open(&bot.id) {
                all.push(json!({
                    "kind": "choice", "id": asked.message_id, "bot": bot.id, "title": "", "text": preview(&asked.text), "at": asked.created_at,
                }));
            }
        }
        for routine in store.routines.all().filter(|r| r.state == RoutineState::Proposed) {
            all.push(json!({
                "kind": "routine", "id": routine.id, "bot": routine.bot, "title": routine.name,
                "text": preview(&routine.prompt), "when": routine.when, "at": routine.created_at,
            }));
        }
        for out in store.channels.outgoing().filter(|out| for_the_person(out)) {
            all.push(json!({
                "kind": "outgoing", "id": out.id, "bot": out.bot, "title": out.link, "text": preview(&out.text),
                "state": out.state, "at": out.created_at,
            }));
        }
        for task in store.tasks.all().filter(|t| t.state == TaskState::Blocked) {
            all.push(json!({
                "kind": "task", "id": task.id, "bot": task.bot, "title": task.title, "text": "",
                "terminal": task.terminal, "at": task.updated_at,
            }));
        }
        all.sort_by(|a, b| a["at"].as_str().cmp(&b["at"].as_str()));
        all
    }

    /// What bots and their subagents finished, the latest first: runs of
    /// routines, jobs, changes to what a bot knows, and posts to channels.
    /// `done` and `failed` count the runs and jobs, also those past `limit`.
    pub(super) fn activity(&self, params: Params) -> Reply {
        params.only(&["bot", "since", "limit"])?;
        let bot = params.optional::<String>("bot")?;
        if let Some(bot) = &bot {
            registry::load(&self.home, bot)?;
        }
        let since = match params.optional::<String>("since")? {
            Some(since) => time::parse(&since).ok_or_else(|| ServiceError::new("invalid", "since is a time such as 2026-12-22T09:00:00.000Z"))?,
            None => 0,
        };
        let limit = params.optional("limit")?.unwrap_or(DEFAULT_ACTIVITY);
        let store = self.store();
        let wanted = |of: &str, at: &str| bot.as_ref().is_none_or(|bot| bot == of) && time::parse(at).is_some_and(|at| at >= since);

        let mut all = Vec::new();
        let over = |run: &&Run| matches!(run.state, RunState::Done | RunState::Failed) && wanted(&run.bot, &run.updated_at);
        for run in store.routines.all_runs().filter(over) {
            let text = if run.state == RunState::Failed { &run.error } else { &run.answer };
            all.push(json!({
                "kind": "run", "id": run.id, "bot": run.bot, "routine": run.routine,
                "title": store.routines.find(&run.routine).map(|r| &r.name),
                "text": preview(text.as_deref().unwrap_or_default()), "state": run.state, "nothing_new": run.nothing_new,
                "task": run.task, "at": run.updated_at,
            }));
        }
        // The job of a run is told as that run.
        let over = |task: &&Task| matches!(task.state, TaskState::Done | TaskState::Failed) && task.run.is_none() && wanted(&task.bot, &task.updated_at);
        for task in store.tasks.all().filter(over) {
            let text = task.report.as_ref().or(task.error.as_ref());
            all.push(json!({
                "kind": "task", "id": task.id, "bot": task.bot, "title": task.title,
                "text": preview(text.map_or("", |text| text)), "state": task.state, "at": task.updated_at,
            }));
        }
        let (mut done, mut failed) = (0, 0);
        for item in &all {
            match item["state"].as_str() {
                Some("done") => done += 1,
                Some("failed") => failed += 1,
                _ => {}
            }
        }
        for config in registry::list(&self.home)?.0 {
            let changes = store.changes.list(&config.id).iter();
            for change in changes.filter(|c| c.state == ChangeState::Applied && ![BY_USER, BY_FILE].contains(&c.from.as_str())) {
                if wanted(&config.id, &change.created_at) {
                    all.push(json!({
                        "kind": "change", "id": change.id, "bot": config.id, "title": change.subject,
                        "text": preview(change.summary.as_deref().unwrap_or_default()), "state": change.state, "at": change.created_at,
                    }));
                }
            }
        }
        for out in store.channels.outgoing().filter(|out| out.state == OutState::Sent) {
            if let Some(of) = out.bot.as_ref().filter(|of| wanted(of, &out.updated_at)) {
                all.push(json!({
                    "kind": "outgoing", "id": out.id, "bot": of, "title": out.link, "text": preview(&out.text),
                    "state": out.state, "at": out.updated_at,
                }));
            }
        }
        all.sort_by(|a, b| b["at"].as_str().cmp(&a["at"].as_str()));
        let more = all.len() > limit;
        all.truncate(limit);
        Ok(json!({ "activity": all, "done": done, "failed": failed, "more": more }))
    }
}
