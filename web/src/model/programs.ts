// What is known of programs by their names: the icon for one, whether it is a
// coding agent, and whether it waits for a person.
import type { IconName } from "../ui/icons.tsx";

const ICONS: Partial<Record<IconName, string>> = {
  agent: "claude codex aider gemini opencode",
  editor: "vi vim nvim nano emacs hx helix micro",
  database: "psql mysql mariadb sqlite3 redis-cli mongosh",
  monitor: "htop top btop atop iotop",
  script: "python python3 node ruby deno bun perl",
  service: "nginx caddy httpd",
  log: "journalctl tail less",
  deploy: "terraform kubectl ansible-playbook",
};
const KINDS = new Map(
  Object.entries(ICONS).flatMap(([kind, programs]) => programs.split(" ").map((p) => [p, kind as IconName])),
);

const AGENTS = new Set(ICONS.agent!.split(" "));

/** Shells, as the server knows them. */
const SHELLS = "sh bash zsh fish dash ksh mksh ash csh tcsh nu xonsh pwsh";
const IS_SHELL = new Set(SHELLS.split(" "));

/** In front, one of these has nothing to do until a person does: "idle", not "working". */
const INTERACTIVE = new Set(
  [
    SHELLS,
    // Prompts of languages and databases. Not python, node and the like, which
    // mostly run scripts.
    "ipython ipython3 irb pry ghci r erl iex",
    "psql mysql mariadb sqlite3 redis-cli mongosh",
    // Elsewhere, and what holds other programs.
    "ssh mosh mosh-client telnet tmux screen zellij",
    // Pagers and editors.
    "less more most man vi vim nvim nano emacs hx helix micro kak",
    ICONS.agent,
  ]
    .join(" ")
    .split(" "),
);

/** As much of a program's name as Linux keeps. */
const COMM = 15;

/**
 * A program's name as it is shown, in its own spelling: Node calls itself
 * "node-MainThread", tmux "tmux: client", Python may add its version, and a long
 * name is cut. One that is nothing but a version stays as it is.
 */
export function programName(program: string): string {
  const name = program
    .split(":")[0]!
    .replace(/-mainthread$/i, "")
    .replace(/-?\d+(\.\d+)+$/, "");
  if (!name) return program;
  const full = name.length === COMM && [...KINDS.keys()].find((known) => known.startsWith(name.toLowerCase()));
  return full ? name + full.slice(COMM) : name;
}

export function programIcon(name: string, title: string): IconName {
  const words = title.split(" ");
  // Programs put their name first, or last as vim does.
  for (const word of [name, words[0]!, words.at(-1)!]) {
    const kind = KINDS.get(programName(word.slice(word.lastIndexOf("/") + 1)).toLowerCase());
    if (kind) return kind;
  }
  return "shell";
}

export const isShell = (program: string) => IS_SHELL.has(programName(program).toLowerCase());
// Both take a name as `programName` gives it.
export const isAgent = (program: string) => AGENTS.has(program.toLowerCase());
export const isInteractive = (program: string) => INTERACTIVE.has(program.toLowerCase());
