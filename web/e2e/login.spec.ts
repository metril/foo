// Logging in: links, passwords, logging out, and who is refused.
import { createServer } from "node:http";
import { type AddressInfo, createServer as createTcpServer, type Socket } from "node:net";
import { networkInterfaces } from "node:os";
import type { Page } from "@playwright/test";
import { expect, type Faults, type Host, logIn, shell, Term, test, watch } from "./fixture.ts";

const loginCard = (page: Page) => page.getByText("foo web link");

/** An address of this machine that is not loopback. */
const outside = () =>
  Object.values(networkInterfaces())
    .flat()
    .find((i) => i!.family === "IPv4" && !i!.internal)!.address;

/** `form.submit()`, which skips the handler. Firefox throws for a `dialog` form
 * with no dialog around it; either way it goes nowhere. */
const submit = (selector: string) => {
  try {
    document.querySelector<HTMLFormElement>(selector)!.submit();
  } catch {
    // Firefox.
  }
};

/** A page of another origin, with `body`. */
async function elsewhere(faults: Faults, body: string, address = "127.0.0.1"): Promise<{ url: string; close(): void }> {
  const server = createServer((_, response) => response.setHeader("content-type", "text/html").end(body));
  await new Promise<void>((done) => server.listen(0, address, done));
  const host = `${address}:${(server.address() as AddressInfo).port}`;
  faults.hosts.add(host);
  return { url: `http://${host}/`, close: () => void server.close() };
}

async function passwordLogin(page: Page, password: string): Promise<void> {
  await page.getByLabel("Password").fill(password);
  await page.keyboard.press("Enter");
}

async function withPassword(host: Host, faults: Faults): Promise<string> {
  await host.run(["web", "passwd", "--stdin"], "correct horse battery\n");
  const url = new URL(await host.web());
  faults.hosts.add(url.host);
  return url.origin;
}

test("a link logs in, and the login outlasts a reload", async ({ page, host, faults }) => {
  const url = await host.web();
  await logIn(page, faults, url);
  await expect(page).toHaveURL(new URL(url).origin + "/");
  await page.reload();
  await expect(page.locator(".sidebar")).toBeVisible();
  await expect(loginCard(page)).toHaveCount(0);
});

test("a link works once", async ({ page, browser, host, faults }) => {
  const url = await host.web();
  await logIn(page, faults, url);
  const other = await browser.newContext();
  await watch(other, faults);
  const second = await other.newPage();
  await second.goto(url);
  await expect(second.getByRole("alert")).toHaveText("That link was already used or has expired.");
  await expect(second.locator(".sidebar")).toHaveCount(0);
  await other.close();
});

test("logging out from the command line ends an open page", async ({ page, host, faults }) => {
  await logIn(page, faults, await host.web());
  await host.run(["web", "logout", "--all"]);
  await expect(loginCard(page)).toBeVisible();
  await page.reload();
  await expect(loginCard(page)).toBeVisible();
});

test("logging out from the page forgets the key", async ({ page, host, faults }) => {
  await logIn(page, faults, await host.web());
  await page.locator(".sidebar .host").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Log out" }).click();
  await expect(loginCard(page)).toBeVisible();
  await page.reload();
  await expect(loginCard(page)).toBeVisible();
});

test("logging out with the host out of reach forgets the key", async ({ page, host, faults }) => {
  await logIn(page, faults, await host.web());
  await host.run(["web", "stop"]);
  // Takes connections and never answers, so that the page stays connecting.
  const deaf = createTcpServer();
  const held: Socket[] = [];
  const connected = new Promise<void>((done) => deaf.on("connection", (socket) => (held.push(socket), done())));
  await new Promise<void>((done) => deaf.listen(Number(host.port), "127.0.0.1", done));
  await connected;
  await page.locator(".sidebar .host").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Log out" }).click();
  await expect(page.getByRole("alert")).toContainText("The host was not reached");
  held.forEach((socket) => socket.destroy());
  await new Promise((done) => deaf.close(done));
  await host.web();
  await page.reload();
  await expect(loginCard(page)).toBeVisible();
  await expect(page.locator(".sidebar")).toHaveCount(0);
  // Firefox reports the attempt that logging out gave up.
  faults.errors = faults.errors.filter((e) => !e.includes("was interrupted while the page was loading"));
});

test("a password logs in, and a wrong one says so", async ({ page, host, faults }) => {
  await page.goto(await withPassword(host, faults));
  await passwordLogin(page, "not it at all");
  await expect(page.getByRole("alert")).toHaveText("Wrong password.");
  await passwordLogin(page, "correct horse battery");
  await expect(page.locator(".sidebar")).toBeVisible();
});

test("the password form never navigates", async ({ page, host, faults }) => {
  await page.goto(await withPassword(host, faults));
  await expect(page.getByLabel("Password")).toBeVisible();
  let navigations = 0;
  page.on("framenavigated", () => navigations++);
  await page.evaluate(submit, "form");
  await passwordLogin(page, "correct horse battery");
  await expect(page.locator(".sidebar")).toBeVisible();
  expect(navigations).toBe(0);
});

test("another page cannot frame it", async ({ page, host, faults }) => {
  const url = new URL(await host.web()).origin;
  faults.hosts.add(new URL(url).host);
  const other = await elsewhere(faults, `<iframe src="${url}/"></iframe>`);
  const asked: string[] = [];
  page.on("request", (request) => asked.push(request.url()));
  // Loaded once the frame has loaded or been refused, its scripts with it.
  await page.goto(other.url);
  expect(asked).toContain(`${url}/`);
  expect(asked.filter((a) => a.endsWith(".js"))).toEqual([]);
  // The browser may report the refusal, which is what was wanted.
  faults.errors = faults.errors.filter((e) => !e.includes("frame-ancestors"));
  other.close();
});

test("a login is good for its own origin only", async ({ page, host, faults }) => {
  const url = await host.web();
  await logIn(page, faults, url);
  // The same host under another name has no key, and is not logged in.
  const named = new URL(url).origin.replace("127.0.0.1", "localhost");
  faults.hosts.add(new URL(named).host);
  await page.goto(named);
  await expect(loginCard(page)).toBeVisible();
  // A page from elsewhere gets no challenge to answer. (One on another port of
  // this host does, so that tunnels work, but has no key: a key is per origin.)
  const other = await elsewhere(faults, "<p>other</p>", outside());
  await page.goto(other.url);
  const heard = await page.evaluate(
    (address) =>
      new Promise<string[]>((done) => {
        const socket = new WebSocket(address);
        const heard: string[] = [];
        socket.onmessage = ({ data }) => heard.push(String(data));
        socket.onclose = () => done(heard);
      }),
    `ws://${new URL(url).host}/ws`,
  );
  expect(heard).toEqual([]);
  other.close();
});

test("plain http on a name that is not this host, where insecure is set", async ({ page, host, faults }) => {
  const address = outside();
  host.config(address, "insecure = true\n");
  const url = await host.web();
  expect(new URL(url).hostname).toBe(address);
  await host.session();
  await logIn(page, faults, url);
  // The browser gives such a page no crypto.subtle: noble signs.
  expect(await page.evaluate(() => [isSecureContext, typeof crypto.subtle])).toEqual([false, "undefined"]);
  const term = new Term(page);
  await term.ready();
  await term.enter("echo in$((1+1))");
  await term.shows(/^in2$/m);
  await term.reload();
  await term.shows(/^in2$/m);
});

test("foo web stopped and started again", async ({ page, host, faults }) => {
  const term = await shell(host, page, faults);
  await term.enter("echo before$((1+1))");
  await term.shows(/^before2$/m);
  await host.run(["web", "stop"]);
  await expect(page.locator(".sidebar.lost")).toContainText("Reconnecting…");
  await host.web();
  await term.ready();
  await expect(page.locator(".sidebar:not(.lost)")).toBeVisible();
  await term.enter("echo after$((1+1))");
  await term.shows(/^before2$[^]*^after2$/m);
});
