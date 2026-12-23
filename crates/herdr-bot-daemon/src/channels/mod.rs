//! Channels: messengers outside Nightherd, where people the person lets in can talk to bots.
//!
//! An [`Adapter`] speaks one messenger's protocol and nothing else: what it
//! receives and sends are plain [`Incoming`] messages and texts. Who may write,
//! which bot reads it and what may go out is decided in `service::channels`,
//! the same for every messenger. A new one needs an adapter, a [`Messenger`]
//! and the names of its tokens.

pub mod secrets;
pub mod slack;
pub mod store;

use serde::{Deserialize, Serialize};
use std::fmt;
use std::io;
use std::str::FromStr;
use std::sync::Arc;
use std::sync::atomic::AtomicBool;

use secrets::Secrets;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Messenger {
    Slack,
}

/// One token a messenger needs: its name, where the command line finds it, and
/// how it begins.
pub struct Token {
    pub name: &'static str,
    pub variable: &'static str,
    pub prefix: &'static str,
}

impl Messenger {
    pub fn title(self) -> &'static str {
        match self {
            Messenger::Slack => "Slack",
        }
    }

    pub fn tokens(self) -> &'static [Token] {
        match self {
            Messenger::Slack => &slack::TOKENS,
        }
    }

    /// Fails when a token is missing; nothing is sent yet.
    pub fn adapter(self, secrets: Secrets) -> io::Result<Arc<dyn Adapter>> {
        match self {
            Messenger::Slack => Ok(Arc::new(slack::Slack::new(secrets, slack::api()?)?)),
        }
    }
}

impl FromStr for Messenger {
    type Err = io::Error;

    fn from_str(name: &str) -> io::Result<Self> {
        match name {
            "slack" => Ok(Messenger::Slack),
            _ => Err(io::Error::new(io::ErrorKind::InvalidInput, format!("no messenger {name:?}; there is slack"))),
        }
    }
}

/// Where a conversation is: a channel, or one thread in it. Both are the messenger's own ids.
#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct Place {
    pub channel: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Incoming {
    /// The same each time the messenger sends this message.
    pub id: String,
    pub place: Place,
    /// Where an answer goes.
    pub reply_to: Place,
    /// The sender's id. Names can be changed by anyone, so they decide nothing.
    pub from: String,
    pub text: String,
    /// To nobody but this app.
    pub direct: bool,
    pub mentions_us: bool,
}

/// Why something did not work. The text never has a token in it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ChannelError {
    /// It will not work before the person changes something.
    Refused(String),
    /// Nothing was posted; try again, after so many milliseconds if it says so.
    Later(String, Option<u64>),
    /// It may have been posted all the same.
    Unsure(String),
}

impl fmt::Display for ChannelError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let (ChannelError::Refused(message) | ChannelError::Later(message, _) | ChannelError::Unsure(message)) = self;
        f.write_str(message)
    }
}

/// What the adapter calls while it listens.
pub trait Sink {
    /// The connection is there.
    fn up(&self);
    /// `Ok` once the message is on record (or not wanted): only then may the
    /// adapter tell the messenger that it arrived.
    fn take(&self, message: Incoming) -> io::Result<()>;
}

pub trait Adapter: Send + Sync {
    /// Receives until `stop` is set or the connection ends. The caller connects
    /// again, at once after `Ok`.
    fn listen(&self, stop: &AtomicBool, sink: &dyn Sink) -> Result<(), ChannelError>;

    /// Cuts a long text (Markdown) into messages the messenger takes.
    fn split(&self, text: &str) -> Vec<String>;

    /// Posts one of them.
    fn send(&self, to: &Place, text: &str) -> Result<(), ChannelError>;
}
