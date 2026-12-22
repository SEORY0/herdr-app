//! Command lines for people and agents to paste.

/// POSIX quoting, or double quotes on Windows.
pub fn quoted(arg: &str) -> String {
    let safe = |c: char| c.is_ascii_alphanumeric() || "-_=./:\\".contains(c);
    if cfg!(windows) {
        let plain = !arg.is_empty() && arg.chars().all(safe);
        return if plain { arg.into() } else { format!("\"{arg}\"") };
    }
    if !arg.is_empty() && arg.chars().all(|c| safe(c) && c != '\\') {
        arg.into()
    } else {
        format!("'{}'", arg.replace('\'', r"'\''"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn printed_commands_can_be_pasted() {
        assert_eq!(quoted("--label"), "--label");
        if cfg!(unix) {
            assert_eq!(quoted("it's here"), r"'it'\''s here'");
            assert_eq!(quoted(""), "''");
        }
    }
}
