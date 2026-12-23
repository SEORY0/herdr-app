//! `skills/<name>/SKILL.md`: a folder of instructions a bot reads when it needs
//! them. Only name and description are always in its context.

use serde::Serialize;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use crate::registry::Problem;

/// One SKILL.md. Longer reference belongs in files beside it.
pub const MAX_SKILL_BYTES: usize = 64 * 1024;
const MAX_DESCRIPTION_CHARS: usize = 1024;
/// Of a file beside it, in one answer.
const MAX_FILE_BYTES: u64 = 256 * 1024;
pub const FILE: &str = "SKILL.md";

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Skill {
    pub name: String,
    pub description: String,
    /// See `on_request`.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub on_request: bool,
    pub path: PathBuf,
}

/// The open format's rule: lower case letters, digits and single hyphens.
pub fn validate_name(name: &str) -> io::Result<()> {
    let ok = !name.is_empty()
        && name.len() <= 64
        && name.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
        && !name.starts_with('-')
        && !name.ends_with('-')
        && !name.contains("--");
    if ok {
        return Ok(());
    }
    Err(invalid(format!(
        "invalid skill name {name:?}: use 1-64 lower case letters, digits and single hyphens"
    )))
}

/// Checks a SKILL.md against its folder's name and returns its description.
pub fn parse(name: &str, text: &str) -> io::Result<String> {
    if text.len() > MAX_SKILL_BYTES {
        return Err(invalid(format!("a {FILE} can have at most {MAX_SKILL_BYTES} bytes; put the rest in files beside it")));
    }
    let front = frontmatter(text)
        .ok_or_else(|| invalid(format!("{FILE} has to start with --- and name and description, then ---")))?;
    let named = field(front, "name").ok_or_else(|| invalid("the skill has no name"))?;
    if named != name {
        return Err(invalid(format!("the skill is named {named:?}, its folder {name:?}")));
    }
    let description = field(front, "description").filter(|d| !d.is_empty());
    let description = description.ok_or_else(|| invalid("the skill has no description"))?;
    if description.chars().count() > MAX_DESCRIPTION_CHARS {
        return Err(invalid(format!("a description can have at most {MAX_DESCRIPTION_CHARS} characters")));
    }
    Ok(description)
}

/// Whether its author wants it used only when the person asks for it, or when
/// another skill leads to it. Claude Code, Cursor and Grok Build have the same word for that.
pub fn on_request(text: &str) -> bool {
    frontmatter(text).and_then(|front| field(front, "disable-model-invocation")).is_some_and(|value| value == "true")
}

/// The skill folders of a bot: names in order, whatever is inside. A name that
/// cannot be a skill's is a problem.
pub fn folders(dir: &Path) -> io::Result<(Vec<String>, Vec<Problem>)> {
    let (mut names, mut problems) = (Vec::new(), Vec::new());
    let entries = match fs::read_dir(dir) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok((names, problems)),
        entries => entries?,
    };
    for entry in entries {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') || !entry.path().is_dir() {
            continue;
        }
        match validate_name(&name) {
            Ok(()) => names.push(name),
            Err(e) => problems.push(Problem { id: name, error: e.to_string() }),
        }
    }
    names.sort();
    problems.sort_by(|a, b| a.id.cmp(&b.id));
    Ok((names, problems))
}

/// What else is in a skill's folder, for the bot to open as it needs.
pub fn files(folder: &Path) -> Vec<PathBuf> {
    let entries = fs::read_dir(folder).into_iter().flatten().flatten();
    let mut files: Vec<_> = entries.map(|e| e.path()).filter(|p| p.file_name() != Some(FILE.as_ref())).collect();
    files.sort();
    files
}

/// Another text in a skill's folder, and where it is. A link does not lead out of there.
pub fn beside(folder: &Path, file: &str) -> io::Result<(PathBuf, String)> {
    let missing = || io::Error::new(io::ErrorKind::NotFound, format!("the skill has no file {file:?}"));
    let folder = folder.canonicalize()?;
    let path = folder.join(file).canonicalize().map_err(|_| missing())?;
    if !path.starts_with(&folder) || !path.is_file() {
        return Err(missing());
    }
    if fs::metadata(&path)?.len() > MAX_FILE_BYTES {
        return Err(invalid(format!("{file} has more than {MAX_FILE_BYTES} bytes; open it at {}", path.display())));
    }
    let text = fs::read_to_string(&path).map_err(|_| invalid(format!("{file} is no text; it is at {}", path.display())))?;
    Ok((path, text))
}

fn frontmatter(text: &str) -> Option<&str> {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let rest = text.strip_prefix("---")?.trim_start_matches('\r').strip_prefix('\n')?;
    let mut at = 0;
    for line in rest.split_inclusive('\n') {
        if line.trim_end() == "---" {
            return Some(&rest[..at]);
        }
        at += line.len();
    }
    None
}

/// One top-level field of the YAML: plain, quoted, or a `>` or `|` block, on
/// one line in the end. Anything nested is not a field this reads.
fn field(front: &str, key: &str) -> Option<String> {
    let mut lines = front.lines();
    let first = lines.find_map(|line| line.strip_prefix(key)?.strip_prefix(':'))?.trim();
    let more = lines.take_while(|line| line.starts_with([' ', '\t']) || line.trim().is_empty());
    let more = more.map(str::trim).filter(|line| !line.is_empty()).collect::<Vec<_>>().join(" ");
    let block = first.trim_end_matches(['+', '-']);
    let value = match block {
        ">" | "|" => more,
        _ => format!("{first} {more}").trim().to_owned(),
    };
    for quote in ['"', '\''] {
        if let Some(inner) = value.strip_prefix(quote).and_then(|v| v.strip_suffix(quote)) {
            return Some(match quote {
                '"' => inner.replace("\\\"", "\"").replace("\\\\", "\\"),
                _ => inner.replace("''", "'"),
            });
        }
    }
    Some(value)
}

fn invalid(message: impl Into<String>) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, message.into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_description_is_read_in_each_way_yaml_writes_it() {
        for (yaml, expected) in [
            ("description: Review a diff.", "Review a diff."),
            ("description: \"Say \\\"no\\\": when\"", "Say \"no\": when"),
            ("description: 'It''s here'", "It's here"),
            ("description: >-\n  Two\n  lines\nlicense: MIT", "Two lines"),
            ("description: Two\n  lines\nmetadata:\n  description: inner", "Two lines"),
        ] {
            let text = format!("---\nname: diff\n{yaml}\n---\nBody\n---\n");
            assert_eq!(parse("diff", &text).unwrap(), expected, "{yaml}");
            assert_eq!(parse("diff", &text.replace('\n', "\r\n")).unwrap(), expected, "{yaml}");
        }
    }

    #[test]
    fn what_is_no_skill_is_refused() {
        for text in [
            "just text",
            "---\nname: diff\ndescription: x\nnever closed",
            "---\nname: other\ndescription: x\n---\n",
            "---\nname: diff\n---\n",
            "---\nname: diff\ndescription: \"\"\n---\n",
        ] {
            assert!(parse("diff", text).is_err(), "{text}");
        }
        for name in ["", "Diff", "../x", "a/b", "a--b", "-a", "a-", "a.b", "설명"] {
            assert!(validate_name(name).is_err(), "{name}");
        }
        validate_name("review-2").unwrap();
    }
}
