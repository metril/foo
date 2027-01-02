// The one connection to `foo web`: logging in, staying connected, and a client
// for each stream to `foo server`. Nothing here polls: it waits for events, and
// for one deadline at a time.
import { create } from "@bufbuild/protobuf";
import { effect, signal, untracked } from "@preact/signals";
import { HelloSchema, ListSchema } from "../gen/foo_pb.ts";
import { type ClientEvents, FooClient } from "../wire/client.ts";
import { createKey, forgetKey, loadKey, type LoginKey, StorageError } from "./keys.ts";
import { answer, type Credential, type HostMessage, hostMessage, refusal } from "./login.ts";

/** "blocked" is final: the browser lets the page keep nothing. */
export type LinkState = "connecting" | "login" | "other-host" | "online" | "offline" | "blocked";

export interface HostName {
  name: string;
  user: string;
  /** The user name the login form is saved under; see `loginName`. */
  login?: string;
}

/**
 * The login form's user name: a password manager keeps it apart from the one at
 * a prompt, which has the same origin. It is never sent.
 */
export const loginName = (host: HostName | undefined) =>
  host ? (host.login ?? `${host.user}@${host.name} (Foo login)`) : "Foo login";

/** From opening a socket until it is logged in. The host allows 10 s. */
const LOGIN_MS = 15_000;
const MAX_WAIT_S = 30;
/** A connection that lasted this long is retried from the beginning. */
const SETTLED_MS = 5_000;
/** The host's close when too many pages are logged in: nothing was used up. */
const FULL = 1013;
/** Hidden this long, a connection may have died unnoticed (sleep, a network change). */
const AWAY_MS = 30_000;
/** An attempt older than this is replaced when there is reason to doubt it. */
const SLOW_MS = 3_000;
/** For the host to say anything once asked. */
const ANSWER_MS = 5_000;

const INTERRUPTED = "The connection was interrupted. Try again.";
const TOO_MANY = "This host has too many pages open. Close one and try again.";
const NOT_TOLD =
  "Logged out here. The host was not reached, so it still lists this browser. " +
  "To remove it there, run `foo web logout` to find its ID, then `foo web logout ID`.";

/** The ID of the host last logged in to at this address. */
const LAST_HOST = "foo.host";
const RELOADED = "foo.reloaded";

/** Runs `use` on the browser's storage, which may refuse at any step. */
function storage<T>(use: () => T): T {
  try {
    return use();
  } catch (cause) {
    throw new StorageError("storage", { cause });
  }
}
const read = (key: string) => storage(() => localStorage.getItem(key));
const write = (key: string, value: string) => storage(() => localStorage.setItem(key, value));

function remembered(id: string): HostName | undefined {
  const saved = read(`${LAST_HOST}.${id}`);
  try {
    return saved ? (JSON.parse(saved) as HostName) : undefined;
  } catch {
    // Spoilt: the next login writes it again.
    return undefined;
  }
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
  /** The server and this page share no protocol version. */
  readonly outdated = signal(false);
  /** A password field is open, which a reload would close under the person's hands. */
  readonly typing = signal(false);
  /** The version of a host that serves another page than this one. */
  private readonly newer = signal("");

  private socket?: WebSocket;
  /** The client of the current stream, greeted or not. */
  private stream?: FooClient;
  /** A link's code or a typed password, until the host has answered it. */
  private credential?: Credential;
  /** Called for the other pages of this browser: logged out, or in with a link or a password. */
  tell: (what: "logout" | "login") => void = () => {};
  /** The host that answers. */
  hostId = "";
  /** The ID of the key last sent to it. */
  private keyId = "";
  /** The ID of the host that answered in place of the remembered one. */
  private otherId = "";
  private retry?: ReturnType<typeof setTimeout>;
  private deadline?: ReturnType<typeof setTimeout>;
  /** Until a password may be tried again; it outlasts the connection. */
  private waited?: ReturnType<typeof setTimeout>;
  /** For an answer to what was asked of a doubted connection. */
  private probe?: ReturnType<typeof setTimeout>;
  private attempts = 0;
  private openedAt = 0;
  private hiddenAt?: number;
  private onlineSince?: number;

  constructor(
    private readonly events: ClientEvents = {},
    private readonly version: string = __VERSION__,
  ) {
    effect(() => {
      const newer = this.newer.value;
      // Out of reach of the host, the reload would only lose the page.
      if (newer && !this.typing.value && this.state.value === "online") untracked(() => this.reload(newer));
    });
  }

  start(): void {
    this.takeCode();
    if (document.hidden) this.hiddenAt = Date.now();
    try {
      const last = read(LAST_HOST);
      if (last) this.host.value = remembered(last);
    } catch {
      return this.blocked();
    }
    addEventListener("online", () => this.wake(true));
    addEventListener("hashchange", () => {
      // A link opened where the page already is.
      if (this.takeCode() && (this.state.value === "login" || this.state.value === "offline")) this.connect();
    });
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) {
        this.hiddenAt = Date.now();
        clearTimeout(this.retry);
      } else {
        this.wake(this.hiddenAt !== undefined && Date.now() - this.hiddenAt >= AWAY_MS);
      }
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
    try {
      write(LAST_HOST, this.otherId);
      this.host.value = remembered(this.otherId);
    } catch {
      return this.blocked();
    }
    this.state.value = "connecting";
    this.connect();
  }

  startServer(): void {
    this.error.value = "";
    this.say({ t: "start" });
  }

  /** Another page of this browser has logged in: its key is this one's too. */
  loggedIn(): void {
    if (this.state.value === "login") this.connect();
  }

  /** Another page of this browser has logged out, and told the host. */
  loggedOut(): void {
    if (this.state.value === "login" || this.state.value === "blocked") return;
    this.drop();
    this.credential = undefined;
    this.busy.value = false;
    this.toLogin("");
  }

  logout(): void {
    this.tell("logout");
    // Only a logged-in connection can be told.
    const told = this.onlineSince !== undefined && this.socket?.readyState === WebSocket.OPEN;
    if (told) this.say({ t: "logout" });
    this.drop();
    this.credential = undefined;
    this.busy.value = false;
    this.toLogin(told ? "" : NOT_TOLD);
    forgetKey(this.hostId, this.keyId).catch(() => this.blocked());
  }

  /** Reads `#code=` and takes it out of the address at once. */
  private takeCode(): boolean {
    const asked = new URLSearchParams(location.hash.slice(1));
    const code = asked.get("code");
    if (code === null) return false;
    // What says which pane or tab this window is for stays.
    asked.delete("code");
    const rest = asked.toString();
    history.replaceState(null, "", location.pathname + location.search + (rest && `#${rest}`));
    this.credential = { code };
    return true;
  }

  private connect(): void {
    this.drop();
    const socket = new WebSocket(`${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}/ws`);
    socket.binaryType = "arraybuffer";
    socket.onmessage = ({ data }) => {
      this.answered();
      void this.heard(socket, data as string | ArrayBuffer);
    };
    socket.onclose = ({ code }) => this.lost(code);
    this.socket = socket;
    this.openedAt = Date.now();
    this.deadline = setTimeout(() => this.lost(), LOGIN_MS);
  }

  /** Ends the connection and whatever waits for it, without a retry. */
  private drop(): void {
    clearTimeout(this.retry);
    clearTimeout(this.deadline);
    this.answered();
    if (this.socket) {
      this.socket.onmessage = this.socket.onclose = null;
      this.socket.close();
      this.socket = undefined;
    }
    this.onlineSince = undefined;
    this.endStream();
    this.serverUp.value = false;
    this.outdated.value = false;
  }

  private lost(code?: number): void {
    if (this.onlineSince !== undefined && Date.now() - this.onlineSince >= SETTLED_MS) this.attempts = 0;
    this.drop();
    // A password is not kept to be tried again on its own.
    if (this.dropPassword()) return this.toLogin(code === FULL ? TOO_MANY : INTERRUPTED);
    this.state.value = "offline";
    // A hidden page waits until it is shown.
    if (document.hidden) return;
    const seconds = this.attempts ? Math.min(2 ** (this.attempts - 1), MAX_WAIT_S) : 0;
    this.attempts++;
    // Spread out, so that many pages do not come back at once.
    this.retry = setTimeout(() => this.connect(), seconds * 1000 * (1 - 0.2 * Math.random()));
  }

  /** Whether there was a typed password to drop. */
  private dropPassword(): boolean {
    if (this.credential?.password === undefined) return false;
    this.credential = undefined;
    this.busy.value = false;
    return true;
  }

  private toLogin(why: string): void {
    this.error.value = why;
    this.state.value = "login";
  }

  /** Loads the host's page, once for each of its versions. */
  private reload(version: string): void {
    try {
      if (storage(() => sessionStorage.getItem(RELOADED)) === version) return;
      storage(() => sessionStorage.setItem(RELOADED, version));
    } catch {
      return this.blocked();
    }
    location.reload();
  }

  private blocked(): void {
    this.drop();
    this.dropPassword();
    this.state.value = "blocked";
  }

  /** The network is back, or the page is shown; `doubt` if the connection may be dead. */
  private wake(doubt: boolean): void {
    if (!this.socket) {
      if (this.state.value === "offline") this.connect();
    } else if (this.onlineSince === undefined) {
      if (!doubt || Date.now() - this.openedAt <= SLOW_MS) return;
      // A password is not sent again unless the person does it.
      if (!this.dropPassword()) return this.connect();
      this.drop();
      this.toLogin(INTERRUPTED);
    } else if (doubt) {
      this.check();
    } else if (!this.serverUp.value) {
      this.say({ t: "connect" });
    }
  }

  /** Asks for something, and reconnects if nothing at all comes back. */
  private check(): void {
    if (this.probe !== undefined) return;
    // With no server there is nothing to ask: a new connection looks for one.
    if (!this.stream) {
      this.state.value = "offline";
      return this.connect();
    }
    this.stream.request({ case: "list", value: create(ListSchema) }).catch(() => {});
    this.probe = setTimeout(() => {
      this.attempts = 0;
      this.lost();
    }, ANSWER_MS);
  }

  private answered(): void {
    clearTimeout(this.probe);
    this.probe = undefined;
  }

  private say(message: object): void {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(message));
  }

  /** Everything the host sends: nothing that goes wrong with it goes unhandled. */
  private async heard(socket: WebSocket, data: string | ArrayBuffer): Promise<void> {
    try {
      // Bytes are taken before this returns, in the order they came.
      if (typeof data !== "string") return this.stream?.receive(new Uint8Array(data));
      const message = hostMessage(data);
      if (message) await this.text(socket, message);
    } catch (e) {
      if (e instanceof StorageError) return this.blocked();
      console.error(e);
      if (socket === this.socket) this.lost();
    }
  }

  private async text(socket: WebSocket, message: HostMessage): Promise<void> {
    switch (message.t) {
      case "challenge":
        return this.challenge(socket, message);
      case "in": {
        clearTimeout(this.deadline);
        const { name, user } = message;
        // Kept as first saved: by the form, before this host had a name here.
        const unnamed = this.credential?.password !== undefined && !this.host.value;
        const login = remembered(this.hostId)?.login ?? loginName(unnamed ? undefined : { name, user });
        if (this.credential) this.tell("login");
        this.credential = undefined;
        this.busy.value = false;
        this.error.value = "";
        const host = { name, user, login };
        // Before the state: a reload still put off is for what is served now.
        this.newer.value = message.version === this.version ? "" : message.version;
        write(LAST_HOST, this.hostId);
        write(`${LAST_HOST}.${this.hostId}`, JSON.stringify(host));
        this.host.value = host;
        this.onlineSince = Date.now();
        this.state.value = "online";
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
    const last = read(LAST_HOST);
    if (last && last !== id) {
      // A password was typed for the remembered host, not this one.
      this.dropPassword();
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
    if (socket !== this.socket) return;
    this.keyId = key.id;
    this.say(message);
  }

  private async refused(reason: Extract<HostMessage, { t: "out" }>["reason"], seconds: number): Promise<void> {
    this.drop();
    if (reason !== "key") {
      this.credential = undefined;
      this.error.value = refusal(reason, seconds);
      this.busy.value = reason === "wait";
      if (reason === "wait") this.waited = setTimeout(() => (this.busy.value = false), seconds * 1000);
      this.state.value = "login";
    }
    // Either the host no longer knows the key, or never took it.
    await forgetKey(this.hostId, this.keyId);
    if (reason !== "key") return;
    // A link or a password that was not needed until now.
    if (this.credential) this.connect();
    else this.state.value = "login";
  }

  private greet(socket: WebSocket): void {
    const client = new FooClient((bytes) => socket.send(bytes as Uint8Array<ArrayBuffer>), this.events);
    this.stream = client;
    const hello = create(HelloSchema, { minVersion: 1, maxVersion: 3, clientId: "foo-web", compression: true });
    client.request({ case: "hello", value: hello }).then(
      () => {
        if (this.stream !== client) return;
        // Version 0: none in common, and the server closes.
        this.outdated.value = !client.version;
        if (client.version) this.client.value = client;
      },
      // The stream ended first.
      () => {},
    );
  }

  private endStream(): void {
    this.stream?.close();
    this.stream = undefined;
    this.client.value = undefined;
  }
}
