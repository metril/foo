// The page's sessions: the model of the host, what of it is on screen and
// streaming, and what the person asks of the server. Nothing here polls.
import { create, equals } from "@bufbuild/protobuf";
import { batch, effect, untracked } from "@preact/signals";
import { Arrangement } from "./arrangement.ts";
import { CreateSchema, type Event, KillSchema, ListSchema, type ListReply, type PaneStatus, PaneStatusSchema } from "./gen/foo_pb.ts";
import type { Link } from "./link/link.ts";
import { HostModel } from "./model/host.ts";
import { Seen } from "./model/seen.ts";
import { panesOf } from "./model/status.ts";
import { Streams } from "./streams.ts";
import { type ClientEvents, type FooClient, FooError } from "./wire/client.ts";

/** Hidden this long, the page stops streaming; away this long, another may have taken over. */
const AWAY_MS = 10_000;
/**
 * What the server says unasked that the person should know. A `screen_reset`
 * needs nothing: the screen goes on by itself.
 */
const NOTICES: Record<string, string> = {
  input_dropped: "Some input was lost.",
  // No screen is kept for now, so there may be none to restore from.
  screen_disabled: "This screen may not survive a reload.",
};

export type Followed = Pick<Link, "client" | "serverUp" | "state" | "error" | "startServer" | "typing" | "hostId">;

export class Workspace {
  readonly model = new HostModel(() => this.link?.hostId ?? "");
  readonly seen = new Seen(this.model);
  readonly streams = new Streams();
  readonly arrangement = new Arrangement(this.model, this.streams);
  /** What the link's client is to call. */
  readonly events: ClientEvents = {
    list: (reply) => this.listed(reply),
    event: (event) => this.event(event),
    attached: (attached, id) => this.streams.of(attached.pane)?.attached(attached, id),
    output: (pane, bytes) => this.streams.of(pane)?.output(bytes),
    snapshot: (pane, bytes) => this.streams.of(pane)?.snapshot(bytes),
    // Permissions come later: until then, no program gets anything.
    policy: (id) => this.client?.reply(id, false),
    error: ({ code }) => {
      const notice = NOTICES[code];
      if (notice && this.link) this.link.error.value = notice;
    },
  };

  private link?: Followed;
  private client?: FooClient;
  /** The instance of the server last connected to; "" below version 3. */
  private instance?: string;
  /** The status of each pane on screen as it was last looked at. */
  private readonly looked = new Map<number, PaneStatus>();
  /** A session asked for while there was no server. */
  private wanted = false;
  /** Another client's size came to apply since the person last used this page. */
  private superseded = false;
  private hiding?: ReturnType<typeof setTimeout>;
  private leaving?: ReturnType<typeof setTimeout>;

  constructor() {
    this.arrangement.onDrawn = () => this.look();
    this.streams.released = () => this.arrangement.update();
    this.streams.may = () => !document.hidden && document.hasFocus() && !this.superseded;
    this.streams.foreign = () => (this.superseded = true);
  }

  /**
   * The person used the page: a key, a click or a terminal's focus. Its panes
   * on screen then take the sizes that fit here.
   */
  readonly use = (): void => {
    this.superseded = false;
    this.streams.claim();
  };

  /** Follows the connection and the page; returns how to stop. */
  follow(link: Followed): () => void {
    this.link = link;
    const visibility = () => this.visibility();
    const blur = () => {
      clearTimeout(this.leaving);
      this.leaving = setTimeout(() => this.streams.away(), AWAY_MS);
    };
    const focus = () => {
      clearTimeout(this.leaving);
      this.look();
    };
    document.addEventListener("visibilitychange", visibility);
    addEventListener("blur", blur);
    addEventListener("focus", focus);
    // Before anything acts on them.
    addEventListener("keydown", this.use, true);
    addEventListener("pointerdown", this.use, true);
    if (document.hidden) visibility();
    let shown = 0;
    const stops = [
      effect(() => {
        const client = link.client.value;
        untracked(() => this.connected(client));
      }),
      effect(() => {
        const state = link.state.value;
        // A session still wanted is not made long after it was asked for.
        if (state !== "online") this.wanted = false;
        if (state === "login" || state === "other-host") {
          this.instance = undefined;
          untracked(() => this.clear());
        }
      }),
      effect(() => void (link.typing.value = this.streams.typing())),
      // A notice was about the pane then focused.
      effect(() => {
        const focused = this.arrangement.focused.value;
        untracked(() => {
          if (shown && shown !== focused && Object.values(NOTICES).includes(link.error.peek())) this.unsaid();
          shown = focused;
        });
      }),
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
      removeEventListener("keydown", this.use, true);
      removeEventListener("pointerdown", this.use, true);
    };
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
    const { cols, rows } = this.streams.of(this.arrangement.focused.peek())?.size() ?? { cols: 0, rows: 0 };
    const value = create(CreateSchema, { cols, rows });
    const reply = await this.asked("Couldn't start a session", client.request({ case: "create", value }));
    // A session made so takes its pane's number.
    if (reply?.case === "createReply") this.arrangement.show({ session: reply.value.pane, pane: reply.value.pane });
  }

  /** Ends every pane of a session. */
  async end(session: number): Promise<void> {
    const client = this.client;
    const tabs = this.model.sessions.peek().find((s) => s.session === session)?.tabs;
    if (!client || !tabs) return;
    const requests = tabs.flatMap((tab) => panesOf(tab.root)).map((pane) => {
      this.arrangement.ending(pane);
      return client.request({ case: "kill", value: create(KillSchema, { pane }) }).catch((error: unknown) => {
        this.arrangement.spared(pane);
        throw error;
      });
    });
    await this.asked("Couldn't end the session", Promise.all(requests));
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

  private connected(client: FooClient | undefined): void {
    const had = this.client;
    this.client = client;
    // What was refused on a connection that is gone no longer matters.
    if (!client && had) this.unsaid();
    if (client) {
      // Before anything is attached: its numbers name other panes.
      if (this.instance !== undefined && client.instance !== this.instance) {
        this.clear(!!this.streams.of(this.arrangement.focused.peek())?.hasKeyboard());
      }
      this.instance = client.instance;
    }
    client?.request({ case: "list", value: create(ListSchema) }).then(
      () => this.unsaid(),
      () => {},
    );
    this.streams.connected(client);
  }

  private clear(keyboard = true): void {
    this.looked.clear();
    batch(() => {
      this.model.clear();
      this.arrangement.clear(keyboard);
    });
  }

  private listed(reply: ListReply): void {
    const { client } = this;
    if (!client) return;
    batch(() => {
      this.model.listed(reply, client.instance, client.version);
      this.arrangement.update();
    });
    if (this.wanted) {
      this.wanted = false;
      void this.create();
    }
  }

  private event(event: Event): void {
    const { pane, kind } = event;
    // Before the layout follows: a password field then keeps its pane's place.
    if (kind.case === "exited") this.streams.of(pane)?.ended();
    else if (kind.case === "resized") this.streams.of(pane)?.resized(kind.value.cols, kind.value.rows);
    batch(() => {
      this.model.event(event);
      this.arrangement.update();
    });
  }

  /**
   * Tells `seen` of the panes that came on screen, or whose status changed
   * there. Never for what another window saw: two would overwrite each other.
   */
  private look(): void {
    const visible = this.streams.visible.peek();
    for (const pane of this.looked.keys()) if (!visible.has(pane)) this.looked.delete(pane);
    if (!this.client || document.hidden || !document.hasFocus()) return;
    for (const pane of visible) {
      const status = this.model.panes.peek().get(pane)?.status;
      const last = this.looked.get(pane);
      if (!status || (last && equals(PaneStatusSchema, last, status))) continue;
      this.looked.set(pane, status);
      this.seen.look(pane);
    }
  }

  private visibility(): void {
    clearTimeout(this.hiding);
    if (document.hidden) {
      this.hiding = setTimeout(() => this.streams.park(true), AWAY_MS);
    } else {
      this.streams.park(false);
      this.look();
    }
  }
}
