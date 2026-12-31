//! Names, titles and paths come from programs: clean them before they are
//! stored, listed or sent.

/// Longest name or title, in bytes.
pub const MAX_NAME: usize = 256;
/// Longest working directory, in bytes.
pub const MAX_PATH: usize = 4096;

/// Controls, and the marks that reorder text around them.
fn unsafe_char(c: char) -> bool {
    c.is_control()
        || matches!(c, '\u{200e}' | '\u{200f}' | '\u{2028}' | '\u{2029}'
            | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
}

/// Without unsafe characters, and at most `max` bytes.
pub fn clean(text: &str, max: usize) -> String {
    let mut out = String::new();
    for c in text.chars().filter(|&c| !unsafe_char(c)) {
        if out.len() + c.len_utf8() > max {
            break;
        }
        out.push(c);
    }
    out
}

/// The path in an OSC 7 report: a `file://host/path` URL with percent escapes,
/// or a plain absolute path. `None` if it is neither.
pub fn cwd(report: &str) -> Option<String> {
    let path = match report
        .strip_prefix("file://")
        .or_else(|| report.strip_prefix("kitty-shell-cwd://"))
    {
        Some(url) => &url[url.find('/')?..],
        None => report,
    };
    if !path.starts_with('/') {
        return None;
    }
    let bytes = path.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        let hex = |b: Option<&u8>| (*b? as char).to_digit(16);
        match (bytes[i], hex(bytes.get(i + 1)), hex(bytes.get(i + 2))) {
            (b'%', Some(a), Some(b)) if report != path => {
                out.push((a * 16 + b) as u8);
                i += 3;
            }
            (b, ..) => {
                out.push(b);
                i += 1;
            }
        }
    }
    Some(clean(&String::from_utf8_lossy(&out), MAX_PATH))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn controls_and_overrides_are_removed_and_length_is_bounded() {
        assert_eq!(clean("a\x1b]0;\x07b\u{9b}c\u{202e}d\n", 64), "a]0;bcd");
        assert_eq!(clean("ééé", 5), "éé");
        assert_eq!(clean(&"x".repeat(9000), MAX_NAME).len(), MAX_NAME);
    }

    #[test]
    fn cwd_reports_are_decoded() {
        assert_eq!(cwd("file://h/a%20b/c").as_deref(), Some("/a b/c"));
        assert_eq!(cwd("file:///x%1b%0ay").as_deref(), Some("/xy"));
        assert_eq!(cwd("/plain%20").as_deref(), Some("/plain%20"));
        assert_eq!(cwd("relative"), None);
        assert_eq!(cwd("https://example.com/"), None);
    }
}
