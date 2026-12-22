//! `@mention` parsing for room messages.
//!
//! Only prose addresses anyone: mentions inside fenced code, inline code and
//! blockquotes are somebody's data or somebody else's words, so they are skipped.

/// `@everyone`: every member but the sender.
pub const EVERYONE: &str = "everyone";
/// `@user`: the person.
pub const USER: &str = "user";

/// Every mention in `text`, without its `@`, in order and without repeats.
pub fn parse(text: &str) -> Vec<String> {
    let mut found = Vec::new();
    let mut fence: Option<(char, usize)> = None;
    // Inline code can span the lines of a paragraph, so prose is read a paragraph at a time.
    let mut prose = String::new();
    for line in text.lines() {
        if let Some((mark, length)) = fence {
            if closes(line, mark, length) {
                fence = None;
            }
            continue;
        }
        fence = opens(line);
        if fence.is_some() || line.trim().is_empty() || line.trim_start().starts_with('>') {
            scan(&std::mem::take(&mut prose), &mut found);
        } else {
            prose.push_str(line);
            prose.push('\n');
        }
    }
    scan(&prose, &mut found);
    found
}

/// The fence a line opens: its character and length. Also as a list item's first line.
fn opens(line: &str) -> Option<(char, usize)> {
    let line = list_item(line.trim_start());
    let mark = line.chars().next().filter(|c| ['`', '~'].contains(c))?;
    let length = line.chars().take_while(|c| *c == mark).count();
    // "```x```" on one line is inline code.
    let inline = mark == '`' && line[length..].contains('`');
    (length >= 3 && !inline).then_some((mark, length))
}

fn closes(line: &str, mark: char, length: usize) -> bool {
    let line = line.trim();
    line.len() >= length && line.chars().all(|c| c == mark)
}

/// A line without its list marker ("- ", "2. ").
fn list_item(line: &str) -> &str {
    let digits = line.chars().take_while(char::is_ascii_digit).count();
    let marks: &[char] = if digits > 0 { &['.', ')'] } else { &['-', '*', '+'] };
    match line[digits..].strip_prefix(marks) {
        Some(rest) if rest.starts_with(' ') => rest.trim_start(),
        _ => line,
    }
}

/// Collects the mentions of one paragraph outside its inline code.
fn scan(prose: &str, found: &mut Vec<String>) {
    let chars: Vec<char> = prose.chars().collect();
    let run = |at: usize| chars[at..].iter().take_while(|c| **c == '`').count();
    let is_id = |c: char| c.is_ascii_alphanumeric() || c == '-' || c == '_';
    let mut at = 0;
    while at < chars.len() {
        match chars[at] {
            // An escaped character means itself: "\@ada" mentions nobody.
            '\\' => at += 2,
            '`' => {
                let length = run(at);
                at += length;
                // Code ends at the next run of the same length; without one the ticks are text.
                let mut end = at;
                while end < chars.len() {
                    match run(end) {
                        0 => end += 1,
                        n if n == length => {
                            at = end + n;
                            break;
                        }
                        n => end += n,
                    }
                }
            }
            '@' => {
                // Not in the middle of a word, as in an email address.
                let before = at.checked_sub(1).map(|i| chars[i]);
                let word = before.is_some_and(|c| c.is_alphanumeric() || "_-.+@/".contains(c));
                let id: String = chars[at + 1..].iter().take_while(|c| is_id(**c)).collect();
                at += 1 + id.len();
                if !word && !id.is_empty() && !found.contains(&id) {
                    found.push(id);
                }
            }
            _ => at += 1,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn check(text: &str, expected: &[&str]) {
        assert_eq!(parse(text), expected, "{text:?}");
    }

    #[test]
    fn finds_several_mentions_once_each_in_order() {
        check("@bob and @ada: ask @bob again, (@cy_2).", &["bob", "ada", "cy_2"]);
        check("@everyone, @user!", &["everyone", "user"]);
        check("한글@ada 한글 @ada입니다", &["ada"]);
        check("nobody", &[]);
        check("@ @! @", &[]);
    }

    #[test]
    fn words_with_an_at_sign_and_escapes_are_not_mentions() {
        check("mail me@ada.dev or x/@ada or @@ada", &[]);
        check(r"\@ada but @bob", &["bob"]);
    }

    #[test]
    fn fenced_code_is_skipped() {
        check("@a\n```js\n@b\n```\n@c", &["a", "c"]);
        check("~~~\n@b\n```\n@b\n~~~\n@c", &["c"]);
        // A longer fence holds shorter ones; the end may be longer than the start.
        check("````\n```\n@b\n```\n@b\n`````\n@c", &["c"]);
        check("  ```\n@b\n  ```\n@c", &["c"]);
        check("- ```\n  @b\n  ```\n1. @c", &["c"]);
        // Never closed: code to the end.
        check("@a\n```\n@b", &["a"]);
        check("```@b``` @c", &["c"]);
        check("```\n@b\n```", &[]);
    }

    #[test]
    fn inline_code_is_skipped() {
        check("`@b` @c ``x ` @b`` @d", &["c", "d"]);
        check("`one\n@b two` @c", &["c"]);
        // Ticks without a partner are text, and a blank line ends the paragraph.
        check("a ` tick @b", &["b"]);
        check("a ` tick\n\n@b ` tick", &["b"]);
        check(r"\`@b\`", &["b"]);
    }

    #[test]
    fn quoted_lines_are_skipped() {
        check("> @b said\n  > @b\n@c > @d", &["c", "d"]);
        // A fence inside a quote doesn't swallow what follows it.
        check("> ```\n@c", &["c"]);
    }
}
