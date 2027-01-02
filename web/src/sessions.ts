// The host's sessions and the one that is shown: the list from the server, its
// events, and what the shown pane's stream is told. Nothing here polls.
import { create } from "@bufbuild/protobuf";
import { effect, signal, untracked } from "@preact/signals";
import { CreateSchema, type Event, KillSchema, ListSchema, type PaneInfo } from "./gen/foo_pb.ts";
import type { Link } from "./link/link.ts";
import type { PaneStream } from "./pane.ts";
import { type ClientEvents, type FooClient, FooError } from "./wire/client.ts";

/** Hidden this long, the page stops streaming; away this long, another may have taken over. */
const AWAY_MS = 10_000;
const SHOWN = "foo.shown";
/**
 * What the server says unasked that the person should know. A `screen_reset`
 * needs nothing: the screen goes on by itself.
 */
const NOTICES: Record<string, string> = {
  input_dropped: "Some input was lost.",
  // No screen is kept for now, so there may be none to restore from.
  screen_disabled: "This screen may not survive a reload.",
};

export type Followed = Pick<Link, "client" | "serverUp" | "state" | "error" | "startServer" | "typing">;

export class Sessions {
  readonly list = signal<PaneInfo[]>([]);
  readonly shown = signal(0);
  /** The shown pane once it is gone, while it stays on screen. */
  readonly gone = signal<PaneInfo | undefined>(undefined);
  /** What the link's client is to call. */
  readonly events: ClientEvents = {
    list: ({ panes }) => this.listed(panes),
    event: (event) => this.event(event),
    attached: (attached) => this.of(attached.pane)?.attached(attached),
    output: (pane, bytes) => this.of(pane)?.output(bytes),
    snapshot: (pane, bytes) => this.of(pane)?.snapshot(bytes),
    // Permissions come later: until then, no program gets anything.
    policy: (id) => this.client?.reply(id, false),
    error: ({ code }) => {
      const notice = NOTICES[code];
      if (notice && this.link) this.link.error.value = notice;
    },
  };

  /** Whether the shown pane's terminal takes the keyboard as it appears. */
  keyboard = true;

  private link?: Followed;
  private client?: FooClient;
  private readonly opened = signal<PaneStream | undefined>(undefined);
  private get stream(): PaneStream | undefined {
    return this.opened.peek();
  }
  private set stream(stream: PaneStream | undefined) {
    this.opened.value = stream;
  }
  /** The session the person last ended. */
  private killed = 0;
  /** A session asked for while there was no server. */
  private wanted = false;
  /** Detached because the page is hidden. */
  private parked = false;
  private hiding?: ReturnType<typeof setTimeout>;
  private leaving?: ReturnType<typeof setTimeout>;

  /** Follows the connection and the page; returns how to stop. */
  follow(link: Followed): () => void {
    this.link = link;
    const visibility = () => this.visibility();
    const blur = () => {
      clearTimeout(this.leaving);
      this.leaving = setTimeout(() => this.stream?.away(), AWAY_MS);
    };
    const focus = () => clearTimeout(this.leaving);
    document.addEventListener("visibilitychange", visibility);
    addEventListener("blur", blur);
    addEventListener("focus", focus);
    if (document.hidden) visibility();
    const stops = [
      effect(() => {
        const client = link.client.value;
        untracked(() => this.connected(client));
      }),
      effect(() => {
        const state = link.state.value;
        // A session still wanted is not made long after it was asked for.
        if (state !== "online") this.wanted = false;
        if (state === "login" || state === "other-host") untracked(() => this.clear());
      }),
      effect(() => void (link.typing.value = !!this.opened.value?.field.value)),
      // The server would not start.
      effect(() => void (link.error.value && (this.wanted = false))),
    ];
    return () => {
      for (const stop of stops) stop();
      clearTimeout(this.hiding);
      clearTimeout(this.leaving);
      document.removeEventListener("visibilitychange", visibility);
      removeEventListener("blur", blur);
      removeEventListener("focus", focus);
    };
  }

  /** The stream of the shown pane, from when its terminal is there. */
  open(stream: PaneStream): void {
    this.stream = stream;
    if (this.client && !this.parked) stream.attach(this.client);
    else if (!this.client) stream.offline();
  }

  close(stream: PaneStream): void {
    if (this.stream === stream) this.stream = undefined;
    stream.dispose();
  }

  show(pane: number, keyboard = true): void {
    if (pane === this.shown.value) return this.stream?.focus();
    this.keyboard = keyboard;
    this.shown.value = pane;
    this.gone.value = undefined;
    // A notice was about the session then shown.
    if (Object.values(NOTICES).includes(this.link?.error.value ?? "")) this.unsaid();
    try {
      localStorage.setItem(SHOWN, String(pane));
    } catch {
      // Only remembering it is lost.
    }
  }

  /** A new session, starting the server first when there is none. */
  async create(): Promise<void> {
    const client = this.client;
    if (!client) {
      // Out of reach of the host, nothing is saved up.
      if (this.link?.state.value !== "online") return;
      this.wanted = true;
      if (!this.link.serverUp.value) this.link.startServer();
      return;
    }
    const { cols, rows } = this.stream?.size() ?? { cols: 0, rows: 0 };
    const value = create(CreateSchema, { cols, rows });
    const reply = await this.asked("Couldn't start a session", client.request({ case: "create", value }));
    if (reply?.case === "createReply") this.show(reply.value.pane);
  }

  async end(pane: number): Promise<void> {
    this.killed = pane;
    const request = this.client?.request({ case: "kill", value: create(KillSchema, { pane }) });
    if (request) await this.asked("Couldn't end the session", request);
  }

  /** A request of the person's: what the server refuses is said in the host block. */
  private async asked<T>(failure: string, request: Promise<T>): Promise<T | undefined> {
    this.unsaid();
    try {
      const reply = await request;
      this.unsaid();
      return reply;
    } catch (error) {
      // Cut off with its connection, which the page already shows.
      if (this.link && error instanceof FooError && error.code !== "closed") {
        this.link.error.value = `${failure}: ${error.message}`;
      }
    }
  }

  private unsaid(): void {
    if (this.link) this.link.error.value = "";
  }

  private of(pane: number): PaneStream | undefined {
    return this.stream?.pane === pane ? this.stream : undefined;
  }

  private connected(client: FooClient | undefined): void {
    const had = this.client;
    this.client = client;
    if (!client) {
      // What was refused on a connection that is gone no longer matters.
      if (had) this.unsaid();
      return this.stream?.offline();
    }
    client.request({ case: "list", value: create(ListSchema) }).then(
      () => this.unsaid(),
      () => {},
    );
    if (!this.parked) this.stream?.attach(client);
  }

  private clear(): void {
    this.list.value = [];
    this.shown.value = 0;
    this.gone.value = undefined;
  }

  /**
   * The shown pane is gone. While its password field holds typing it stays, so
   * that no other terminal gets the keyboard under the person's hands.
   */
  private leave(info: PaneInfo | undefined, pick: () => number): void {
    const stream = info && this.of(info.pane);
    // A session that ended by itself passes on only a keyboard its terminal had,
    // not one from an extension's popup or a dialog.
    const next = () => this.show(pick(), !stream || info.pane === this.killed || stream.hasKeyboard());
    if (!stream?.holding) return next();
    this.gone.value = info;
    stream.released = next;
  }

  private listed(panes: PaneInfo[]): void {
    const before = this.list.value.find((p) => p.pane === this.shown.value) ?? this.gone.value;
    this.list.value = panes;
    const has = (pane: number) => panes.some((p) => p.pane === pane);
    if (!has(this.shown.value)) {
      this.leave(before, () => {
        let saved = 0;
        try {
          saved = Number(localStorage.getItem(SHOWN));
        } catch {
          // Then the first.
        }
        const now = this.list.value;
        return now.some((p) => p.pane === saved) ? saved : (now[0]?.pane ?? 0);
      });
    }
    if (this.wanted) {
      this.wanted = false;
      void this.create();
    }
  }

  private event({ pane, kind }: Event): void {
    const change = (part: Partial<PaneInfo>) =>
      (this.list.value = this.list.value.map((p) => (p.pane === pane ? { ...p, ...part } : p)));
    switch (kind.case) {
      case "created":
        this.list.value = [...this.list.value.filter((p) => p.pane !== pane), kind.value];
        if (!this.shown.value) this.show(pane);
        return;
      case "exited": {
        this.of(pane)?.ended();
        const at = this.list.value.findIndex((p) => p.pane === pane);
        if (at < 0) return;
        const info = this.list.value[at];
        this.list.value = this.list.value.filter((p) => p.pane !== pane);
        if (this.shown.value === pane) {
          this.leave(info, () => (this.list.value[at] ?? this.list.value[at - 1])?.pane ?? 0);
        }
        return;
      }
      case "resized":
        return this.of(pane)?.resized(kind.value.cols, kind.value.rows);
      case "title":
        return void change({ title: kind.value });
      case "cwd":
        return void change({ cwd: kind.value });
      case "renamed":
        return void change({ name: kind.value });
      case "asksSecret":
        return void change({ asksSecret: kind.value });
    }
  }

  private visibility(): void {
    clearTimeout(this.hiding);
    if (document.hidden) {
      this.hiding = setTimeout(() => {
        this.parked = true;
        this.stream?.detach();
      }, AWAY_MS);
    } else if (this.parked) {
      this.parked = false;
      if (this.client) this.stream?.attach(this.client);
    }
  }
}
