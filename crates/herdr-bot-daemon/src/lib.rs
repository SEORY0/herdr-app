//! Bot daemon library: the bot registry, the durable message queue, its
//! delivery into herdr-core terminals, rooms, and local JSON IPC.
//!
//! The desktop app stays a thin client. `nightherd-botd` is the persistent process
//! that owns all of this, meant to run in a herdr-core (`hc`) terminal.

pub mod autostart;
pub mod awake;
pub mod changes;
pub mod channels;
pub mod config;
pub mod cloud;
pub mod context;
pub mod core;
pub mod daemon;
pub mod files;
pub mod guard;
pub mod ipc;
pub mod library;
pub mod mentions;
pub mod notify;
pub mod paths;
pub mod process;
pub mod registry;
pub mod replies;
pub mod rooms;
pub mod routines;
pub mod schedule;
pub mod service;
pub mod settings;
pub mod shell;
pub mod skills;
pub mod store;
pub mod tasks;
pub mod time;

pub use config::{BotConfig, BotManifest};
pub use ipc::{Endpoint, Request, Response};
pub use paths::{BotHome, BotPaths};
pub use service::{Service, ServiceOptions};

/// Crate version reported by `nightherd-botd version` and IPC `status`.
pub const VERSION: &str = env!("CARGO_PKG_VERSION");
