// Each test's own `foo`: its directories, a port the system chose, and its
// server. The browser context is Playwright's, one for each test.
import { execFile, spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, userInfo } from "node:os";
import { join } from "node:path";
import { create, type MessageInitShape } from "@bufbuild/protobuf";
import { type BrowserContext, expect, type Page, test as base, type WebSocket } from "@playwright/test";
import { type ClientMessage, CreateSchema, HelloSchema, KillSchema, MoveSessionSchema, PlaceSchema, RenameSchema, type ServerMessage } from "../src/gen/foo_pb.ts";
import { FooClient } from "../src/wire/client.ts";
import { Recorder } from "./record.ts";

const FOO = join(import.meta.dirname, "../../build/dist/foo");

/** The password the container's user has, for sudo and ssh. */
export const PASSWORD = process.env.E2E_PASSWORD!;
export const USER = userInfo().username;
/** What the password field gives as the user name. */
export const WHO = `${USER}@${hostname()}`;

type Target = NonNullable<MessageInitShape<typeof CreateSchema>["target"]>;

/**
 * WebKit drops a navigation now and then on a busy machine, as the
 * Cross-Origin-Opener-Policy header makes it change processes: `GET /` is
 * answered, and nothing more is asked for. A second asking has always worked.
 * If `load` is so dropped, `again` is done, once; anything else fails as it
 * would. Only the recorder, which WebKit's tests have, can tell.
 */
async function loaded(url: string, load: () => Promise<unknown>, again: () => Promise<unknown>): Promise<boolean> {
  const { host, pathname } = new URL(url);
  const record = Recorder.at.get(host);
  const watch = record?.watch();
  if (!record || !watch) {
    await load();
    return false;
  }
  try {
    const first = load();
    // Left behind by the second asking, it fails.
    first.catch(() => {});
    if (await Promise.race([first.then(() => false), watch.dropped.then(() => true)])) {
      console.log(`WebKit dropped the navigation to ${pathname}: asked once more (${test.info().title})`);
      watch.stop();
      record.again++;
      await again();
      return true;
    }
    return false;
  } finally {
    watch.stop();
  }
}

/** The same address over again, in the same tab. */
async function anew(page: Page, url: string, options?: Load): Promise<void> {
  // First away, as the address with only another `#` would load nothing.
  await page.goto("about:blank");
  await page.goto(url, options);
}

type Load = Parameters<Page["goto"]>[1];

/** `page.goto`; true if it had to be asked twice. */
export function visit(page: Page, url: string, options?: Load): Promise<boolean> {
  return loaded(url, () => page.goto(url, options), () => anew(page, url, options));
}

/** `page.reload`. */
export function reload(page: Page): Promise<boolean> {
  const url = page.url();
  return loaded(url, () => page.reload(), () => anew(page, url));
}

/** The window that `act` has the page open, loaded. */
export async function popup(page: Page, act: () => Promise<unknown>): Promise<Page> {
  // The address, which a window that never loaded does not tell.
  await page.evaluate(() => {
    const { open } = window;
    window.open = (url, ...rest) => {
      window.open = open;
      (window as unknown as { asked?: string }).asked = String(url);
      return open.call(window, url, ...rest);
    };
  });
  const record = Recorder.at.get(new URL(page.url()).host);
  const watch = record?.watch();
  const [own] = await Promise.all([page.waitForEvent("popup"), act()]);
  if (!record || !watch) return own;
  const url = new URL(await page.evaluate(() => (window as unknown as { asked: string }).asked), page.url()).href;
  const first = own.waitForURL(url);
  first.catch(() => {});
  if (await Promise.race([first.then(() => false), watch.dropped.then(() => true)])) {
    console.log(`WebKit dropped a window's first load: asked once more (${test.info().title})`);
    watch.stop();
    record.again++;
    await anew(own, url);
  }
  watch.stop();
  return own;
}

export class Host {
  readonly dir = mkdtempSync("/tmp/f-");
  /** The address `foo web` was first given, kept for its restarts. */
  port = "0";
  /** In front of `foo web`, for the tests whose failures it has to explain. */
  record?: Recorder;
  private readonly env: Record<string, string>;

  constructor() {
    const path = (name: string) => join(this.dir, name);
    for (const name of ["home", "run", "state", "config"]) mkdirSync(path(name));
    chmodSync(path("run"), 0o700);
    writeFileSync(path("home/.bashrc"), "PS1='$ '\nHISTCONTROL=\n");
    writeFileSync(path("home/.bash_profile"), ". ~/.bashrc\n");
    writeFileSync(path("home/.zshrc"), "PROMPT='%% '\n");
    this.env = {
      PATH: "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
      LANG: "C.UTF-8",
      SHELL: "/bin/bash",
      USER,
      HOME: path("home"),
      FOO_RUNTIME_DIR: path("run"),
      FOO_STATE_DIR: path("state"),
      FOO_CONFIG_DIR: path("config"),
    };
    this.config();
  }

  /** The `[web]` section; `listen` keeps the port from the last start. */
  config(address = "127.0.0.1", more = ""): void {
    this.address = address;
    this.more = more;
    writeFileSync(join(this.dir, "config/config.toml"), `[web]\nlisten = "${address}:${this.port}"\n${more}`);
  }
  private address = "";
  private more = "";

  run(args: string[], input = ""): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = execFile(FOO, args, { env: this.env, cwd: this.env.HOME, timeout: 30_000 }, (error, stdout, stderr) => {
        if (error) reject(new Error(`foo ${args.join(" ")}: ${stderr || error.message}`));
        else resolve(stdout);
      });
      // A command that reads nothing may be gone before the pipe is closed.
      child.stdin!.on("error", () => {});
      child.stdin!.end(input);
    });
  }

  async json<T>(...args: string[]): Promise<T> {
    return JSON.parse(await this.run([...args, "--json"])) as T;
  }

  /** Starts `foo web` and returns a link that logs in. */
  async web(): Promise<string> {
    const { url } = await this.json<{ url: string }>("web", "start");
    this.port = new URL(url).port;
    this.config(this.address, this.more);
    return this.record?.front(url) ?? url;
  }

  async link(): Promise<string> {
    const { url } = await this.json<{ url: string }>("web", "link");
    return this.record?.front(url) ?? url;
  }

  /** A session, starting the server for the first one. */
  async session(...args: string[]): Promise<number> {
    return (await this.json<{ pane: number }>("new", ...args)).pane;
  }

  /** One request by a client of its own, for what the CLI cannot ask. */
  private async ask(body: ClientMessage["body"]): Promise<ServerMessage["body"]> {
    const child = spawn(FOO, ["connect"], { env: this.env, stdio: ["pipe", "pipe", "inherit"] });
    const client = new FooClient((bytes) => child.stdin.write(bytes), {});
    let greeted = false;
    child.stdout.on("data", (bytes: Buffer) => {
      // The server says nothing unasked before the greeting.
      if (greeted) return client.receive(new Uint8Array(bytes));
      greeted = true;
      const hello = create(HelloSchema, { minVersion: 3, maxVersion: 3, clientId: "e2e" });
      void client.request({ case: "hello", value: hello }).then(() => start());
      client.receive(new Uint8Array(bytes.subarray("FOO1\n".length)));
    });
    let start = () => {};
    await new Promise<void>((resolve) => (start = resolve));
    const reply = await client.request(body);
    child.kill();
    return reply;
  }

  /** Ends the pane's program, as another client may. */
  async kill(pane: number): Promise<void> {
    await this.ask({ case: "kill", value: create(KillSchema, { pane }) });
  }

  /** A new pane where `target` says. */
  async place(target: Target): Promise<number> {
    const reply = await this.ask({ case: "create", value: create(CreateSchema, { target }) });
    if (reply.case !== "createReply") throw new Error(`not created: ${reply.case}`);
    return reply.value.pane;
  }

  async move(pane: number, target: Target): Promise<void> {
    const reply = await this.ask({ case: "place", value: create(PlaceSchema, { what: { case: "pane", value: pane }, target }) });
    if (reply.case !== "done") throw new Error(`not moved: ${reply.case}`);
  }

  /** Moves a session in the list, as another client would. */
  async order(session: number, index: number): Promise<void> {
    const reply = await this.ask({ case: "moveSession", value: create(MoveSessionSchema, { session, index }) });
    if (reply.case !== "done") throw new Error(`not moved: ${reply.case}`);
  }

  async rename(session: number, name: string): Promise<void> {
    const reply = await this.ask({ case: "rename", value: create(RenameSchema, { what: { case: "session", value: session }, name }) });
    if (reply.case !== "done") throw new Error(`not renamed: ${reply.case}`);
  }

  /** Ends `foo web` or the server at once, as a crash would. */
  async crash(what: "web" | "server"): Promise<void> {
    const { pid } = await this.json<{ pid: number }>(what, "status");
    process.kill(pid, "SIGKILL");
  }

  file(name: string): string {
    return join(this.dir, "home", name);
  }

  write(name: string, text: string): void {
    writeFileSync(this.file(name), text);
  }

  read(name: string): string {
    return readFileSync(this.file(name), "utf8");
  }

  async remove(): Promise<void> {
    const ignore = () => undefined;
    const ls = await this.json<{ panes: { pane: number }[] }>("ls").catch(ignore);
    for (const { pane } of ls?.panes ?? []) await this.run(["kill", String(pane)]).catch(ignore);
    await this.run(["web", "stop"]).catch(ignore);
    await this.run(["server", "stop"]).catch(ignore);
    rmSync(this.dir, { recursive: true, force: true });
  }
}

/** What a page and its context did that it never should. */
export interface Faults {
  /** CSP violations and errors nobody caught. */
  errors: string[];
  /** Requests and sockets to anywhere but the page's own host. */
  away: string[];
  /** The hosts that are this test's own. */
  hosts: Set<string>;
  /** The test ends `foo web` under the page, on purpose. */
  endsWeb?: boolean;
}

/** What WebKit says of a load it dropped, as it is left for the second. */
export const DROPPED = "Failed to load resource: Connection terminated unexpectedly";

/** What Firefox says of a socket that the end of `foo web` cut. */
const CUT = /The connection to ws:\/\/\S+\/ws was interrupted while the page was loading\./;

export async function watch(context: BrowserContext, faults: Faults): Promise<void> {
  // xterm.js draws with elements without WebGL, so the screen can be read.
  await context.addInitScript(() => {
    const get = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, type: string, ...rest: unknown[]) {
      return type === "webgl2" && !sessionStorage.getItem("test.webgl") ? null : Reflect.apply(get, this, [type, ...rest]);
    } as typeof get;
    addEventListener("securitypolicyviolation", (e) => console.error(`CSP: ${e.violatedDirective} ${e.blockedURI}`));
  });
  const seen = (url: string) => {
    const { host, protocol } = new URL(url);
    if (protocol !== "data:" && protocol !== "about:" && !faults.hosts.has(host)) faults.away.push(url);
  };
  context.on("request", (request) => seen(request.url()));
  const page = (page: Page) => {
    page.on("websocket", (socket) => seen(socket.url()));
    page.on("pageerror", (error) => faults.errors.push(String(error)));
    page.on("console", (message) => {
      // The browser's own report of a socket that found nobody.
      const refused = /ERR_CONNECTION_REFUSED|can.t establish a connection|Could not connect|WebSocket connection to .* failed/i;
      // Over plain http the browser drops this header, and says so.
      const ignored = /Cross-Origin-Opener-Policy header has been ignored/;
      const text = message.text();
      if (message.type() === "error" && !refused.test(text) && !ignored.test(text)) faults.errors.push(text);
    });
  };
  context.on("page", page);
  context.pages().forEach(page);
}

export const test = base.extend<{ host: Host; faults: Faults }>({
  host: async ({}, use, testInfo) => {
    const host = new Host();
    // A page has hung in WebKit loading, with no telling what was asked.
    if (testInfo.project.name === "webkit") host.record = await Recorder.listen();
    await use(host);
    if (host.record && testInfo.status !== testInfo.expectedStatus) {
      const path = testInfo.outputPath("foo-web.txt");
      writeFileSync(path, host.record.report());
      await testInfo.attach("foo-web", { path, contentType: "text/plain" });
    }
    await host.remove();
    host.record?.close();
  },
  faults: [
    async ({ context, host }, use) => {
      const faults: Faults = { errors: [], away: [], hosts: new Set() };
      await watch(context, faults);
      await use(faults);
      const errors = faults.endsWeb ? faults.errors.filter((e) => !CUT.test(e)) : faults.errors;
      // One for each navigation asked again, and no more.
      for (let i = host.record?.again ?? 0; i && errors.includes(DROPPED); i--) errors.splice(errors.indexOf(DROPPED), 1);
      expect(errors, "CSP violations and errors").toEqual([]);
      expect(faults.away, "requests that left the host").toEqual([]);
    },
    { auto: true },
  ],
});
export { expect };

/** The WebSocket frames of a page, from now on. */
export class Wire {
  up: (string | Buffer)[] = [];
  down: (string | Buffer)[] = [];

  constructor(page: Page) {
    page.on("websocket", (socket: WebSocket) => {
      socket.on("framesent", ({ payload }) => this.up.push(payload));
      socket.on("framereceived", ({ payload }) => this.down.push(payload));
    });
  }

  get frames(): number {
    return this.up.length + this.down.length;
  }

  /** Until nothing has crossed for `ms`: time is what says a page is quiet. */
  async quiet(ms = 1000): Promise<void> {
    let frames = -1;
    await expect
      .poll(() => frames === (frames = this.frames), { intervals: [ms], timeout: 30_000 })
      .toBe(true);
  }
}

/** The shown session's terminal on a page. */
export class Term {
  constructor(readonly page: Page) {}

  /** The rows on screen, without trailing spaces. */
  rows(): Promise<string[]> {
    return this.page.evaluate(() =>
      [...document.querySelectorAll(".slot:not([hidden]) .term .xterm-rows > div")].map((row) => (row.textContent ?? "").replaceAll("\u00a0", " ").trimEnd()),
    );
  }

  async text(): Promise<string> {
    return (await this.rows()).join("\n").trimEnd();
  }

  /** Rows as drawn: each run of text with its colours. */
  look(): Promise<string[]> {
    return this.page.evaluate(() =>
      [...document.querySelectorAll(".slot:not([hidden]) .term .xterm-rows > div")].map((row) =>
        [...row.children]
          .map((span) => {
            const { color, backgroundColor, fontWeight } = getComputedStyle(span);
            const text = (span.textContent ?? "").replaceAll("\u00a0", " ");
            return text.trim() || backgroundColor !== "rgba(0, 0, 0, 0)" ? `${text.trimEnd()}|${color}|${backgroundColor}|${fontWeight};` : "";
          })
          .join(""),
      ),
    );
  }

  async shows(pattern: string | RegExp): Promise<void> {
    await expect.poll(() => this.text()).toMatch(pattern);
  }

  async type(text: string): Promise<void> {
    await this.page.keyboard.type(text);
  }

  async enter(line: string): Promise<void> {
    await this.page.keyboard.type(line);
    await this.page.keyboard.press("Enter");
  }

  /** The screen is there and the terminal has the keyboard. */
  async ready(): Promise<void> {
    await expect(this.page.locator(".slot:not([hidden]) .term.live")).toBeVisible();
    await expect(this.page.locator(".slot:not([hidden]) .term textarea")).toBeFocused();
  }

  async reload(): Promise<void> {
    await reload(this.page);
    await this.ready();
  }
}

/** Logs `page` in by `url`, and remembers the host as the test's own. */
export async function logIn(page: Page, faults: Faults, url: string): Promise<void> {
  faults.hosts.add(new URL(url).host);
  await visit(page, url);
  await expect(page.locator(".sidebar")).toBeVisible();
}

/** `foo web` with one session, shown on `page`, its shell at the prompt. */
export async function shell(host: Host, page: Page, faults: Faults): Promise<Term> {
  await host.session();
  await logIn(page, faults, await host.web());
  const term = new Term(page);
  await term.ready();
  await term.shows(/^\$/m);
  return term;
}

/** As if the page were put behind another, which no headless browser does. */
export async function setHidden(page: Page, hidden: boolean): Promise<void> {
  await page.evaluate((hidden) => {
    Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
    document.dispatchEvent(new Event("visibilitychange"));
  }, hidden);
}
