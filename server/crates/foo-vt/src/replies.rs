//! The library answers as Ghostty, but what draws the screen is xterm.js 6.0.0:
//! a program is only told of what that can do. Values of the terminal's current
//! state stay the library's. The library makes one call per reply, so a query
//! split across writes is no different.

use std::borrow::Cow;

/// `reply` as xterm.js would have it, or `None` where it would stay silent.
/// The device attributes are set through their callback; only the tertiary
/// ones, which have no off switch, are dropped here.
pub fn as_xterm(reply: &[u8]) -> Option<Cow<'_, [u8]>> {
    match reply {
        [0x1b, b'[', rest @ ..] => match rest {
            // Kitty keyboard flags, and visibility reports.
            [.., b'u'] | [b'?', b'9', b'9', b'9', b';', ..] => None,
            [mode @ .., b'$', b'y'] => Some(mode_report(mode).map_or(reply.into(), Cow::Owned)),
            _ => Some(reply.into()),
        },
        // DECRQSS, but not XTVERSION, XTGETTCAP or DA3. Of its settings,
        // xterm.js does not know the left and right margins.
        [0x1b, b'P', b'0' | b'1', b'$', b'r', rest @ ..] => Some(if rest.ends_with(b"s\x1b\\") {
            Cow::Borrowed(b"\x1bP0$r\x1b\\")
        } else {
            reply.into()
        }),
        // Colours, but none of kitty's protocols.
        [0x1b, b']', rest @ ..] => [&b"4;"[..], b"10;", b"11;", b"12;"]
            .iter()
            .any(|colour| rest.starts_with(colour))
            .then_some(reply.into()),
        // Kitty's graphics and glyph protocols.
        [0x1b, b'P' | b'_', ..] => None,
        _ => Some(reply.into()),
    }
}

/// A new DECRPM for `mode` (`[?]number;value`), if the library's is wrong.
fn mode_report(mode: &[u8]) -> Option<Vec<u8>> {
    let mode = std::str::from_utf8(mode).ok()?;
    let (name, value) = mode.split_once(';')?;
    let private = name.starts_with('?');
    let number: u16 = name.trim_start_matches('?').parse().ok()?;
    let theirs = match (private, number) {
        (false, 2) | (true, 67 | 1005 | 1015) => '4',
        (false, 12) | (true, 8) => '3',
        (true, 1048) => '1',
        (false, 4 | 20)
        | (true, 1 | 6 | 7 | 9 | 12 | 25 | 45 | 47 | 66 | 1000 | 1002..=1004 | 1006 | 1016)
        | (true, 1047 | 1049 | 2004 | 2026)
        // The server's own: it sends these reports itself.
        | (true, 2031 | 2048) => return None,
        _ => '0',
    };
    (!value.starts_with(theirs)).then(|| format!("\x1b[{name};{theirs}$y").into_bytes())
}
