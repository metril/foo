import { expect, it } from "vitest";
import { isAgent, isInteractive, programIcon, programName } from "./programs.ts";

it("picks a generic icon from the program", () => {
  expect(programIcon("shell", "notes.md (~/x) - VIM")).toBe("editor");
  expect(programIcon("/usr/bin/psql", "")).toBe("database");
  expect(programIcon("shell", "claude")).toBe("agent");
  expect(programIcon("shell", "make vim docs")).toBe("shell");
});

it("knows the programs that wait for a person", () => {
  const waiting = "zsh bash fish ipython ipython3 irb pry ghci r iex psql sqlite3 ssh mosh-client tmux less man vim nvim claude codex";
  for (const program of [...waiting.split(" "), "tmux"]) expect(isInteractive(program), program).toBe(true);
  // Mostly started on a script.
  const scripts = "python python3 node deno bun lua julia scala clojure ruby perl";
  for (const program of [...scripts.split(" "), "cargo", "make", "sleep", "htop2", ""]) expect(isInteractive(program), program).toBe(false);
});

it("reads a program's name one way", () => {
  const names = ["Python3.12", "node-MainThread", "tmux: client", "ansible-playboo", "bash-5.2", "lua5.4", "sqlite3", "R", "2.1.34", ""];
  expect(names.map(programName)).toEqual(
    ["Python", "node", "tmux", "ansible-playbook", "bash", "lua", "sqlite3", "R", "2.1.34", ""],
  );
  expect([isInteractive("R"), isAgent("Claude"), programIcon("Vim", "")]).toEqual([true, true, "editor"]);
  expect(isInteractive("ipython3")).toBe(true);
  expect(programIcon("ansible-playboo", "")).toBe("deploy");
});

it("knows the coding agents", () => {
  expect(isAgent("claude")).toBe(true);
  expect(isAgent("zsh")).toBe(false);
});
