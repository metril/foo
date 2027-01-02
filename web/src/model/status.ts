// What a pane and a session are called and what they are doing, worked out from
// what the host reported. The text comes from programs, and is only ever shown
// as text. All times are the host's.
import { computed, type ReadonlySignal, signal } from "@preact/signals";
import { Agent_State, type Node, type PaneInfo, type Session, type Tab } from "../gen/foo_pb.ts";
import type { IconName } from "../ui/icons.tsx";
import { isAgent, isInteractive, programIcon, programName } from "./programs.ts";
import type { Look } from "./seen.ts";

export type State = "needs" | "working" | "done" | "idle";

export interface PaneView {
  state: State;
  words: string;
  /**
   * Since when it has been so. A password prompt has none: it sorts before
   * everything else and shows no age.
   */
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
const PASSWORD = URGENCY.needs + 1;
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

/** `cwd` with the user's home as "~"; `home` is "" where the host told none. */
export function folder(cwd: string, home: string): string {
  const root = home.replace(/\/+$/, "");
  return root && (cwd === root || cwd.startsWith(`${root}/`)) ? `~${cwd.slice(root.length)}` : cwd;
}

type Doing = Pick<PaneView, "state" | "words" | "since" | "text">;

/** News is what differs from what was looked at, be its time earlier or later. */
function doing({ asksSecret, status }: PaneInfo, look: Look | undefined, program: string): Doing {
  const { agent, attention, command } = status ?? {};
  const reported = agent !== undefined && Number(agent.atMs) !== look?.agent;
  const asking = reported && agent.state === Agent_State.WAITING ? agent : undefined;
  const rang = attention && Number(attention.atMs) !== look?.attention ? attention : undefined;
  if (asksSecret) return { state: "needs", words: "asks" };
  if (asking || rang) {
    const since = Number((asking ?? rang)!.atMs);
    return { state: "needs", words: "asks", since, text: asking?.text || rang?.text || undefined };
  }

  // While an agent reports, its report decides: the command it runs in says nothing.
  if (agent) {
    const { atMs, text } = agent;
    const said = { since: Number(atMs), text: text || undefined };
    if (agent.state === Agent_State.WORKING) return { state: "working", words: "running", ...said };
    if (agent.state === Agent_State.DONE && reported) return { state: "done", words: "finished", ...said };
  } else if (command) {
    const { startedMs, endedMs, exit } = command;
    if (endedMs === undefined) {
      if (!status!.fullScreen && !isInteractive(program)) {
        return { state: "working", words: "running", since: Number(startedMs) };
      }
    } else if (
      (Number(endedMs) !== look?.ended || command.number !== look.command) &&
      Number(endedMs - startedMs) > LONG_MS
    ) {
      return { state: "done", words: exit ? `failed (${exit})` : "finished", since: Number(endedMs) };
    }
  }
  return { state: "idle", words: "" };
}

function paneName(info: PaneInfo, program: string): string {
  const { status, title } = info;
  // Below version 3: HostModel gives every pane of version 3 a status.
  if (!status) return sessionName(info);
  if (status.agentName) return status.agentName;
  // An agent's title counts, but not one a shell's prompt left before it ran.
  if (title && (status.titleByProgram || (isAgent(program) && !PROMPT.test(title)))) return title;
  return program || UNNAMED;
}

export function paneView(info: PaneInfo, look: Look | undefined, home: string): PaneView {
  const program = programName(info.status?.program ?? "");
  return {
    ...doing(info, look, program),
    icon: program ? programIcon(program, "") : programIcon(info.name, info.title),
    name: paneName(info, program),
    program,
    folder: folder(info.cwd, home),
  };
}

/** The panes of a tab's tree, in order. */
export function panesOf(node: Node | undefined): number[] {
  const kind = node?.kind;
  if (kind?.case === "pane") return [kind.value];
  return kind?.case === "split" ? kind.value.children.flatMap(panesOf) : [];
}

type Shown = (PaneView & { pane: number }) | undefined;

/**
 * The most urgent of `ids`, and of several the focused one or else the first, in
 * the words of a session. Undefined while none of them is known.
 */
function mostUrgent(
  ids: readonly number[],
  pane: (id: number) => PaneInfo | undefined,
  seen: (pane: number) => Look | undefined,
  home: string,
  focused?: number,
  of = paneView,
): Shown {
  let shown: Shown;
  let highest = -1;
  for (const id of ids) {
    const info = pane(id);
    if (!info) continue;
    const view = of(info, seen(id), home);
    // A password prompt is above all else that needs a person.
    const urgency = info.asksSecret ? PASSWORD : URGENCY[view.state];
    if (urgency > highest || (urgency === highest && id === focused)) {
      highest = urgency;
      shown = { ...view, pane: id };
    }
  }
  return shown && { ...shown, words: SESSION_WORDS[shown.state] };
}

/**
 * The session's most urgent pane, under its typed name if it has one. `of`: for
 * one that has the panes' views already.
 */
export function sessionView(
  session: Session,
  pane: (id: number) => PaneInfo | undefined,
  seen: (pane: number) => Look | undefined,
  home: string,
  focused?: number,
  of = paneView,
): Shown {
  const ids = session.tabs.flatMap((tab) => panesOf(tab.root));
  const shown = mostUrgent(ids, pane, seen, home, focused, of);
  return shown && { ...shown, name: session.name || shown.name };
}

/** The same of a tab. */
export function tabView(
  tab: Tab,
  pane: (id: number) => PaneInfo | undefined,
  seen: (pane: number) => Look | undefined,
  home: string,
  focused?: number,
  of = paneView,
): Shown {
  const shown = mostUrgent(panesOf(tab.root), pane, seen, home, focused, of);
  return shown && { ...shown, name: tab.name || shown.name };
}

/**
 * A view as a signal: the old object stays while every field is the same, so
 * that nothing is drawn again for it. `compute` holds what it was made with: a
 * row needs a new one when its Session object changes.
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

  private readonly listening = new AbortController();

  constructor(private readonly clock: () => number) {
    const { signal } = this.listening;
    document.addEventListener(
      "visibilitychange",
      () => {
        this.stop();
        // Read again, which sets the timer again.
        if (!document.hidden) this.turn.value++;
      },
      { signal },
    );
    addEventListener(
      "focus",
      () => {
        if (Date.now() < this.due) return;
        this.stop();
        this.turn.value++;
      },
      { signal },
    );
  }

  /** For one that is let go: no timer stays. */
  dispose(): void {
    this.listening.abort();
    this.stop();
  }

  /** The age of a time of the host's. */
  of(since: number): string {
    void this.turn.value;
    const ms = this.clock() - since;
    if (!document.hidden) {
      const [size] = unit(ms);
      const now = Date.now();
      // Overdue: the timer slept with the machine.
      const overdue = now >= this.due;
      // Never longer than a timer can wait, whatever the times say.
      const wait = overdue ? 0 : Math.min(ms < MINUTE ? MINUTE - ms : size - (ms % size), DAY);
      if (overdue || now + wait < this.due) {
        this.stop();
        this.due = now + wait;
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
