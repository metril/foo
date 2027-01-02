import { expect, it } from "vitest";
import type { PaneInfo } from "../gen/foo_pb.ts";
import { programIcon } from "./icons.tsx";
import { folder, sessionName } from "./names.ts";

it("names a session by its given name, else its program's title", () => {
  const name = (name: string, title: string) => sessionName({ name, title } as PaneInfo);
  expect(name("build", "vim")).toBe("build");
  expect(name("shell", "notes.md - VIM")).toBe("notes.md - VIM");
  expect(name("shell", "ann@atlas: ~/api")).toBe("shell");
  expect(name("shell", "")).toBe("shell");
});

it("shortens the user's own home", () => {
  expect(folder("/home/ann", "ann")).toBe("~");
  expect(folder("/home/ann/api", "ann")).toBe("~/api");
  expect(folder("/Users/ann/x", "ann")).toBe("~/x");
  expect(folder("/root/x", "root")).toBe("~/x");
  expect(folder("/home/anna", "ann")).toBe("/home/anna");
});

it("picks a generic icon from the program", () => {
  expect(programIcon("shell", "notes.md (~/x) - VIM")).toBe("editor");
  expect(programIcon("/usr/bin/psql", "")).toBe("database");
  expect(programIcon("shell", "claude")).toBe("agent");
  expect(programIcon("shell", "make vim docs")).toBe("shell");
});
