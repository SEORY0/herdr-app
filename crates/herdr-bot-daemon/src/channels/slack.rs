//! Slack, by Socket Mode: the daemon opens a WebSocket to Slack and gets the
//! events there, so it needs no address others can reach.
//!
//! Two tokens: the app's (`xapp-`, scope `connections:write`) opens the
//! connection, the bot's (`xoxb-`, `chat:write`) posts. Slack sends an event
//! again until it is acknowledged, and closes the connection every hour or so.

use regex::Regex;
use serde_json::{Value, json};
use std::io;
use std::net::{TcpStream, ToSocketAddrs};
use std::sync::LazyLock;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};
use tungstenite::stream::MaybeTlsStream;
use tungstenite::{Message as Frame, WebSocket};

use super::secrets::Secrets;
use super::{Adapter, ChannelError, Incoming, Place, Sink, Token};

pub const TOKENS: [Token; 2] = [
    Token { name: "app", variable: "HERDR_SLACK_APP_TOKEN", prefix: "xapp-" },
    Token { name: "bot", variable: "HERDR_SLACK_BOT_TOKEN", prefix: "xoxb-" },
];

const API: &str = "https://slack.com/api";
/// For tests against a stand-in on this machine. Never another host: it gets the tokens.
const API_VARIABLE: &str = "HERDR_SLACK_API";

/// Slack suggests 4,000 characters; some take more once they are escaped.
const MAX_CHARS: usize = 3_000;
const MAX_PARTS: usize = 6;
const PATIENCE: Duration = Duration::from_secs(20);
/// Slack pings more often than this. Without a word for so long, ask; then give up.
const QUIET: Duration = Duration::from_secs(40);
const DEAD: Duration = Duration::from_secs(80);

type Socket = WebSocket<MaybeTlsStream<TcpStream>>;

pub struct Slack {
    api: String,
    http: reqwest::blocking::Client,
    secrets: Secrets,
}

pub fn api() -> io::Result<String> {
    let Some(given) = std::env::var(API_VARIABLE).ok().filter(|url| !url.is_empty()) else {
        return Ok(API.into());
    };
    let host = given.strip_prefix("http://").and_then(|rest| rest.split('/').next()).and_then(|host| host.rsplit_once(':'));
    match host {
        Some(("127.0.0.1" | "localhost", port)) if port.parse::<u16>().is_ok() => Ok(given.trim_end_matches('/').into()),
        _ => Err(io::Error::new(io::ErrorKind::InvalidInput, format!("{API_VARIABLE} is for tests: only http://127.0.0.1:<port>"))),
    }
}

impl Slack {
    pub fn new(secrets: Secrets, api: String) -> io::Result<Self> {
        let mut http = reqwest::blocking::Client::builder()
            .timeout(PATIENCE)
            .redirect(reqwest::redirect::Policy::none())
            .user_agent(concat!("nightherd-botd/", env!("CARGO_PKG_VERSION")));
        if api != API {
            http = http.no_proxy();
        }
        let http = http.build().map_err(|e| io::Error::other(e.to_string()))?;
        Ok(Self { api, http, secrets })
    }

    /// One call of Slack's Web API.
    fn call(&self, method: &str, token: &str, body: &Value) -> Result<Value, ChannelError> {
        let request = self.http.post(format!("{}/{method}", self.api)).bearer_auth(self.secrets.get(token));
        let request = request.header("Content-Type", "application/json; charset=utf-8").body(body.to_string());
        let say = |error: &dyn std::fmt::Display| self.secrets.hide(&format!("Slack ({method}): {error}"));
        let answer = request.send().map_err(|e| match e.is_connect() {
            true => ChannelError::Later(say(&"no connection"), None),
            // It may have gone through.
            false => ChannelError::Unsure(say(&if e.is_timeout() { "no answer in time" } else { "the connection broke" })),
        })?;
        let status = answer.status();
        let wait = answer.headers().get("Retry-After").and_then(|v| v.to_str().ok()?.parse::<u64>().ok());
        if status.as_u16() == 429 {
            return Err(ChannelError::Later(say(&"too many messages"), Some(wait.unwrap_or(30).min(3600) * 1000)));
        }
        if !status.is_success() {
            return Err(ChannelError::Unsure(say(&status)));
        }
        let answer = answer.text().map_err(|_| ChannelError::Unsure(say(&"the connection broke")))?;
        let answer: Value = serde_json::from_str(&answer).map_err(|_| ChannelError::Unsure(say(&"an answer that is not JSON")))?;
        if answer["ok"] == true {
            return Ok(answer);
        }
        let error = answer["error"].as_str().unwrap_or("unknown error");
        Err(match error {
            "ratelimited" | "rate_limited" => ChannelError::Later(say(&"too many messages"), Some(wait.unwrap_or(30) * 1000)),
            "fatal_error" | "internal_error" | "request_timeout" | "service_unavailable" => ChannelError::Unsure(say(&error)),
            _ => ChannelError::Refused(say(&match error {
                "not_in_channel" | "channel_not_found" | "no_permission" => format!("{error}. Invite the app to the channel"),
                "invalid_auth" | "not_authed" | "token_revoked" | "token_expired" | "account_inactive" | "not_allowed_token_type" => {
                    format!("{error}. Run channel connect again with new tokens")
                }
                "missing_scope" => format!("{error}. Give the app the scope {}", answer["needed"].as_str().unwrap_or("it needs")),
                _ => error.to_owned(),
            })),
        })
    }

    /// Nothing is lost by asking for these again.
    fn ask(&self, method: &str, token: &str) -> Result<Value, ChannelError> {
        self.call(method, token, &json!({})).map_err(|e| match e {
            ChannelError::Unsure(error) => ChannelError::Later(error, None),
            other => other,
        })
    }

    fn connect(&self, url: &str) -> Result<(Socket, TcpStream), ChannelError> {
        // The address has a ticket in it, so no error quotes it.
        let later = |what: &str| ChannelError::Later(format!("Slack: {what}"), None);
        let odd = || later("an address that is not Slack's");
        let parsed = reqwest::Url::parse(url).map_err(|_| odd())?;
        let host = parsed.host_str().unwrap_or_default();
        let real = parsed.scheme() == "wss" && (host == "slack.com" || host.ends_with(".slack.com"));
        let local = self.api != API && parsed.scheme() == "ws" && ["127.0.0.1", "localhost"].contains(&host);
        if !real && !local {
            return Err(odd());
        }
        let port = parsed.port_or_known_default().unwrap_or(443);
        let addresses = (host, port).to_socket_addrs().map_err(|_| later("cannot find its address"))?;
        let stream = addresses.into_iter().find_map(|address| TcpStream::connect_timeout(&address, PATIENCE).ok());
        let stream = stream.ok_or_else(|| later("no connection"))?;
        let limits = stream.set_read_timeout(Some(PATIENCE)).and_then(|()| stream.set_write_timeout(Some(PATIENCE)));
        let handle = limits.and_then(|()| stream.try_clone()).map_err(|_| later("no connection"))?;
        let (socket, _) = tungstenite::client_tls(url, stream).map_err(|_| later("the connection was refused"))?;
        Ok((socket, handle))
    }
}

impl Adapter for Slack {
    fn listen(&self, stop: &AtomicBool, sink: &dyn Sink) -> Result<(), ChannelError> {
        let me = self.ask("auth.test", "bot")?["user_id"].as_str().unwrap_or_default().to_owned();
        let opened = self.ask("apps.connections.open", "app")?;
        let (mut socket, stream) = self.connect(opened["url"].as_str().unwrap_or_default())?;
        // Short from here on, to notice `stop`.
        let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
        let broke = || ChannelError::Later("Slack: the connection broke".into(), None);
        let (mut heard, mut asked) = (Instant::now(), false);
        while !stop.load(Ordering::Relaxed) {
            let frame = match socket.read() {
                Ok(frame) => frame,
                Err(tungstenite::Error::Io(e)) if matches!(e.kind(), io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut) => {
                    if heard.elapsed() >= DEAD {
                        return Err(broke());
                    }
                    if heard.elapsed() >= QUIET && !asked {
                        asked = true;
                        socket.send(Frame::Ping(Default::default())).map_err(|_| broke())?;
                    }
                    continue;
                }
                Err(tungstenite::Error::ConnectionClosed | tungstenite::Error::AlreadyClosed) => return Ok(()),
                Err(_) => return Err(broke()),
            };
            (heard, asked) = (Instant::now(), false);
            let text = match frame {
                Frame::Text(text) => text,
                // Reading queued the answer to a ping.
                Frame::Ping(_) => {
                    socket.flush().map_err(|_| broke())?;
                    continue;
                }
                _ => continue,
            };
            let Ok(envelope) = serde_json::from_str::<Value>(&text) else { continue };
            match envelope["type"].as_str() {
                Some("hello") => sink.up(),
                Some("disconnect") if envelope["reason"] == "link_disabled" => {
                    return Err(ChannelError::Refused("Slack: Socket Mode is turned off in the app's settings".into()));
                }
                // It is about to close this connection. What it did not get to say comes on the next one.
                Some("disconnect") => return Ok(()),
                kind => {
                    let message = (kind == Some("events_api")).then(|| incoming(&envelope["payload"], &me)).flatten();
                    if let Some(Err(e)) = message.map(|message| sink.take(message)) {
                        // Not acknowledged, so it comes again.
                        eprintln!("nightherd-botd: cannot take a message from Slack now: {e}");
                        continue;
                    }
                    if let Some(id) = envelope["envelope_id"].as_str() {
                        let ack = json!({ "envelope_id": id }).to_string();
                        socket.send(Frame::text(ack)).map_err(|_| broke())?;
                    }
                }
            }
        }
        let _ = socket.close(None);
        let _ = socket.flush();
        Ok(())
    }

    fn split(&self, text: &str) -> Vec<String> {
        split(text)
    }

    fn send(&self, to: &Place, text: &str) -> Result<(), ChannelError> {
        let mut body = json!({
            "channel": to.channel,
            "text": mrkdwn(text),
            // A preview would make Slack fetch an address that the bot wrote.
            "unfurl_links": false,
            "unfurl_media": false,
        });
        if let Some(thread) = &to.thread {
            body["thread_ts"] = json!(thread);
        }
        self.call("chat.postMessage", "bot", &body).map(drop)
    }
}

/// What a person wrote, if the event is that. Edits, joins and what apps say, this one included, are not.
fn incoming(payload: &Value, me: &str) -> Option<Incoming> {
    let event = &payload["event"];
    let text = |key: &str| event[key].as_str().filter(|text| !text.is_empty());
    let kind = text("type")?;
    let plain_one = matches!(text("subtype"), None | Some("thread_broadcast" | "file_share"));
    if !matches!(kind, "message" | "app_mention") || !plain_one || text("bot_id").is_some() || event["hidden"] == true {
        return None;
    }
    let (channel, from, ts) = (text("channel")?, text("user")?, text("ts")?);
    if from == me {
        return None;
    }
    let direct = text("channel_type") == Some("im") || channel.starts_with('D');
    let thread = text("thread_ts").map(str::to_owned);
    let said = event["text"].as_str().unwrap_or_default();
    let mentions_us = kind == "app_mention" || !me.is_empty() && said.contains(&format!("<@{me}"));
    let place = |thread: Option<String>| Place { channel: channel.to_owned(), thread };
    Some(Incoming {
        id: format!("{channel}:{ts}"),
        reply_to: place(thread.clone().or_else(|| (!direct).then(|| ts.to_owned()))),
        place: place(thread),
        from: from.to_owned(),
        text: plain(said, me),
        direct,
        mentions_us,
    })
}

static MARKUP: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"<([^<>|]*)(?:\|([^<>]*))?>").unwrap());

/// Slack's markup as a person reads it: `<https://a.b|label>` is `label (https://a.b)`.
fn plain(text: &str, me: &str) -> String {
    let text = MARKUP.replace_all(text, |found: &regex::Captures| {
        let (target, label) = (&found[1], found.get(2).map(|label| label.as_str()).filter(|label| !label.is_empty()));
        match target.chars().next() {
            Some('@') if &target[1..] == me => String::new(),
            Some('@' | '#') => label.map_or_else(|| target.to_owned(), |label| format!("{}{label}", &target[..1])),
            Some('!') => format!("@{}", label.unwrap_or(&target[1..]).trim_start_matches('@')),
            _ => match label.filter(|label| *label != target) {
                Some(label) => format!("{label} ({target})"),
                None => target.to_owned(),
            },
        }
    });
    text.replace("&lt;", "<").replace("&gt;", ">").replace("&amp;", "&").trim().to_owned()
}

static BOLD: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\*\*(\S(?:[^*\n]*\S)?)\*\*").unwrap());
static HEADING: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?m)^#{1,6} +(.+?)\s*#*$").unwrap());
static LINK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\[([^\[\]\n]+)\]\(([^()\s]+)\)").unwrap());

/// Markdown as Slack writes it. Everything is escaped first, so a text cannot
/// mention `@channel` or a person, or hide an address behind a label.
fn mrkdwn(text: &str) -> String {
    let text = text.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;");
    let mut out = String::with_capacity(text.len());
    // Every second piece is code: between fences, and in them between single marks.
    for (i, block) in text.split("```").enumerate() {
        if i > 0 {
            out.push_str("```");
        }
        if i % 2 == 1 {
            out.push_str(block);
            continue;
        }
        for (i, piece) in block.split('`').enumerate() {
            if i > 0 {
                out.push('`');
            }
            if i % 2 == 1 {
                out.push_str(piece);
                continue;
            }
            let piece = HEADING.replace_all(piece, |found: &regex::Captures| format!("**{}**", found[1].replace("**", "")));
            let piece = LINK.replace_all(&piece, |found: &regex::Captures| match found[1] == found[2] {
                true => found[1].to_owned(),
                false => format!("{} ({})", &found[1], &found[2]),
            });
            out.push_str(&BOLD.replace_all(&piece, "*$1*"));
        }
    }
    out
}

/// At line ends where there are some; a code block that is cut goes on as one.
fn split(text: &str) -> Vec<String> {
    let mut parts = Vec::new();
    let (mut part, mut chars, mut fenced) = (String::new(), 0, false);
    for line in text.trim().split_inclusive('\n') {
        let mut line = line;
        while !line.is_empty() {
            let left = MAX_CHARS - chars;
            let count = line.chars().count();
            if count <= left {
                part.push_str(line);
                chars += count;
                break;
            }
            // Only a line that fits nowhere is cut itself.
            if count > MAX_CHARS {
                let at = line.char_indices().nth(left).map_or(line.len(), |(at, _)| at);
                part.push_str(&line[..at]);
                line = &line[at..];
            }
            if fenced {
                part.push_str("\n```");
            }
            parts.push(std::mem::take(&mut part));
            part.push_str(if fenced { "```\n" } else { "" });
            chars = 0;
        }
        if line.trim_start().starts_with("```") {
            fenced = !fenced;
        }
    }
    parts.push(part);
    parts.retain(|part| !part.trim().is_empty());
    if parts.len() > MAX_PARTS {
        parts.truncate(MAX_PARTS);
        parts.push("(There is more in Nightherd.)".into());
    }
    parts
}

#[cfg(test)]
mod tests {
    use super::*;

    fn event(event: Value) -> Option<Incoming> {
        incoming(&json!({ "event": event }), "UBOT")
    }

    #[test]
    fn only_what_people_write_comes_in() {
        let message = |more: Value| {
            let mut message = json!({"type": "message", "channel": "C1", "user": "U1", "ts": "10.1", "text": "hi", "channel_type": "channel"});
            message.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
            event(message)
        };
        let place = |thread: Option<&str>| Place { channel: "C1".into(), thread: thread.map(str::to_owned) };
        let first = message(json!({})).unwrap();
        assert_eq!((&first.id[..], &first.place, &first.reply_to), ("C1:10.1", &place(None), &place(Some("10.1"))));
        assert!(!first.mentions_us && !first.direct);
        let later = message(json!({"thread_ts": "9.0", "ts": "10.2"})).unwrap();
        assert_eq!((later.place, later.reply_to), (place(Some("9.0")), place(Some("9.0"))));
        let mention = message(json!({"text": "<@UBOT> look"})).unwrap();
        assert_eq!((mention.mentions_us, &mention.text[..]), (true, "look"));
        // The same message as another event has the same id.
        let again = message(json!({"type": "app_mention", "text": "<@UBOT> look"})).unwrap();
        assert_eq!((again.mentions_us, again.id), (true, mention.id));
        let direct = message(json!({"channel": "D1", "channel_type": "im"})).unwrap();
        assert_eq!((direct.direct, direct.reply_to.thread), (true, None));
        for other in [
            json!({"bot_id": "B1"}), json!({"user": "UBOT"}), json!({"user": null}), json!({"subtype": "message_changed"}),
            json!({"subtype": "bot_message"}), json!({"subtype": "channel_join"}), json!({"type": "reaction_added"}), json!({"hidden": true}),
        ] {
            assert_eq!(message(other.clone()), None, "{other}");
        }
    }

    #[test]
    fn slacks_markup_is_read_and_written() {
        assert_eq!(plain("<@UBOT> see <https://a.b/c|the docs>, <https://x.y>, <#C2|general> &amp; <@U2>; 1 &lt; 2 <!here>", "UBOT"),
            "see the docs (https://a.b/c), https://x.y, #general & @U2; 1 < 2 @here");
        assert_eq!(mrkdwn("# Title\n**Done**: see [docs](https://a.b) & `a<b **c**`\n```\n**x** <!channel>\n```\n- one"),
            "*Title*\n*Done*: see docs (https://a.b) &amp; `a&lt;b **c**`\n```\n**x** &lt;!channel&gt;\n```\n- one");
        // Nobody is called, and no address is hidden.
        assert_eq!(mrkdwn("<!channel> <@U1> <https://evil|https://good>"), "&lt;!channel&gt; &lt;@U1&gt; &lt;https://evil|https://good&gt;");
    }

    #[test]
    fn long_texts_are_cut_where_lines_end() {
        assert_eq!(split(" short "), ["short"]);
        assert!(split("  \n").is_empty());
        let lines = "긴 줄입니다\n".repeat(600);
        let parts = split(&lines);
        assert!(parts.len() == 2 && parts.iter().all(|p| p.chars().count() <= MAX_CHARS && p.starts_with("긴 줄")));
        assert_eq!(parts.concat(), lines.trim());
        let code = format!("Look:\n```\n{}```\nEnd", "let a = 1;\n".repeat(400));
        let parts = split(&code);
        assert!(parts.len() > 1 && parts.iter().all(|p| p.matches("```").count() % 2 == 0), "{parts:?}");
        let endless = split(&"x".repeat(100_000));
        assert!(endless.len() == MAX_PARTS + 1 && endless.last().unwrap().contains("more in Nightherd"));
    }
}
