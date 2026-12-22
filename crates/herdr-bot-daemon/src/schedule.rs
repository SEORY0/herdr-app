//! When a routine runs, as people and bots write it in one line:
//!
//! | Written | Means |
//! | --- | --- |
//! | `every 30m`, `every 2h`, `every 1d` | that long after the last time |
//! | `09:00`, `daily 09:00` | every day at that time |
//! | `weekdays 9:30`, `weekends 10:00`, `mon,wed 18:00`, `mon-fri 9:00` | on those days |
//! | `0 9 * * 1-5`, `@hourly`, `@daily`, `@weekly`, `@monthly` | cron |
//! | `on done of ada` | the bot's turn ended; also `blocked`, `error`, `exited` |
//! | `on exited where ci=main` | the same, of terminals with a label |
//! | `on label ci=red` | a terminal got that label; `on label ci`: any value of it |
//!
//! Times are in the routine's time zone. A time that the clock skips in spring
//! comes as much later as it skips; one that it repeats in autumn comes once.

use jiff::civil::DateTime;
use jiff::tz::TimeZone;
use jiff::{Timestamp, ToSpan};
use std::io;

use crate::core::{BOT_LABEL, Status};
use crate::paths::validate_bot_id;

/// More often is no routine but a loop.
pub const MIN_EVERY_MS: u64 = 60_000;
/// How much later than its time a run may be found due, whatever the grace.
const SLACK_MS: u64 = 60_000;
const MAX_EVERY_MS: u64 = 366 * 86_400_000;
const DAYS: [&str; 7] = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const MONTHS: [&str; 12] = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum When {
    Every(u64),
    Cron(Cron),
    Event(Trigger),
}

/// One bit per value that matches.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Cron {
    minutes: u64,
    hours: u64,
    days: u64,
    months: u64,
    weekdays: u64,
    /// With both days given, either is enough, as in every cron.
    either_day: bool,
}

/// Something that happens to a terminal.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Trigger {
    pub on: On,
    /// Only terminals with this label.
    pub label: Option<(String, String)>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum On {
    Done,
    Blocked,
    Error,
    Exited,
    Label(String, Option<String>),
}

fn invalid(message: impl Into<String>) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, message.into())
}

impl When {
    pub fn parse(text: &str) -> io::Result<Self> {
        let words: Vec<String> = text.split_whitespace().map(str::to_owned).collect();
        let first = words.first().map(|w| w.to_lowercase()).unwrap_or_default();
        match (first.as_str(), &words[..]) {
            ("every", [_, length]) => every(length),
            ("on", [_, rest @ ..]) => trigger(rest).map(When::Event),
            ("@hourly", [_]) => Cron::parse("0 * * * *").map(When::Cron),
            ("@daily" | "@midnight", [_]) => Cron::parse("0 0 * * *").map(When::Cron),
            ("@weekly", [_]) => Cron::parse("0 0 * * 0").map(When::Cron),
            ("@monthly", [_]) => Cron::parse("0 0 1 * *").map(When::Cron),
            (_, [time]) if time.contains(':') => at("*", time),
            (_, [days, time]) if time.contains(':') => at(
                match first.as_str() {
                    "daily" => "*",
                    "weekdays" => "1-5",
                    "weekends" => "0,6",
                    _ => days,
                },
                time,
            ),
            (_, [_, _, _, _, _]) => Cron::parse(text).map(When::Cron),
            _ => Err(invalid(format!(
                "cannot read {text:?} as a time; write \"every 30m\", \"weekdays 09:00\", \"0 9 * * 1-5\" or \"on done of <bot>\""
            ))),
        }
    }

    /// The first time after `after`, both epoch milliseconds; none for events,
    /// and for dates that never come.
    pub fn next(&self, after: u64, zone: &TimeZone) -> Option<u64> {
        match self {
            When::Every(ms) => Some(after + ms),
            When::Cron(cron) => cron.next(after, zone),
            When::Event(_) => None,
        }
    }

    /// The last time in `(after, now]` that is at most `grace` old, and whether
    /// an older one was missed when there is none. The daemon looks only every few
    /// seconds, so [`SLACK_MS`] is never too late.
    pub fn due(&self, after: u64, now: u64, grace: u64, zone: &TimeZone) -> Due {
        let Some(first) = self.next(after, zone).filter(|at| *at <= now) else {
            return Due::NotYet;
        };
        let grace = grace.max(SLACK_MS);
        if let When::Every(ms) = self {
            let last = after + (now - after) / ms * ms;
            return if now - last <= grace { Due::At(last) } else { Due::Missed(last) };
        }
        let mut last = None;
        // Not from `after`: a machine can have been off for a year.
        let mut from = after.max(now.saturating_sub(grace).saturating_sub(1));
        while let Some(at) = self.next(from, zone).filter(|at| *at <= now) {
            last = Some(at);
            from = at;
        }
        last.map_or(Due::Missed(first), Due::At)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Due {
    NotYet,
    At(u64),
    Missed(u64),
}

fn every(length: &str) -> io::Result<When> {
    let digits = length.len() - length.trim_start_matches(|c: char| c.is_ascii_digit()).len();
    let (number, unit) = length.split_at(digits);
    let unit = match unit {
        "m" | "min" => 60_000,
        "h" => 3_600_000,
        "d" => 86_400_000,
        _ => return Err(invalid(format!("cannot read {length:?} as a length; write 30m, 2h or 1d"))),
    };
    let ms = number.parse::<u64>().ok().and_then(|n| n.checked_mul(unit));
    match ms {
        Some(ms @ MIN_EVERY_MS..=MAX_EVERY_MS) => Ok(When::Every(ms)),
        _ => Err(invalid("a routine can run every 1m at the most, and every 366d at the least")),
    }
}

fn at(days: &str, time: &str) -> io::Result<When> {
    let parts = time.split_once(':').and_then(|(h, m)| Some((h.parse::<u8>().ok()?, m.parse::<u8>().ok()?)));
    match parts {
        Some((hour @ 0..24, minute @ 0..60)) => Cron::parse(&format!("{minute} {hour} * * {days}")).map(When::Cron),
        _ => Err(invalid(format!("{time:?} is no time of day; write 09:00"))),
    }
}

fn trigger(words: &[String]) -> io::Result<Trigger> {
    let pair = |text: &str| match text.split_once('=') {
        Some((key, value)) if !key.is_empty() && !value.is_empty() => Ok((key.to_owned(), value.to_owned())),
        _ => Err(invalid(format!("{text:?} is no label; write key=value"))),
    };
    let (on, rest) = match words {
        [word, rest @ ..] => match word.to_lowercase().as_str() {
            "done" => (On::Done, rest),
            "blocked" => (On::Blocked, rest),
            "error" => (On::Error, rest),
            "exited" => (On::Exited, rest),
            "label" => match rest {
                [label, rest @ ..] if label.contains('=') => {
                    let (key, value) = pair(label)?;
                    (On::Label(key, Some(value)), rest)
                }
                [key, rest @ ..] => (On::Label(key.clone(), None), rest),
                [] => return Err(invalid("on label needs the label")),
            },
            other => return Err(invalid(format!("no event {other:?}; there are done, blocked, error, exited and label"))),
        },
        [] => return Err(invalid("on needs an event: done, blocked, error, exited or label")),
    };
    let label = match rest {
        [] => None,
        [word, bot] if word == "of" => {
            let bot = bot.trim_start_matches('@');
            validate_bot_id(bot)?;
            Some((BOT_LABEL.to_owned(), bot.to_owned()))
        }
        [word, label] if word == "where" => Some(pair(label)?),
        _ => return Err(invalid("after the event comes \"of <bot>\" or \"where <key>=<value>\"")),
    };
    Ok(Trigger { on, label })
}

impl Trigger {
    /// Whether a change of status is the event. `before` is what is known of it.
    pub fn status(&self, before: Option<Status>, now: Status) -> bool {
        match self.on {
            // `idle` is `done` that was looked at, so the turn has to have been seen.
            On::Done => before == Some(Status::Working) && now.ready(),
            On::Blocked => before != Some(now) && now == Status::Blocked,
            On::Error => before != Some(now) && now == Status::Error,
            On::Exited | On::Label(..) => false,
        }
    }
}

impl Cron {
    /// Minute, hour, day of the month, month, day of the week.
    pub fn parse(text: &str) -> io::Result<Self> {
        let fields: Vec<_> = text.split_whitespace().collect();
        let [minutes, hours, days, months, weekdays] = fields[..] else {
            return Err(invalid("cron has five fields: minute, hour, day, month and weekday"));
        };
        let mut cron = Self {
            minutes: field(minutes, 0, 59, &[], "minute")?,
            hours: field(hours, 0, 23, &[], "hour")?,
            days: field(days, 1, 31, &[], "day")?,
            months: field(months, 1, 12, &MONTHS, "month")?,
            weekdays: field(weekdays, 0, 7, &DAYS, "weekday")?,
            either_day: !days.starts_with('*') && !weekdays.starts_with('*'),
        };
        // Sunday is 0 and 7.
        cron.weekdays = (cron.weekdays | cron.weekdays >> 7) & 0x7f;
        if cron.next(0, &TimeZone::UTC).is_none() {
            return Err(invalid(format!("{text:?} never comes")));
        }
        Ok(cron)
    }

    fn day(&self, at: DateTime) -> bool {
        let day = self.days >> at.day() & 1 == 1;
        let weekday = self.weekdays >> at.weekday().to_sunday_zero_offset() & 1 == 1;
        let day = if self.either_day { day || weekday } else { day && weekday };
        day && self.months >> at.month() & 1 == 1
    }

    fn next(&self, after: u64, zone: &TimeZone) -> Option<u64> {
        let after = Timestamp::from_millisecond(i64::try_from(after).ok()?).ok()?;
        let start = zone.to_datetime(after);
        let mut date = start.date();
        // From the whole minute on, and only what is really later: the clock can go back.
        // Leap days are up to eight years apart.
        for _ in 0..366 * 8 + 1 {
            if self.day(date.at(0, 0, 0, 0)) {
                let first = if date == start.date() { start.hour() } else { 0 };
                for hour in (first..24).filter(|hour| self.hours >> hour & 1 == 1) {
                    for minute in (0..60).filter(|minute| self.minutes >> minute & 1 == 1) {
                        let at = zone.to_timestamp(date.at(hour, minute, 0, 0)).ok()?;
                        if at > after {
                            return u64::try_from(at.as_millisecond()).ok();
                        }
                    }
                }
            }
            date = date.checked_add(1.day()).ok()?;
        }
        None
    }
}

/// `*`, `5`, `1-5`, `*/15`, `10-20/5`, `mon`, and lists of them.
fn field(text: &str, min: u32, max: u32, names: &[&str], what: &str) -> io::Result<u64> {
    let wrong = || invalid(format!("{text:?} is no {what}; it goes from {min} to {max}"));
    let value = |word: &str| {
        let word = word.to_lowercase();
        let name = names.iter().position(|name| *name == word).map(|i| i as u32 + if names.len() == 12 { 1 } else { 0 });
        name.or_else(|| word.parse().ok()).filter(|v| (min..=max).contains(v)).ok_or_else(wrong)
    };
    let mut bits = 0;
    for part in text.split(',') {
        let (range, step) = match part.split_once('/') {
            Some((range, step)) => (range, step.parse::<u32>().ok().filter(|s| *s > 0).ok_or_else(wrong)?),
            None => (part, 1),
        };
        let (from, to) = match range.split_once('-') {
            _ if range == "*" => (min, max),
            Some((from, to)) => {
                let (from, to) = (value(from)?, value(to)?);
                // fri-sun
                (from, if to < from && to == 0 && max == 7 { 7 } else { to })
            }
            None if part.contains('/') => (value(range)?, max),
            None => (value(range)?, value(range)?),
        };
        if from > to {
            return Err(wrong());
        }
        for v in (from..=to).step_by(step as usize) {
            bits |= 1u64 << v;
        }
    }
    Ok(bits)
}

/// A time zone by its name, such as `Asia/Seoul`.
pub fn zone(name: &str) -> io::Result<TimeZone> {
    TimeZone::get(name).map_err(|_| invalid(format!("no time zone {name:?}; write one like Asia/Seoul or UTC")))
}

/// This machine's, or UTC when it has no name.
pub fn local_zone() -> String {
    TimeZone::system().iana_name().unwrap_or("UTC").to_owned()
}

/// `Tue 2026-12-22 09:00`.
pub fn local_day_time(ms: u64, zone: &TimeZone) -> String {
    let at = Timestamp::from_millisecond(ms as i64).unwrap_or_default();
    zone.to_datetime(at).strftime("%a %Y-%m-%d %H:%M").to_string()
}

/// `2026-12-22 09:00 Asia/Seoul`.
pub fn local_time(ms: u64, zone: &TimeZone) -> String {
    let at = Timestamp::from_millisecond(ms as i64).unwrap_or_default();
    let name = zone.iana_name().unwrap_or("UTC");
    format!("{} {name}", zone.to_datetime(at).strftime("%Y-%m-%d %H:%M"))
}

/// The day a time falls on there.
pub fn day(ms: u64, zone: &TimeZone) -> jiff::civil::Date {
    zone.to_datetime(Timestamp::from_millisecond(ms as i64).unwrap_or_default()).date()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::time::{parse, rfc3339};

    fn ms(text: &str) -> u64 {
        parse(&format!("{text}:00.000Z")).unwrap()
    }

    /// The next few times after one, in UTC to the minute.
    fn nexts(when: &str, zone_name: &str, after: &str, count: usize) -> Vec<String> {
        let (when, zone) = (When::parse(when).unwrap(), zone(zone_name).unwrap());
        let mut at = ms(after);
        let mut step = || {
            at = when.next(at, &zone).unwrap();
            rfc3339(at)[..16].to_owned()
        };
        (0..count).map(|_| step()).collect()
    }

    #[test]
    fn days_and_times_are_the_routines_own() {
        // 2026-12-22 is a Tuesday; Seoul is nine hours ahead.
        assert_eq!(nexts("daily 09:00", "Asia/Seoul", "2026-12-22T00:00", 2), ["2026-12-23T00:00", "2026-12-24T00:00"]);
        assert_eq!(nexts("9:30", "UTC", "2026-12-22T09:29", 1), ["2026-12-22T09:30"]);
        assert_eq!(nexts("weekdays 9:00", "UTC", "2026-12-25T09:00", 1), ["2026-12-28T09:00"]);
        assert_eq!(nexts("weekends 9:00", "UTC", "2026-12-22T09:00", 2), ["2026-12-26T09:00", "2026-12-27T09:00"]);
        assert_eq!(nexts("Fri-Sun 9:00", "UTC", "2026-12-25T10:00", 3), ["2026-12-26T09:00", "2026-12-27T09:00", "2027-01-01T09:00"]);
        assert_eq!(nexts("mon,wed 18:00", "UTC", "2026-12-22T00:00", 2), ["2026-12-23T18:00", "2026-12-28T18:00"]);
        assert_eq!(nexts("every 90m", "UTC", "2026-12-22T00:00", 2), ["2026-12-22T01:30", "2026-12-22T03:00"]);
    }

    #[test]
    fn cron_reads_as_everywhere_else() {
        assert_eq!(nexts("*/20 8-9 * * *", "UTC", "2026-12-22T08:30", 5), [
            "2026-12-22T08:40", "2026-12-22T09:00", "2026-12-22T09:20", "2026-12-22T09:40", "2026-12-23T08:00",
        ]);
        // Either day is enough when both are given.
        assert_eq!(nexts("0 0 1 * mon", "UTC", "2026-12-22T00:00", 3), ["2026-12-28T00:00", "2027-01-01T00:00", "2027-01-04T00:00"]);
        assert_eq!(nexts("0 0 29 feb *", "UTC", "2026-12-22T00:00", 1), ["2028-02-29T00:00"]);
        assert_eq!(nexts("0 12 * * 7", "UTC", "2026-12-22T00:00", 1), ["2026-12-27T12:00"]);
        assert_eq!(nexts("5/30 0 * * *", "UTC", "2026-12-22T00:00", 2), ["2026-12-22T00:05", "2026-12-22T00:35"]);
        assert_eq!(When::parse("@daily").unwrap(), When::parse("0 0 * * *").unwrap());
        assert_eq!(nexts("@hourly", "UTC", "2026-12-22T00:00", 1), ["2026-12-22T01:00"]);
    }

    #[test]
    fn a_time_the_clock_skips_or_repeats_comes_once() {
        // New York, 2026: 02:00 to 03:00 is skipped on March 8, 01:00 to 02:00 comes twice on November 1.
        assert_eq!(nexts("2:30", "America/New_York", "2026-03-07T12:00", 2), ["2026-03-08T07:30", "2026-03-09T06:30"]);
        assert_eq!(nexts("1:30", "America/New_York", "2026-11-01T00:00", 2), ["2026-11-01T05:30", "2026-11-02T06:30"]);
    }

    #[test]
    fn after_a_while_off_only_the_last_time_counts_and_only_if_it_is_recent() {
        let (nine, utc) = (When::parse("9:00").unwrap(), TimeZone::UTC);
        let hour = 3_600_000;
        let last = ms("2026-12-20T09:00");
        assert_eq!(nine.due(last, ms("2026-12-21T08:59"), hour, &utc), Due::NotYet);
        assert_eq!(nine.due(last, ms("2026-12-23T09:40"), hour, &utc), Due::At(ms("2026-12-23T09:00")));
        assert_eq!(nine.due(last, ms("2026-12-23T10:01"), hour, &utc), Due::Missed(ms("2026-12-21T09:00")));
        assert_eq!(nine.due(last, ms("2026-12-21T09:00"), 0, &utc), Due::At(ms("2026-12-21T09:00")));
        let every = When::parse("every 1h").unwrap();
        assert_eq!(every.due(last, ms("2026-12-20T12:10"), 0, &utc), Due::Missed(ms("2026-12-20T12:00")));
        assert_eq!(every.due(last, ms("2026-12-20T12:10"), hour, &utc), Due::At(ms("2026-12-20T12:00")));
        // Looked at a moment later than its time.
        assert_eq!(every.due(last, ms("2026-12-20T12:00") + 2_000, 0, &utc), Due::At(ms("2026-12-20T12:00")));
        assert_eq!(nine.due(last, ms("2026-12-21T09:00") + 2_000, 0, &utc), Due::At(ms("2026-12-21T09:00")));
    }

    #[test]
    fn events_name_what_happens_and_to_whom() {
        let event = |text: &str| match When::parse(text).unwrap() {
            When::Event(trigger) => trigger,
            other => panic!("{other:?}"),
        };
        let done = event("on done of @ada");
        assert_eq!(done, Trigger { on: On::Done, label: Some(("herdr.bot".into(), "ada".into())) });
        assert!(done.status(Some(Status::Working), Status::Done) && done.status(Some(Status::Working), Status::Idle));
        assert!(!done.status(Some(Status::Done), Status::Idle) && !done.status(None, Status::Idle));
        let blocked = event("on blocked");
        assert!(blocked.status(None, Status::Blocked) && !blocked.status(Some(Status::Blocked), Status::Blocked));
        assert_eq!(event("on exited where ci=main").label, Some(("ci".into(), "main".into())));
        assert_eq!(event("on label ci=red").on, On::Label("ci".into(), Some("red".into())));
        assert_eq!(event("on label ci").on, On::Label("ci".into(), None));
    }

    #[test]
    fn what_makes_no_sense_is_refused() {
        for text in [
            "", "soon", "every", "every 30s", "every 0m", "every 400d", "every 99999999999999999999h", "25:00", "9:60", "someday 9:00",
            "* * * *", "60 * * * *", "* * 0 * *", "5-1 * * * *", "*/0 * * * *", "0 0 30 2 *", "on", "on fire", "on label",
            "on done of", "on done of a/b", "on done where x", "on done since x",
        ] {
            assert!(When::parse(text).is_err(), "{text}");
        }
        assert!(zone("Mars/Base").is_err() && zone(&local_zone()).is_ok());
        assert_eq!(local_time(ms("2026-12-22T00:00"), &zone("Asia/Seoul").unwrap()), "2026-12-22 09:00 Asia/Seoul");
    }
}
