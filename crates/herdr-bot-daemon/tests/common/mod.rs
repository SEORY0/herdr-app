//! A service over a scratch home and a core in memory, with a clock tests move.
#![allow(dead_code)]

use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use herdr_bot_daemon::core::Status;
use herdr_bot_daemon::core::memory::MemoryCore;
use herdr_bot_daemon::service::RetryPolicy;
use herdr_bot_daemon::{BotHome, Request, Service, ServiceOptions};
use serde_json::{Value, json};

pub struct Rig {
    pub tmp: tempfile::TempDir,
    pub core: Arc<MemoryCore>,
    pub clock: Arc<AtomicU64>,
    pub service: Option<Arc<Service>>,
}

impl Rig {
    pub fn new() -> Self {
        let mut rig = Self {
            tmp: tempfile::tempdir().unwrap(),
            core: Arc::default(),
            // 2026-12-22T00:00:00Z
            clock: Arc::new(AtomicU64::new(1_797_897_600_000)),
            service: None,
        };
        rig.restart();
        rig
    }

    pub fn home(&self) -> BotHome {
        BotHome::at(self.tmp.path()).unwrap()
    }

    pub fn restart(&mut self) {
        self.service = None;
        let service = Service::open(&self.home(), self.core.clone(), self.options());
        self.service = Some(Arc::new(service.unwrap()));
    }

    pub fn options(&self) -> ServiceOptions {
        let clock = self.clock.clone();
        ServiceOptions {
            retry: RetryPolicy { max_attempts: 3, base_ms: 100, max_ms: 150, defer_ms: 50 },
            flush_interval: Duration::from_millis(10),
            clock: Box::new(move || clock.load(Ordering::Relaxed)),
            // The tests' GitHub is a folder.
            cloud_remote: Box::new(|url| std::path::Path::new(url).is_dir()),
            ..Default::default()
        }
    }

    pub fn advance(&self, ms: u64) {
        self.clock.fetch_add(ms, Ordering::Relaxed);
    }

    pub fn service(&self) -> &Arc<Service> {
        self.service.as_ref().unwrap()
    }

    /// The body, or the error's code.
    pub fn ask(&self, op: &str, params: Value) -> Result<Value, String> {
        let mut request = Request::new(op);
        request.params = params.as_object().unwrap().clone();
        let response = self.service().handle(&request);
        if response.ok { Ok(response.body) } else { Err(response.code.unwrap()) }
    }

    pub fn ok(&self, op: &str, params: Value) -> Value {
        self.ask(op, params.clone()).unwrap_or_else(|code| panic!("{op} {params}: {code}"))
    }

    /// A bot with a running, idle terminal; returns its address.
    pub fn bot(&self, id: &str, settings: Value) -> String {
        let mut params = settings;
        params["id"] = json!(id);
        self.ok("bot.create", params);
        self.start(id)
    }

    pub fn start(&self, id: &str) -> String {
        let started = self.ok("bot.start", json!({"id": id, "restart": true}));
        let address = started["terminal"]["address"].as_str().unwrap().to_owned();
        self.core.set_status(&address, Status::Idle);
        address
    }

    /// Sends one message and delivers it, as one turn of the bot; returns what was typed.
    pub fn say(&self, bot: &str, address: &str, text: &str) -> String {
        self.ok("message.send", json!({"bot": bot, "text": text}));
        self.deliver(bot, address)
    }

    /// Types the bot's next message in and lets the turn end.
    pub fn deliver(&self, bot: &str, address: &str) -> String {
        self.core.set_status(address, Status::Idle);
        let flushed = json!(self.service().flush_bot(bot, true).unwrap());
        assert_eq!(flushed["outcome"], "delivered", "{flushed}");
        self.core.set_status(address, Status::Idle);
        self.core.received(address).pop().unwrap()
    }

    pub fn write(&self, path: impl AsRef<Path>, text: &str) {
        let path = self.tmp.path().join(path);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }

    pub fn read(&self, path: impl AsRef<Path>) -> String {
        std::fs::read_to_string(self.tmp.path().join(path)).unwrap()
    }
}
