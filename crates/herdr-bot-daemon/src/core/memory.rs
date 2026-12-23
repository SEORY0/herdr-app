//! A core in memory, for tests.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard};

use super::{CoreClient, CoreError, CoreEvent, CoreInfo, Launch, Status, Terminal, TerminalRecord, is_bare_shell};

#[derive(Default)]
pub struct MemoryCore {
    state: Mutex<MemoryState>,
}

#[derive(Default)]
pub struct MemoryState {
    pub terminals: BTreeMap<String, MemoryTerminal>,
    pub started: usize,
    /// Every call fails as it does without hc.
    pub down: bool,
    /// Errors for the next sends, first one first.
    pub send_errors: Vec<CoreError>,
    pub start_error: Option<CoreError>,
    /// What the next look of `watch` passes on.
    pub events: Vec<CoreEvent>,
}

pub struct MemoryTerminal {
    pub launch: Launch,
    pub status: Status,
    pub received: Vec<String>,
    pub parent: Option<String>,
}

impl MemoryCore {
    pub fn state(&self) -> MutexGuard<'_, MemoryState> {
        self.state.lock().unwrap()
    }

    pub fn set_status(&self, address: &str, status: Status) {
        self.state().terminals.get_mut(address).unwrap().status = status;
    }

    /// What a reboot does to a kept terminal: a shell is there instead of the program.
    pub fn lose_program(&self, address: &str) {
        let mut state = self.state();
        let terminal = state.terminals.get_mut(address).unwrap();
        terminal.launch.argv = vec!["/bin/zsh".into(), "-l".into()];
        terminal.status = Status::Unknown;
    }

    pub fn received(&self, address: &str) -> Vec<String> {
        self.state().terminals[address].received.clone()
    }

    fn up(&self) -> Result<MutexGuard<'_, MemoryState>, CoreError> {
        let state = self.state();
        if state.down {
            return Err(CoreError::Unavailable("core is down".into()));
        }
        Ok(state)
    }
}

impl CoreClient for MemoryCore {
    fn probe(&self) -> Result<CoreInfo, CoreError> {
        self.up().map(|_| CoreInfo {
            hc: PathBuf::from("memory"),
            version: "hc 0.0.0".into(),
        })
    }

    fn find(&self, label: &str, value: &str) -> Result<Option<Terminal>, CoreError> {
        let state = self.up()?;
        let mut terminals = state.terminals.iter();
        let found = terminals
            .find(|(_, t)| t.launch.labels.get(label).is_some_and(|v| v == value))
            .map(|(address, t)| Terminal {
                address: address.clone(),
                status: t.status,
            });
        Ok(found)
    }

    fn get(&self, address: &str) -> Result<Option<TerminalRecord>, CoreError> {
        let state = self.up()?;
        Ok(state.terminals.get(address).map(|t| TerminalRecord {
            labels: t.launch.labels.clone(),
            parent: t.parent.clone(),
            bare_shell: is_bare_shell(&t.launch.argv),
        }))
    }

    /// The program reports nothing until a test says so.
    fn start(&self, launch: &Launch) -> Result<String, CoreError> {
        let mut state = self.up()?;
        if let Some(error) = state.start_error.clone() {
            return Err(error);
        }
        state.started += 1;
        let address = format!("t{}", state.started);
        let terminal = MemoryTerminal {
            launch: launch.clone(),
            status: Status::Unknown,
            received: Vec::new(),
            parent: launch.parent.clone(),
        };
        state.terminals.insert(address.clone(), terminal);
        Ok(address)
    }

    /// A prompt starts a turn, as an agent's would.
    fn send(&self, terminal: &Terminal, text: &str) -> Result<(), CoreError> {
        let mut state = self.up()?;
        if !state.send_errors.is_empty() {
            return Err(state.send_errors.remove(0));
        }
        let target = state
            .terminals
            .get_mut(&terminal.address)
            .ok_or_else(|| CoreError::NotReady("no such terminal".into()))?;
        if !target.status.ready() {
            return Err(CoreError::NotReady("busy".into()));
        }
        target.received.push(text.to_owned());
        target.status = Status::Working;
        Ok(())
    }

    fn kill(&self, address: &str) -> Result<(), CoreError> {
        let mut state = self.up()?;
        let mut ended = vec![address.to_owned()];
        while let Some(address) = ended.pop() {
            state.terminals.remove(&address);
            let children = state.terminals.iter().filter(|(_, t)| t.parent.as_ref() == Some(&address) && !t.launch.outlive_parent);
            ended.extend(children.map(|(address, _)| address.clone()));
        }
        Ok(())
    }

    fn watch(&self, each: &mut dyn FnMut(Option<CoreEvent>) -> bool) -> Result<(), CoreError> {
        loop {
            let events = std::mem::take(&mut self.up()?.events);
            for event in events.into_iter().map(Some).chain([None]) {
                if !each(event) {
                    return Ok(());
                }
            }
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
    }
}
