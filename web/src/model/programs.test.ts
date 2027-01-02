import { expect, it } from "vitest";
import { isAgent, isInteractive, programIcon } from "./programs.ts";

it("picks a generic icon from the program", () => {
  expect(programIcon("shell", "notes.md (~/x) - VIM")).toBe("editor");
  expect(programIcon("/usr/bin/psql", "")).toBe("database");
  expect(programIcon("shell", "claude")).toBe("agent");
  expect(programIcon("shell", "make vim docs")).toBe("shell");
});

it("knows the programs that wait for a person", () => {
  const waiting = "zsh bash fish ipython ipython3 irb pry ghci R iex psql sqlite3 ssh mosh-client tmux less man vim nvim claude codex";
  for (const program of [...waiting.split(" "), "tmux: client"]) expect(isInteractive(program), program).toBe(true);
  // Mostly started on a script.
  const scripts = "python python3 python3.12 Python node deno bun lua lua5.4 julia scala clojure ruby perl";
  for (const program of [...scripts.split(" "), "cargo", "make", "sleep", "htop2", ""]) expect(isInteractive(program), program).toBe(false);
});

it("knows the coding agents", () => {
  expect(isAgent("claude")).toBe(true);
  expect(isAgent("zsh")).toBe(false);
});
