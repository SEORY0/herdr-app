//! Coding work in a cloud session of Claude Code, which goes on while this
//! machine is off.
//!
//! `claude --cloud` starts a session from what is on GitHub, and says nothing
//! more to a program: neither how it goes nor what came of it. So the session
//! is told to push its report as the message of a last commit, with the job's
//! id in it, and the daemon looks for that commit with git. That costs no
//! tokens, and works just as well when the machine was off for days.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::io;
use std::path::Path;
use std::process::Command;
use std::time::Duration;

use crate::process;

/// Where sessions may push: the names of all their branches begin like this.
const BRANCHES: &str = "refs/heads/claude/";
/// Before the job's id, in a line of its own in the message of the last commit.
pub const MARK: &str = "Nightherd-Job: ";
const REMOTE: &str = "origin";
const LOCAL: Duration = Duration::from_secs(10);
const NETWORK: Duration = Duration::from_secs(30);
/// Commits on top of the report, such as from a review afterwards, that do not hide it.
const DEPTH: &str = "-50";

/// What a job in the cloud began with, and what is known of it since.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Cloud {
    /// The branch and commit on GitHub that it starts from.
    pub from_branch: String,
    pub from_commit: String,
    /// There were changes here that it does not have.
    #[serde(default)]
    pub uncommitted: bool,
    /// `claude` was run for it. Never twice: that would be two sessions.
    #[serde(default)]
    pub begun: bool,
    /// `claude` ended well, so the session is there.
    #[serde(default)]
    pub handed: bool,
    /// The branches of sessions as last seen, each with its commit.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub seen: BTreeMap<String, String>,
    /// The branch and commit with its report.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit: Option<String>,
}

/// What a session left on GitHub.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Found {
    pub branch: String,
    pub commit: String,
    pub report: String,
}

/// Whether a remote is on GitHub, the only place sessions push to.
pub fn on_github(url: &str) -> bool {
    let rest = url.split_once("://").map_or(url, |(_, rest)| rest);
    let host = rest.split('/').next().unwrap_or_default();
    let host = host.rsplit_once('@').map_or(host, |(_, host)| host);
    let host = host.split(':').next().unwrap_or_default();
    ["github.com", "ssh.github.com", "www.github.com"].contains(&host.to_ascii_lowercase().as_str())
}

/// Whether a session can start with what is in `dir`: it gets what is on GitHub, not what is here.
pub fn prepare(dir: &Path, allowed: &dyn Fn(&str) -> bool) -> io::Result<Cloud> {
    let invalid = |error: String| io::Error::new(io::ErrorKind::InvalidInput, error);
    let place = dir.display();
    let commit = git(dir, &["rev-parse", "--verify", "HEAD"], LOCAL)
        .map_err(|e| invalid(format!("{place} is no git repository with a commit, so the cloud cannot work on it: {e}")))?;
    let branch = git(dir, &["symbolic-ref", "--quiet", "--short", "HEAD"], LOCAL)
        .map_err(|_| invalid(format!("{place} is on no branch; check one out that is on GitHub")))?;
    let url = git(dir, &["remote", "get-url", REMOTE], LOCAL).unwrap_or_default();
    if !allowed(url.trim()) {
        return Err(invalid(format!("the remote {REMOTE} of {place} is not on github.com, and the cloud works only with that")));
    }
    let (commit, branch) = (commit.trim().to_owned(), branch.trim().to_owned());
    let own = format!("refs/heads/{branch}");
    let mut refs = remote_refs(dir, &[&own, &format!("{BRANCHES}*")])?;
    if refs.get(&own) != Some(&commit) {
        let how = if refs.contains_key(&own) { "is not at the same commit on GitHub" } else { "is not on GitHub" };
        return Err(invalid(format!("the branch {branch} of {place} {how}; push it (or pull) first, for the cloud gets only what is there")));
    }
    refs.retain(|name, _| name.starts_with(BRANCHES));
    let uncommitted = !git(dir, &["status", "--porcelain"], LOCAL)?.trim().is_empty();
    Ok(Cloud { from_branch: branch, from_commit: commit, uncommitted, seen: refs, ..Default::default() })
}

/// Looks for the report of job `id` in branches that changed since the last
/// look, and remembers them in `cloud`.
pub fn look(dir: &Path, cloud: &mut Cloud, id: &str) -> io::Result<Option<Found>> {
    let refs = remote_refs(dir, &[&format!("{BRANCHES}*")])?;
    let new: Vec<_> = refs.iter().filter(|(name, commit)| cloud.seen.get(*name) != Some(commit)).collect();
    if !new.is_empty() {
        let mut args: Vec<_> = ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", REMOTE].map(String::from).into();
        // Where `git fetch` puts them anyway.
        args.extend(new.iter().map(|(name, _)| format!("+{name}:refs/remotes/{REMOTE}/{}", short(name))));
        git(dir, &args.iter().map(String::as_str).collect::<Vec<_>>(), NETWORK)?;
    }
    for (name, tip) in new {
        let commits = git(dir, &["log", DEPTH, "--format=%H%x1f%B%x1e", tip, &format!("^{}", cloud.from_commit)], LOCAL)?;
        for (commit, message) in commits.split('\x1e').filter_map(|entry| entry.trim_start().split_once('\x1f')) {
            if let Some(report) = report(message, id) {
                return Ok(Some(Found { branch: short(name).to_owned(), commit: commit.to_owned(), report }));
            }
        }
    }
    cloud.seen = refs;
    Ok(None)
}

/// The message without its mark, if it has the one of this job.
fn report(message: &str, id: &str) -> Option<String> {
    let marks = |line: &str| line.trim().strip_prefix(MARK).is_some_and(|rest| rest.trim() == id);
    message.lines().any(marks).then(|| {
        let text = message.lines().filter(|line| !marks(line)).collect::<Vec<_>>().join("\n");
        let text = text.trim();
        if text.is_empty() { "(It ended without a word.)".into() } else { text.into() }
    })
}

fn short(name: &str) -> &str {
    name.strip_prefix("refs/heads/").unwrap_or(name)
}

fn remote_refs(dir: &Path, patterns: &[&str]) -> io::Result<BTreeMap<String, String>> {
    let out = git(dir, &[&["ls-remote", REMOTE], patterns].concat(), NETWORK)?;
    // A pattern also matches the end of longer names, which `prepare` and `look` then do not ask for.
    let refs = out.lines().filter_map(|line| line.split_once('\t')).map(|(commit, name)| (name.to_owned(), commit.to_owned()));
    Ok(refs.collect())
}

/// Runs git without anybody to answer it.
fn git(dir: &Path, args: &[&str], timeout: Duration) -> io::Result<String> {
    let mut command = Command::new("git");
    command.arg("-C").arg(dir).args(["-c", "gc.auto=0", "-c", "maintenance.auto=false"]).args(args);
    command.env("GIT_TERMINAL_PROMPT", "0").env("GCM_INTERACTIVE", "never").env("GIT_OPTIONAL_LOCKS", "0").env("LC_ALL", "C");
    // Of its own, so that all of it ends with a timeout, and ssh cannot ask in the daemon's terminal.
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut command, 0);
    let out = process::run(&mut command, timeout).map_err(|e| match e.kind() {
        io::ErrorKind::TimedOut => io::Error::new(e.kind(), format!("git {} took too long", args[0])),
        io::ErrorKind::NotFound => io::Error::other("git is not installed"),
        _ => e,
    })?;
    if out.success {
        return Ok(out.stdout);
    }
    let error = out.stderr.lines().find(|line| !line.trim().is_empty()).unwrap_or("no reason given").trim();
    Err(io::Error::other(format!("git {}: {error}", args[0])))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_github_will_do() {
        for url in ["https://github.com/me/app", "https://me:x@github.com/me/app.git", "git@github.com:me/app.git", "ssh://git@ssh.github.com:443/me/app"] {
            assert!(on_github(url), "{url}");
        }
        for url in ["", "/tmp/github.com/app", "https://gitlab.com/me/github.com", "https://github.com.evil.example/x", "git@gitlab.com:me/app"] {
            assert!(!on_github(url), "{url}");
        }
    }

    #[test]
    fn a_report_is_known_by_the_id_of_its_job() {
        let message = "Fixed the login\n\nAll tests pass.\n\nNightherd-Job: s-1\nCo-Authored-By: x\n";
        assert_eq!(report(message, "s-1").unwrap(), "Fixed the login\n\nAll tests pass.\n\nCo-Authored-By: x");
        assert_eq!(report(message, "s-11"), None);
        assert_eq!(report("Nightherd-Job: s-11", "s-1"), None);
        assert_eq!(report("Nightherd-Job: s-1", "s-1").unwrap(), "(It ended without a word.)");
    }
}
