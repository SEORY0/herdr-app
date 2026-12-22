//! Bot daemon library: home paths, `bot.json` config, and local JSON IPC.
//!
//! The desktop app stays a thin client. This crate is the persistent process
//! (`herdr-botd`) that later phases will run under herdr-core (`hc`).

pub mod config;
pub mod ipc;
pub mod paths;

pub use config::BotManifest;
pub use ipc::{Endpoint, Request, Response};
pub use paths::{BotHome, BotPaths};

/// Crate version reported by `herdr-botd version` and IPC `status`.
pub const VERSION: &str = env!("CARGO_PKG_VERSION");
