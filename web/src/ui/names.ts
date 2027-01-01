// What a session is called and where it is. All of it comes from programs, and
// is only ever shown as text.
import type { PaneInfo } from "../gen/foo_pb.ts";

/** What the server calls a pane that was given no name. */
const UNNAMED = "shell";
/** A title a shell's prompt sets, which says no more than the folder does. */
const PROMPT = /^[^\s@]+@[^\s:]+:/;

export function sessionName({ name, title }: PaneInfo): string {
  if (name !== UNNAMED) return name;
  return title && !PROMPT.test(title) ? title : name;
}

export function folder(cwd: string, user: string): string {
  const home = [`/home/${user}`, `/Users/${user}`, ...(user === "root" ? ["/root"] : [])].find(
    (dir) => cwd === dir || cwd.startsWith(`${dir}/`),
  );
  return home ? `~${cwd.slice(home.length)}` : cwd;
}
