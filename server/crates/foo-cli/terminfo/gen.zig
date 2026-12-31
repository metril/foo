//! Prints Ghostty's terminfo source. `scripts/gen-terminfo.sh` compiles this
//! beside the pinned `src/terminfo`.
const std = @import("std");
const ghostty = @import("ghostty.zig").ghostty;

pub fn main() !void {
    var buffer: [64 * 1024]u8 = undefined;
    var writer: std.Io.Writer = .fixed(&buffer);
    try ghostty.encode(&writer);
    std.debug.print("{s}", .{writer.buffered()});
}
