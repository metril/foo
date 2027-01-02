// What a pane and a session are called and what they are doing, worked out from
// what the host reported. The text comes from programs, and is only ever shown
// as text. All times are the host's.
import { computed, type ReadonlySignal, signal } from "@preact/signals";
import { Agent_State, type Node, type PaneInfo, type Session } from "../gen/foo_pb.ts";
import type { IconName } from "../ui/icons.tsx";
import { isAgent, isInteractive, programIcon } from "./programs.ts";

export type State = "needs" | "working" | "done" | "idle";

export interface PaneView {
  state: State;
  words: string;
  /** Since when it has been so. */
  since?: number;
  /** What the agent or the notification said. */
  text?: string;
  icon: IconName;
  name: string;
  program: string;
  folder: string;
}

/** A command has to run longer than this for its end to be news. */
const LONG_MS = 10_000;
const URGENCY: Record<State, number> = { needs: 3, working: 2, done: 1, idle: 0 };
const SESSION_WORDS: Record<State, string> = { needs: "needs you", working: "working", done: "done", idle: "" };
/** What the server calls a pane that was given no name. */
const UNNAMED = "shell";
/** A title a shell's prompt sets, which says no more than the folder does. */
const PROMPT = /^[^\s@]+@[^\s:]+:/;

/** A session's name below version 3, as its one pane gives it. */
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

type Doing = Pick<PaneView, "state" | "words" | "since" | "text">;

/** `seen` is when the pane was last looked at. */
function doing({ asksSecret, status }: PaneInfo, seen: number): Doing {
  const { agent, attention, command } = status ?? {};
  const news = (at: bigint) => Number(at) > seen;
  const asking = agent?.state === Agent_State.WAITING && news(agent.atMs) ? agent : undefined;
  const rang = attention && news(attention.atMs) ? attention : undefined;
  if (asksSecret || asking || rang) {
    const at = (asking ?? rang)?.atMs;
    return { state: "needs", words: "asks", since: at === undefined ? at : Number(at), text: asking?.text || rang?.text || undefined };
  }

  // While an agent reports, its report decides: the command it runs in says nothing.
  if (agent) {
    const { atMs, text } = agent;
    const said = { since: Number(atMs), text: text || undefined };
    if (agent.state === Agent_State.WORKING) return { state: "working", words: "running", ...said };
    if (agent.state === Agent_State.DONE && news(atMs)) return { state: "done", words: "finished", ...said };
  } else if (command) {
    const { startedMs, endedMs, exit } = command;
    if (endedMs === undefined) {
      if (!status!.fullScreen && !isInteractive(status!.program)) {
        return { state: "working", words: "running", since: Number(startedMs) };
      }
    } else if (news(endedMs) && Number(endedMs - startedMs) > LONG_MS) {
      return { state: "done", words: exit ? `failed (${exit})` : "finished", since: Number(endedMs) };
    }
  }
  return { state: "idle", words: "" };
}

function paneName(info: PaneInfo): string {
  const { status, title } = info;
  // Below version 3, or nothing known yet.
  if (!status) return sessionName(info);
  if (status.agentName) return status.agentName;
  // An agent's title counts, but not one a shell's prompt left before it ran.
  if (title && (status.titleByProgram || (isAgent(status.program) && !PROMPT.test(title)))) return title;
  return status.program || UNNAMED;
}

export function paneView(info: PaneInfo, seenMs: number, user: string): PaneView {
  const program = info.status?.program ?? "";
  return {
    ...doing(info, seenMs),
    icon: program ? programIcon(program, "") : programIcon(info.name, info.title),
    name: paneName(info),
    program,
    folder: folder(info.cwd, user),
  };
}

/** The panes of a tab's tree, in order. */
export function panesOf(node: Node | undefined): number[] {
  const kind = node?.kind;
  if (kind?.case === "pane") return [kind.value];
  return kind?.case === "split" ? kind.value.children.flatMap(panesOf) : [];
}

/**
 * The session's most urgent pane, and of several the focused one or else the
 * first. Undefined while none of its panes is known.
 */
export function sessionView(
  session: Session,
  pane: (id: number) => PaneInfo | undefined,
  seen: (pane: number) => number,
  user: string,
  focused?: number,
): (PaneView & { pane: number }) | undefined {
  let shown: (PaneView & { pane: number }) | undefined;
  for (const id of session.tabs.flatMap((tab) => panesOf(tab.root))) {
    const info = pane(id);
    if (!info) continue;
    const view = paneView(info, seen(id), user);
    const more = shown ? URGENCY[view.state] - URGENCY[shown.state] : 1;
    if (more > 0 || (more === 0 && id === focused)) shown = { ...view, pane: id };
  }
  return shown && { ...shown, words: SESSION_WORDS[shown.state], name: session.name || shown.name };
}

/**
 * A view as a signal: the old object stays while every field is the same, so
 * that nothing is drawn again for it.
 */
export function steady<T extends object | undefined>(compute: () => T): ReadonlySignal<T> {
  let held: T;
  return computed(() => {
    const next = compute();
    const keys = next && (Object.keys(next) as (keyof typeof next)[]);
    const same = held && keys && keys.length === Object.keys(held).length && keys.every((key) => held![key] === next![key]);
    return same ? held : (held = next);
  });
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** The unit an age of `ms` is told in. */
const unit = (ms: number): [number, string] => (ms >= DAY ? [DAY, "d"] : ms >= HOUR ? [HOUR, "h"] : [MINUTE, "m"]);

export function age(ms: number): string {
  if (ms < MINUTE) return "now";
  const [size, letter] = unit(ms);
  return `${Math.floor(ms / size)}${letter}`;
}

/**
 * Ages that redraw themselves: whatever reads one through `of` is told when the
 * next of them changes, by one timer, and not while the page is hidden.
 */
export class Ages {
  private readonly turn = signal(0);
  private timer?: ReturnType<typeof setTimeout>;
  /** The local time the timer is set for. */
  private due = Infinity;

  constructor(private readonly clock: () => number) {
    document.addEventListener("visibilitychange", () => {
      this.stop();
      // Read again, which sets the timer again.
      if (!document.hidden) this.turn.value++;
    });
  }

  /** The age of a time of the host's. */
  of(since: number): string {
    void this.turn.value;
    const ms = this.clock() - since;
    if (!document.hidden) {
      const [size] = unit(ms);
      const wait = ms < MINUTE ? MINUTE - ms : size - (ms % size);
      if (Date.now() + wait < this.due) {
        this.stop();
        this.due = Date.now() + wait;
        this.timer = setTimeout(() => {
          this.due = Infinity;
          this.turn.value++;
        }, wait);
      }
    }
    return age(ms);
  }

  private stop(): void {
    clearTimeout(this.timer);
    this.due = Infinity;
  }
}
