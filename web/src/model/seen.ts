// What was looked at in each pane: the very times the host gave, never when the
// look was, so that no clock matters. Saved under the host's key, and shared
// between the windows of this browser by its storage event.
import { batch, effect, untracked } from "@preact/signals";
import type { PaneStatus } from "../gen/foo_pb.ts";
import type { HostModel } from "./host.ts";
import { PerPane } from "./perPane.ts";

const PREFIX = "foo.seen.";
/** As many as a host has panes. */
const MOST = 256;

/** Of a pane's status, what has been seen. What differs from it is news. */
export interface Look {
  attention?: number;
  agent?: number;
  ended?: number;
  /** The number of the command that ended then. */
  command?: number;
}

const FIELDS = ["attention", "agent", "ended", "command"] as const;

function lookOf({ attention, agent, command }: PaneStatus): Look {
  const ended = command?.endedMs;
  return {
    ...(attention && { attention: Number(attention.atMs) }),
    ...(agent && { agent: Number(agent.atMs) }),
    ...(ended !== undefined && { ended: Number(ended), command: command!.number }),
  };
}

const same = (a: Look | undefined, b: Look) => FIELDS.every((field) => a?.[field] === b[field]);

type Looks = Map<number, Look>;

function parse(saved: string | null): Looks {
  try {
    const entries = Object.entries((JSON.parse(saved ?? "{}") ?? {}) as Record<string, unknown>);
    // The old format held a time for each pane.
    return new Map(entries.flatMap(([pane, look]) => (look && typeof look === "object" ? [[Number(pane), look as Look]] : [])));
  } catch {
    // Spoilt.
    return new Map();
  }
}

/** What was saved of this host's other instances is of no more use. */
function forgetOthers(key: string): void {
  const host = PREFIX + key.slice(0, key.lastIndexOf(".") + 1);
  try {
    for (const name of Object.keys(localStorage)) {
      if (name.startsWith(host) && name !== PREFIX + key) localStorage.removeItem(name);
    }
  } catch {
    // Then it stays.
  }
}

export class Seen {
  private looks: Looks = new Map();
  private readonly each = new PerPane((pane) => this.looks.get(pane));
  /** Storage has refused, so memory alone is used. */
  private blocked = false;
  private readonly key: HostModel["key"];
  private readonly panes: HostModel["panes"];

  constructor({ key, panes }: Pick<HostModel, "key" | "panes">) {
    this.key = key;
    this.panes = panes;
    effect(() => {
      const now = key.value;
      untracked(() => {
        this.set((now && this.stored(now)) || new Map());
        if (now) forgetOthers(now);
      });
    });
    effect(() => {
      const known = panes.value;
      this.each.prune((pane) => known.has(pane));
    });
    addEventListener("storage", (event) => {
      const now = key.peek();
      const stored = now && event.key === PREFIX + now ? this.stored(now) : undefined;
      if (stored) this.set(stored);
    });
  }

  /**
   * The pane's signal may be dropped with the pane: a `computed` over this must
   * be kept subscribed, or made afresh.
   */
  at(pane: number): Look | undefined {
    return this.each.get(pane).value;
  }

  /** What the pane's status holds now has been seen. */
  look(pane: number): void {
    const known = this.panes.peek();
    const status = known.get(pane)?.status;
    if (!status) return;
    const key = this.key.peek();
    // Of the other panes, what storage holds now: this window may be behind.
    const looks = new Map((key && this.stored(key)) || this.looks);
    const look = lookOf(status);
    if (same(looks.get(pane), look)) return this.set(looks);
    looks.set(pane, look);
    // Numbers only grow: one above all that are listed may be a pane not yet heard of.
    const newest = Math.max(...known.keys());
    for (const id of looks.keys()) if (id < newest && !known.has(id)) looks.delete(id);
    // The oldest go first.
    for (const id of [...looks.keys()].sort((a, b) => a - b)) {
      if (looks.size <= MOST) break;
      if (id !== pane) looks.delete(id);
    }
    this.set(looks);
    if (!key || this.blocked) return;
    try {
      localStorage.setItem(PREFIX + key, JSON.stringify(Object.fromEntries(looks)));
    } catch {
      this.blocked = true;
    }
  }

  /** Undefined when storage refuses. */
  private stored(key: string): Looks | undefined {
    if (this.blocked) return;
    try {
      return parse(localStorage.getItem(PREFIX + key));
    } catch {
      this.blocked = true;
    }
  }

  private set(looks: Looks): void {
    // A look that says the same stays, so that nothing is drawn again for it.
    for (const [pane, look] of looks) {
      const held = this.looks.get(pane);
      if (held && same(held, look)) looks.set(pane, held);
    }
    this.looks = looks;
    batch(() => this.each.update());
  }
}
