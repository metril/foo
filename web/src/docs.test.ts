// @vitest-environment happy-dom
// The shortcut tables of docs/web.md say what commands.ts and term/copy.ts do.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { type CommandId, commands, type Group, keysOf, PREFIX } from "./commands.ts";

const file = (path: string) => readFileSync(join(import.meta.dirname, path), "utf8");
const block = (name: string) => file("../../docs/web.md").split(`<!-- ${name} -->\n`)[1]?.split(`\n<!-- /${name} -->`)[0] ?? "";

const GROUPS: Group[] = ["Find", "Panes", "Move", "Resize", "Copy mode", "Tabs", "Sessions", "Other"];
/** One row for commands whose keys differ only in the arrow or the number. */
const FAMILIES: [RegExp, string, RegExp, string][] = [
  [/^(left|right|up|down)$/, "Go to the pane on that side", /[←→↑↓]/, "arrow"],
  [/^resize[A-Z][a-z]+$/, "Resize by 1 cell", /[←→↑↓]/, "arrow"],
  [/^resize[A-Z][a-z]+More$/, "Resize by 5 cells", /[←→↑↓]/, "arrow"],
  [/^tab\d$/, "Tab by number", /\d$/, "0–9"],
  [/^session\d$/, "Session by number", /\d$/, "1–9"],
];

/** A platform's keys for a command; `*` where only an installed app gets them. */
function cell(id: CommandId, mac: boolean): string {
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  const tab = new Set(keysOf(id, mac));
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  return keysOf(id, mac).map((key) => `\`${key}\`${tab.has(key) ? "" : " \\*"}`).join(", ");
}

function shortcuts(): string {
  const rows = new Map<string, string>();
  for (const group of GROUPS) {
    for (const { id, label, group: of, keys } of Object.values(commands)) {
      if (of !== group || !keys.length) continue;
      const family = FAMILIES.find(([ids]) => ids.test(id));
      const cells = [false, true].map((mac) => (family ? cell(id, mac).replace(new RegExp(family[2].source.replace("$", "(?=`)"), "g"), family[3]) : cell(id, mac)));
      const name = family?.[1] ?? (id === "undock" ? `${label}, or dock back` : label);
      const row = `| ${name} | ${cells.join(" | ")} |`;
      // Every one of a family has the same row, or the table hides a difference.
      expect([name, rows.get(name) ?? row]).toEqual([name, row]);
      rows.set(name, row);
    }
  }
  rows.set("send", `| Send ${PREFIX} to the program | \`${PREFIX} ${PREFIX}\` | \`⌃B ⌃B\` |`);
  return ["| Does | Linux and Windows | Mac |", "|---|---|---|", ...rows.values()].join("\n");
}

it("lists every shortcut as commands.ts has it", () => {
  expect(block("shortcuts")).toBe(shortcuts());
});

const NAMED: Record<string, string> = {
  "←": "ArrowLeft", "→": "ArrowRight", "↑": "ArrowUp", "↓": "ArrowDown",
  Space: " ", Return: "Enter", Esc: "Escape", "Page Up": "PageUp", "Page Down": "PageDown",
  // Read as these, whatever they make: see `CopyMode.key`.
  "Alt+V": "M-v", "Alt+W": "y", "Ctrl+Shift+C": "copy", "Ctrl+Space": "C- ",
};
const read = (key: string) => NAMED[key] ?? key.replace(/^Ctrl\+(.)$/, (_, letter: string) => `C-${letter.toLowerCase()}`);

it("lists every key of copy mode as term/copy.ts has it", () => {
  const source = file("term/copy.ts").split("\n  key(event: Key")[1]!.split("\n  private toEnd")[0]!;
  const has = new Set([...source.matchAll(/case "([^"]*)":/g)].map(([, key]) => key));
  const listed = block("copy keys").split("\n").slice(2).flatMap((row) => [...row.split("|")[2]!.matchAll(/`([^`]+)`/g)].map(([, key]) => read(key!)));
  expect([...new Set(listed)].sort()).toEqual([...has].sort());
});

// What a case of `CopyMode.key` does, and the row that says so. The first that
// fits: one body holds another's.
const DOES: [string, string][] = [
  ["this.select(false);\n        this.toEnd", "Copy to the line's end and leave"],
  ["select(false)", "Start selecting"],
  ["select(true)", "Select whole lines"],
  ["this.prev(", "Move"],
  ["this.next(", "Move"],
  ["this.vertical(", "Move"],
  ["this.word(", "Word forward, back, to its end"],
  ["this.back(", "Word forward, back, to its end"],
  ["this.wordEnd(", "Word forward, back, to its end"],
  ["this.blankless(", "Start of the line, first letter, end"],
  ["this.first(", "Start of the line, first letter, end"],
  ["this.lastRow(", "Start of the line, first letter, end"],
  ["this.onScreen(", "Top, middle, bottom of the screen"],
  ["{ x: 0, y: 0 }", "Oldest line, newest line"],
  ["buffer.active.length", "Oldest line, newest line"],
  ["this.paragraph(", "Paragraph up, down"],
  [", true)", "Half a page up, down"],
  ["this.page(", "Page up, down"],
  ["this.line(", "Scroll a line down, up"],
  ["down: ", "Search down, up"],
  ["this.again(", "Next match, the other way"],
  ["this.otherEnd(", "Go to the selection's other end"],
  ["copy(true", "Copy and leave"],
  ["copy(false", "Copy and stay"],
  ["this.drop()", "Drop the selection, else leave"],
  ["this.leave()", "Leave"],
];

it("says of each key of copy mode what term/copy.ts does with it", () => {
  const source = file("term/copy.ts").split("\n  key(event: Key")[1]!.split("\n  private toEnd")[0]!;
  const does = new Map<string, string>();
  // A run of cases, then what they do.
  for (const [, cases, body] of source.matchAll(/((?:\s*case "[^"]*":)+)([\s\S]*?)(?=\n\s*case "|\n    \}\n)/g)) {
    for (const [, key] of cases!.matchAll(/case "([^"]*)":/g)) {
      const row = DOES.find(([part]) => body!.includes(part))?.[1] ?? body!;
      // `w` and `W` share a body.
      does.set(key!, row === "Word forward, back, to its end" && /^[A-Z]$/.test(key!) ? "The same, words ending only at blanks" : row);
    }
  }
  const said = block("copy keys").split("\n").slice(2).flatMap((row) => {
    const [, what, keys] = row.split("|");
    return [...keys!.matchAll(/`([^`]+)`/g)].map(([, key]) => [read(key!), what!.trim()] as const);
  });
  for (const [key, what] of said) expect([key, what]).toEqual([key, does.get(key)]);
});
