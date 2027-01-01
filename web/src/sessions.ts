// The host's sessions and the one that is shown: the list from the server, its
// events, and what the shown pane's stream is told. Nothing here polls.
import { create } from "@bufbuild/protobuf";
import { effect, signal, untracked } from "@preact/signals";
import { CreateSchema, type Event, KillSchema, ListSchema, type PaneInfo } from "./gen/foo_pb.ts";
import type { Link } from "./link/link.ts";
import type { PaneStream } from "./pane.ts";
import type { ClientEvents, FooClient } from "./wire/client.ts";

/** Hidden this long, the page stops streaming. */
const HIDDEN_MS = 10_000;
const SHOWN = "foo.shown";

export type Followed = Pick<Link, "client" | "serverUp" | "state" | "error" | "startServer">;

export class Sessions {
  readonly list = signal<PaneInfo[]>([]);
  readonly shown = signal(0);
  /** What the link's client is to call. */
  readonly events: ClientEvents = {
    list: (panes) => this.listed(panes),
    event: (event) => this.event(event),
    attached: (attached) => this.of(attached.pane)?.attached(attached),
    output: (pane, bytes) => this.of(pane)?.output(bytes),
    snapshot: (pane, bytes) => this.of(pane)?.snapshot(bytes),
    // Permissions come later: until then, no program gets anything.
    policy: (id) => this.client?.reply(id, false),
  };

  private link?: Followed;
  private client?: FooClient;
  private stream?: PaneStream;
  /** A session asked for while there was no server. */
  private wanted = false;
  /** Detached because the page is hidden. */
  private parked = false;
  private hiding?: ReturnType<typeof setTimeout>;

  /** Follows the connection and the page; returns how to stop. */
  follow(link: Followed): () => void {
    this.link = link;
    const visibility = () => this.visibility();
    const blur = () => this.stream?.away();
    document.addEventListener("visibilitychange", visibility);
    addEventListener("blur", blur);
    if (document.hidden) visibility();
    const stops = [
      effect(() => {
        const client = link.client.value;
        untracked(() => this.connected(client));
      }),
      effect(() => {
        const state = link.state.value;
        if (state === "login" || state === "other-host") untracked(() => this.clear());
      }),
      // The server would not start.
      effect(() => void (link.error.value && (this.wanted = false))),
    ];
    return () => {
      for (const stop of stops) stop();
      clearTimeout(this.hiding);
      document.removeEventListener("visibilitychange", visibility);
      removeEventListener("blur", blur);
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

  show(pane: number): void {
    if (pane === this.shown.value) return this.stream?.focus();
    this.shown.value = pane;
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
    try {
      const reply = await client.request({ case: "create", value: create(CreateSchema, { cols, rows }) });
      if (reply.case === "createReply") this.show(reply.value.pane);
    } catch (error) {
      console.warn(error);
    }
  }

  async end(pane: number): Promise<void> {
    await this.client?.request({ case: "kill", value: create(KillSchema, { pane }) }).catch((error: unknown) => console.warn(error));
  }

  private of(pane: number): PaneStream | undefined {
    return this.stream?.pane === pane ? this.stream : undefined;
  }

  private connected(client: FooClient | undefined): void {
    this.client = client;
    if (!client) return this.stream?.offline();
    client.request({ case: "list", value: create(ListSchema) }).catch(() => {});
    if (!this.parked) this.stream?.attach(client);
  }

  private clear(): void {
    this.list.value = [];
    this.shown.value = 0;
    this.wanted = false;
  }

  private listed(panes: PaneInfo[]): void {
    this.list.value = panes;
    const has = (pane: number) => panes.some((p) => p.pane === pane);
    if (!has(this.shown.value)) {
      let saved = 0;
      try {
        saved = Number(localStorage.getItem(SHOWN));
      } catch {
        // Then the first.
      }
      this.show(has(saved) ? saved : (panes[0]?.pane ?? 0));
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
        const left = this.list.value.filter((p) => p.pane !== pane);
        this.list.value = left;
        if (this.shown.value === pane) this.show((left[at] ?? left[at - 1])?.pane ?? 0);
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
      this.stream?.away();
      this.hiding = setTimeout(() => {
        this.parked = true;
        this.stream?.detach();
      }, HIDDEN_MS);
    } else if (this.parked) {
      this.parked = false;
      if (this.client) this.stream?.attach(this.client);
    }
  }
}
