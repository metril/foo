// The one connection to `foo web`: logging in, staying connected, and a client
// for each stream to `foo server`. Nothing here polls: it waits for events, and
// for one deadline at a time.
import { create } from "@bufbuild/protobuf";
import { signal } from "@preact/signals";
import { HelloSchema } from "../gen/foo_pb.ts";
import { type ClientEvents, FooClient } from "../wire/client.ts";
import { createKey, forgetKey, loadKey, type LoginKey } from "./keys.ts";
import { answer, type Credential, type HostMessage, refusal } from "./login.ts";

export type LinkState = "connecting" | "login" | "other-host" | "online" | "offline";

export interface HostName {
  name: string;
  user: string;
}

/** From opening a socket until it is logged in. The host allows 10 s. */
const LOGIN_MS = 15_000;
const MAX_WAIT_S = 30;
/** A connection that lasted this long is retried from the beginning. */
const SETTLED_MS = 5_000;
/** The host's close when too many pages are logged in: nothing was used up. */
const FULL = 1013;

/** The ID of the host last logged in to at this address. */
const LAST_HOST = "foo.host";
const RELOADED = "foo.reloaded";

function remembered(id: string): HostName | undefined {
  const saved = localStorage.getItem(`${LAST_HOST}.${id}`);
  return saved ? (JSON.parse(saved) as HostName) : undefined;
}

export class Link {
  readonly state = signal<LinkState>("connecting");
  readonly serverUp = signal(false);
  /** Set once the stream is greeted; another for each stream. */
  readonly client = signal<FooClient | undefined>(undefined);
  /** The host last logged in to at this address. */
  readonly host = signal<HostName | undefined>(undefined);
  readonly passwordOffered = signal(false);
  /** A password is being tried, or may not be yet. */
  readonly busy = signal(false);
  readonly error = signal("");

  private socket?: WebSocket;
  /** The client of the current stream, greeted or not. */
  private stream?: FooClient;
  /** A link's code or a typed password, until the host has answered it. */
  private credential?: Credential;
  private hostId = "";
  /** The ID of the host that answered in place of the remembered one. */
  private otherId = "";
  private retry?: ReturnType<typeof setTimeout>;
  private deadline?: ReturnType<typeof setTimeout>;
  /** Until a password may be tried again; it outlasts the connection. */
  private waited?: ReturnType<typeof setTimeout>;
  private attempts = 0;
  private onlineSince?: number;

  constructor(
    private readonly events: ClientEvents = {},
    private readonly version: string = __VERSION__,
  ) {}

  start(): void {
    this.takeCode();
    const last = localStorage.getItem(LAST_HOST);
    if (last) this.host.value = remembered(last);
    addEventListener("online", () => this.wake());
    addEventListener("hashchange", () => {
      // A link opened where the page already is.
      if (this.takeCode() && (this.state.value === "login" || this.state.value === "offline")) this.connect();
    });
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) return this.wake();
      clearTimeout(this.retry);
    });
    this.connect();
  }

  /** Tries a password, on a connection of its own. */
  login(password: string): void {
    clearTimeout(this.waited);
    this.credential = { password };
    this.busy.value = true;
    this.error.value = "";
    this.connect();
  }

  /** Makes the host that answers now the one for this address. */
  acceptHost(): void {
    localStorage.setItem(LAST_HOST, this.otherId);
    this.host.value = remembered(this.otherId);
    this.state.value = "connecting";
    this.connect();
  }

  startServer(): void {
    this.error.value = "";
    this.say({ t: "start" });
  }

  logout(): void {
    this.say({ t: "logout" });
    this.drop();
    this.state.value = "login";
    void forgetKey(this.hostId);
  }

  /** Reads `#code=` and takes it out of the address at once. */
  private takeCode(): boolean {
    const code = new URLSearchParams(location.hash.slice(1)).get("code");
    if (code === null) return false;
    history.replaceState(null, "", location.pathname + location.search);
    this.credential = { code };
    return true;
  }

  private connect(): void {
    this.drop();
    const socket = new WebSocket(`${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}/ws`);
    socket.binaryType = "arraybuffer";
    socket.onmessage = ({ data }) => {
      if (typeof data === "string") void this.text(socket, JSON.parse(data) as HostMessage);
      else this.bytes(new Uint8Array(data as ArrayBuffer));
    };
    socket.onclose = ({ code }) => this.lost(code);
    this.socket = socket;
    this.deadline = setTimeout(() => this.lost(), LOGIN_MS);
  }

  /** Ends the connection and whatever waits for it, without a retry. */
  private drop(): void {
    clearTimeout(this.retry);
    clearTimeout(this.deadline);
    if (this.socket) {
      this.socket.onmessage = this.socket.onclose = null;
      this.socket.close();
      this.socket = undefined;
    }
    this.onlineSince = undefined;
    this.endStream();
    this.serverUp.value = false;
  }

  private lost(code?: number): void {
    if (this.onlineSince !== undefined && Date.now() - this.onlineSince >= SETTLED_MS) this.attempts = 0;
    this.drop();
    // A password is not kept to be tried again on its own.
    if (code !== FULL && this.credential?.password !== undefined) {
      this.credential = undefined;
      this.busy.value = false;
    }
    this.state.value = "offline";
    // A hidden page waits until it is shown.
    if (document.hidden) return;
    const seconds = this.attempts ? Math.min(2 ** (this.attempts - 1), MAX_WAIT_S) : 0;
    this.attempts++;
    // Spread out, so that many pages do not come back at once.
    this.retry = setTimeout(() => this.connect(), seconds * 1000 * (1 - 0.2 * Math.random()));
  }

  /** The network is back, or the page is shown. */
  private wake(): void {
    if (this.state.value === "offline" && !this.socket) this.connect();
    else if (this.state.value === "online" && !this.serverUp.value) this.say({ t: "connect" });
  }

  private say(message: object): void {
    this.socket?.send(JSON.stringify(message));
  }

  private async text(socket: WebSocket, message: HostMessage): Promise<void> {
    switch (message.t) {
      case "challenge":
        return this.challenge(socket, message);
      case "in": {
        clearTimeout(this.deadline);
        this.credential = undefined;
        this.busy.value = false;
        this.error.value = "";
        const host = { name: message.name, user: message.user };
        localStorage.setItem(LAST_HOST, this.hostId);
        localStorage.setItem(`${LAST_HOST}.${this.hostId}`, JSON.stringify(host));
        this.host.value = host;
        this.onlineSince = Date.now();
        this.state.value = "online";
        // The host serves a newer page than this one: once for each.
        if (message.version !== this.version && sessionStorage.getItem(RELOADED) !== message.version) {
          sessionStorage.setItem(RELOADED, message.version);
          location.reload();
        }
        return;
      }
      case "out":
        return this.refused(message.reason, message.wait_s ?? 0);
      case "server":
        this.endStream();
        this.serverUp.value = message.up;
        if (message.up) this.greet(socket);
        return;
      case "start_failed":
        this.error.value = message.message;
    }
  }

  private async challenge(socket: WebSocket, challenge: Extract<HostMessage, { t: "challenge" }>): Promise<void> {
    const id = challenge.host_id;
    this.passwordOffered.value = challenge.password;
    const last = localStorage.getItem(LAST_HOST);
    if (last && last !== id) {
      // Nothing is signed for a host that the person has not accepted.
      this.otherId = id;
      this.drop();
      this.state.value = "other-host";
      return;
    }
    this.hostId = id;
    let key: LoginKey | undefined = await loadKey(id);
    let credential: Credential | undefined;
    if (!key && this.credential) {
      credential = this.credential;
      key = await createKey(id);
    }
    // Replaced while the key store was busy.
    if (socket !== this.socket) return;
    if (!key) {
      // Nothing to send: the host would only time this connection out.
      this.drop();
      this.state.value = "login";
      return;
    }
    const message = await answer(key, challenge, credential);
    if (socket === this.socket) this.say(message);
  }

  private async refused(reason: Extract<HostMessage, { t: "out" }>["reason"], seconds: number): Promise<void> {
    this.drop();
    // Either the host no longer knows the key, or never took it.
    const forgotten = forgetKey(this.hostId);
    if (reason === "key") {
      await forgotten;
      // A link or a password that was not needed until now.
      if (this.credential) this.connect();
      else this.state.value = "login";
      return;
    }
    this.credential = undefined;
    this.error.value = refusal(reason, seconds);
    this.busy.value = reason === "wait";
    if (reason === "wait") this.waited = setTimeout(() => (this.busy.value = false), seconds * 1000);
    this.state.value = "login";
  }

  private greet(socket: WebSocket): void {
    const client = new FooClient((bytes) => socket.send(bytes as Uint8Array<ArrayBuffer>), this.events);
    this.stream = client;
    const hello = create(HelloSchema, { minVersion: 1, maxVersion: 2, clientId: "foo-web", compression: true });
    client.request({ case: "hello", value: hello }).then(
      () => {
        if (this.stream === client && client.version) this.client.value = client;
      },
      // The stream ended first.
      () => {},
    );
  }

  private bytes(bytes: Uint8Array): void {
    try {
      this.stream?.receive(bytes);
    } catch (e) {
      console.error(e);
      this.lost();
    }
  }

  private endStream(): void {
    this.stream?.close();
    this.stream = undefined;
    this.client.value = undefined;
  }
}
