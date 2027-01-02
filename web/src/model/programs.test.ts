import { expect, it } from "vitest";
import { isAgent, isInteractive, programIcon } from "./programs.ts";

it("picks a generic icon from the program", () => {
  expect(programIcon("shell", "notes.md (~/x) - VIM")).toBe("editor");
  expect(programIcon("/usr/bin/psql", "")).toBe("database");
  expect(programIcon("shell", "claude")).toBe("agent");
  expect(programIcon("shell", "make vim docs")).toBe("shell");
});

it("knows the programs that wait for a person", () => {
  const waiting = "zsh bash fish python python3.12 node psql sqlite3 ssh mosh-client tmux less man vim nvim claude codex";
  for (const program of [...waiting.split(" "), "tmux: client", "Python"]) expect(isInteractive(program), program).toBe(true);
  for (const program of ["cargo", "make", "sleep", "htop2", ""]) expect(isInteractive(program), program).toBe(false);
});

it("knows the coding agents", () => {
  expect(isAgent("claude")).toBe(true);
  expect(isAgent("zsh")).toBe(false);
});
