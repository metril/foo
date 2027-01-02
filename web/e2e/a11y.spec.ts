// What a person who does not see, or does not point, needs of the page: names,
// the keyboard, contrast, one announcement, and the system's settings. Read
// from what the browser makes of the page, in both palettes.
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { expect, type Faults, type Host, logIn, popup, test, visit } from "./fixture.ts";

const FOO = join(import.meta.dirname, "../../build/dist/foo");

/** Sessions that need you, work and are done, one with two panes and two tabs. */
async function fill(host: Host, count = 4): Promise<number[]> {
  // Reported once `sleep` is in front: the host forgets what an agent said when a shell is.
  const report = (what: string) => ["--", "sh", "-c", `{ sleep 1; ${FOO} agent ${what}; } & exec sleep 600`];
  const made = [[], report("waiting 'Add the index now?'"), report("done"), report("working")];
  while (made.length < count) made.push([]);
  const ids: number[] = [];
  for (const args of made) ids.push((JSON.parse(await host.run(["new", "--json", ...args])) as { pane: number }).pane);
  await host.place({ to: { case: "beside", value: { pane: ids[0]! } } });
  await host.place({ to: { case: "session", value: ids[0]! } });
  await Promise.all(ids.map((id, i) => host.rename(id, i ? `build ${i}` : "api")));
  return ids;
}

const keys = async (page: Page, ...all: string[]) => {
  for (const key of all) await page.keyboard.press(key);
};

/** The main page, its panes live and the first terminal with the keyboard. */
async function open(page: Page, host: Host, faults: Faults, side = "left", count = 4): Promise<void> {
  await fill(host, count);
  await page.addInitScript((side) => localStorage.setItem("foo.list", JSON.stringify({ side })), side);
  await logIn(page, faults, await host.web());
  await ready(page);
}

async function ready(page: Page): Promise<void> {
  await expect(page.locator(".slot:not([hidden]) .term.live")).toHaveCount(2);
  await expect(page.locator(".pane.focused textarea")).toBeFocused();
}

/** What is there to press, type in or choose. */
const CONTROLS = [
  "button", "input", "textarea", "a[href]", "[tabindex]", "dialog", "nav", "section.pane",
  ..."button menuitem menuitemradio menu tree treeitem option listbox combobox separator dialog".split(" ").map((role) => `[role=${role}]`),
].join(",");

/** Every control that is shown has a name, as this browser works it out, and none a place of its own in the Tab order. */
async function named(page: Page, state: string): Promise<void> {
  const all = await page.locator(CONTROLS).filter({ visible: true }).all();
  expect(all.length, state).toBeGreaterThan(0);
  for (const control of all) {
    // Playwright's reading of the tree, which leaves out what is hidden from it.
    const what = await control.evaluate((el) => `${el.tagName}.${el.className} ${el.getAttribute("role") ?? ""}`);
    // The card is a pane's region; xterm.js has its own containers.
    await expect.soft(control, `${state}: ${what}`).toHaveAccessibleName(/\S/, { timeout: 2000 });
  }
  expect(await page.evaluate(() => [...document.querySelectorAll<HTMLElement>("[tabindex]")].filter((el) => el.tabIndex > 0).length), state).toBe(0);
}

/**
 * What is too faint, by the styles the browser computed: text under 4.5 to 1,
 * and drawings, marks and rings under 3 to 1. Colours are mixed as drawn.
 */
function faint(focused: boolean): string[] {
  type Colour = [number, number, number, number];
  const ink = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
  const colour = (css: string): Colour => {
    ink.clearRect(0, 0, 1, 1);
    ink.fillStyle = "#000";
    ink.fillStyle = css;
    ink.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = ink.getImageData(0, 0, 1, 1).data;
    return [r!, g!, b!, a! / 255];
  };
  const over = ([r, g, b, a]: Colour, [x, y, z]: Colour): Colour => [r * a + x * (1 - a), g * a + y * (1 - a), b * a + z * (1 - a), 1];
  const light = (c: Colour) => {
    const [r, g, b] = c.slice(0, 3).map((v) => (v! / 255 <= 0.04045 ? v! / 255 / 12.92 : ((v! / 255 + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const ratio = (a: Colour, b: Colour) => (Math.max(light(a), light(b)) + 0.05) / (Math.min(light(a), light(b)) + 0.05);
  /** What is behind `el`'s own content. */
  const ground = (el: Element | null): Colour => {
    if (!el) return colour(getComputedStyle(document.body).backgroundColor);
    const own = colour(getComputedStyle(el).backgroundColor);
    return own[3] === 1 ? own : over(own, ground(el.parentElement));
  };
  const opacity = (el: Element | null): number => (el ? Number(getComputedStyle(el).opacity) * opacity(el.parentElement) : 1);
  const what = (el: Element) => `${el.tagName.toLowerCase()}.${[...el.classList].join(".")} "${(el.getAttribute("aria-label") ?? el.textContent ?? "").slice(0, 30)}"`;
  const out: string[] = [];
  const need = (el: Element, kind: string, fg: Colour, bg: Colour, least: number) => {
    const got = ratio(over([fg[0], fg[1], fg[2], fg[3] * opacity(el)], bg), bg);
    if (got < least) out.push(`${kind} ${got.toFixed(2)} < ${least}: ${what(el)}`);
  };
  const shown = (el: Element) =>
    el.getClientRects().length > 0 && getComputedStyle(el).visibility === "visible" && !el.closest(".spoken, .sr, [hidden], :disabled");

  if (focused) {
    const el = document.activeElement!;
    // The terminal's is its pane's edge, which is looked at below.
    if (el === document.body || el.closest(".xterm")) return [];
    const style = getComputedStyle(el);
    const ringed = el.closest(".find, .filter") ?? el;
    const ring = getComputedStyle(ringed);
    if (ring.outlineStyle !== "none" && parseFloat(ring.outlineWidth) >= 1) {
      // Drawn inside, it lies on the element; else on what is around it.
      need(el, "ring", colour(ring.outlineColor), ground(parseFloat(ring.outlineOffset) < 0 ? ringed : ringed.parentElement), 3);
    } else if (el.matches(".sizer, .gap")) need(el, "handle", over(colour(style.backgroundColor), ground(el.parentElement)), ground(el.parentElement), 3);
    else out.push(`no focus indicator: ${what(el)}`);
    return out;
  }

  for (const el of document.body.querySelectorAll("*")) {
    if (el.closest(".xterm") || !shown(el)) continue;
    const style = getComputedStyle(el);
    if ([...el.childNodes].some((node) => node.nodeType === 3 && node.textContent!.trim())) need(el, "text", colour(style.color), ground(el), 4.5);
    if (el instanceof HTMLInputElement) {
      need(el, "typed", colour(style.color), ground(el), 4.5);
      if (el.placeholder && !el.value) need(el, "placeholder", colour(getComputedStyle(el, "::placeholder").color), ground(el), 4.5);
    }
    if (el.tagName === "svg") need(el, "drawing", colour(style.color), ground(el), 3);
    if (el.matches(".eye .dot")) need(el, "dot", colour(style.backgroundColor), ground(el.parentElement), 3);
    // Which row or tab is the one shown: an edge bar, against both its sides.
    if (el.matches("button.row[aria-current], button.act[aria-current], .tabs button[aria-current]")) {
      const [edge] = style.boxShadow.match(/(rgba?|color)\([^)]*\)/) ?? [];
      if (!edge || !style.boxShadow.includes("inset")) out.push(`no current mark: ${what(el)}`);
      else for (const bg of [el, el.parentElement]) need(el, "current mark", colour(edge), ground(bg), 3);
    }
    // Which pane has the keyboard, against both its sides.
    if (el.matches(".pane.focused")) {
      need(el, "focused pane, outside", colour(style.borderTopColor), ground(el.parentElement), 3);
      need(el, "focused pane, inside", colour(style.borderTopColor), ground(el), 3);
    }
    if (el.matches('.hit[aria-selected="true"]')) need(el, "highlight", colour(style.outlineColor), ground(el.parentElement), 3);
    if (el.matches("input.copy-search[data-missed]")) need(el, "missed", colour(style.borderTopColor), ground(el.parentElement), 3);
  }
  // The terminal's own: its text, the selection, and copy mode's cursor.
  const root = getComputedStyle(document.documentElement);
  const named = (name: string) => colour(root.getPropertyValue(name));
  for (const bg of ["--term", "--card", "--term-select"]) need(document.body, `terminal text on ${bg}`, named("--term-text"), named(bg), 4.5);
  const cursor = document.querySelector(".copy-cursor");
  if (cursor && shown(cursor)) {
    const [edge] = getComputedStyle(cursor).boxShadow.match(/(rgba?|color)\([^)]*\)/) ?? [""];
    for (const bg of ["--term", "--term-select"]) need(document.body, `copy cursor on ${bg}`, colour(edge!), named(bg), 3);
  }
  return out;
}

const PALETTES = ["dark", "light"] as const;

/** Names and contrast of all that is shown, in both palettes. */
async function check(page: Page, state: string): Promise<void> {
  await named(page, state);
  for (const colorScheme of PALETTES) {
    await page.emulateMedia({ colorScheme });
    expect.soft(await page.evaluate(faint, false), `${state}, ${colorScheme}`).toEqual([]);
  }
}

/** What is hovered is as readable as what is not. */
async function hovered(page: Page, selector: string, state: string): Promise<void> {
  const all = await page.locator(selector).filter({ visible: true }).all();
  expect(all.length, `${state}: ${selector}`).toBeGreaterThan(0);
  for (const colorScheme of PALETTES) {
    await page.emulateMedia({ colorScheme });
    for (const one of all.slice(0, 6)) {
      await one.hover();
      expect.soft(await page.evaluate(faint, false), `${state} hovered, ${colorScheme}`).toEqual([]);
    }
  }
  await page.mouse.move(0, 0);
}

/** Each of these, given the keyboard, shows that it has it. */
async function rings(page: Page, selector: string, state: string): Promise<void> {
  const all = await page.locator(selector).filter({ visible: true }).all();
  expect(all.length, `${state}: ${selector}`).toBeGreaterThan(0);
  for (const colorScheme of PALETTES) {
    await page.emulateMedia({ colorScheme });
    for (const one of all) {
      // A key pressed last, so that the browser takes the move for the keyboard's.
      await page.keyboard.press("Shift");
      await one.focus();
      expect.soft(await page.evaluate(faint, true), `${state} focused, ${colorScheme}`).toEqual([]);
    }
  }
}

test("the window, its terminals and copy mode", async ({ page, host, faults }) => {
  await open(page, host, faults);
  await check(page, "window");
  await hovered(page, ".sidebar button, .sidebar [role=treeitem], .tabs button, .pane.focused header button", "window");
  await keys(page, "Control+b");
  await check(page, "prefix");
  await keys(page, "Escape", "Control+b", "[", "Space", "ArrowLeft");
  await expect(page.locator(".copy-cursor")).toBeVisible();
  await check(page, "copy mode");
  await keys(page, "/");
  await page.keyboard.type("nothing like this");
  await keys(page, "Enter");
  await expect(page.locator("input.copy-search[data-missed]")).toBeVisible();
  await check(page, "search");
  await rings(page, "input.copy-search", "search");
});

test("the menus and the dialogs", async ({ page, host, faults }) => {
  await open(page, host, faults);
  await keys(page, "Control+b", ">");
  await check(page, "pane menu");
  await rings(page, ".menu button", "pane menu");
  await hovered(page, ".menu button", "pane menu");
  await keys(page, "Escape", "Shift+Alt+S", "Shift+F10");
  await check(page, "row menu");
  await rings(page, ".menu button", "row menu");
  await keys(page, "Escape", "Shift+Alt+S", "Control+b", "w");
  await expect(page.locator("dialog.picker")).toBeVisible();
  await check(page, "picker");
  await rings(page, "dialog.picker input, dialog.picker button", "picker");
  await hovered(page, ".hit", "picker");
  await keys(page, "Escape", "Control+b", "Shift+Slash");
  await expect(page.locator("dialog.keys")).toBeVisible();
  await check(page, "key list");
  await rings(page, "dialog.keys, dialog.keys button", "key list");
  await keys(page, "Escape");
  // A session with something running asks first.
  await page.locator(".pane.focused textarea").focus();
  await keys(page, "Shift+Alt+S");
  await page.locator(".row[data-session]").nth(1).focus();
  await keys(page, "Shift+F10");
  await page.getByRole("menuitem", { name: "End session" }).focus();
  await keys(page, "Enter");
  await expect(page.locator("dialog.card")).toBeVisible();
  await check(page, "end dialog");
  await rings(page, "dialog.card button", "end dialog");
});

test("the list, its filter, a name, Activity and the password field", async ({ page, host, faults }) => {
  await open(page, host, faults);
  await keys(page, "Shift+Alt+S");
  await rings(page, ".sidebar [role=treeitem]", "list");
  await rings(page, ".sidebar .tools button, .sidebar .foot button, .sizer, .gap, .tabs button, .pane.focused header button", "window");
  await page.locator(".pane.focused textarea").focus();
  await keys(page, "Shift+Alt+F");
  await page.keyboard.type("build");
  await check(page, "filter");
  await rings(page, ".filter input, .filter button", "filter");
  await keys(page, "Escape");
  await page.locator(".pane.focused textarea").focus();
  await keys(page, "Control+b", ",");
  await expect(page.locator("input.rename")).toBeFocused();
  await check(page, "rename");
  await rings(page, "input.rename", "rename");
  await keys(page, "Escape", "Shift+Alt+A");
  await expect(page.locator(".activity")).toBeVisible();
  await check(page, "activity");
  await rings(page, ".act", "activity");
  await hovered(page, ".act", "activity");
  await keys(page, "Escape");
  await page.locator(".pane.focused textarea").focus();
  await keys(page, "Shift+Alt+P");
  await expect(page.locator("input[type=password]")).toBeFocused();
  await check(page, "password");
  await rings(page, "input[type=password]", "password");
});

test("a bar, a window of its own and the login", async ({ page, context, host, faults }) => {
  await open(page, host, faults, "top", 14);
  await expect(page.locator(".bar .more")).toBeVisible();
  await check(page, "bar");
  await hovered(page, ".bar button.row, .bar .more", "bar");
  await keys(page, "Shift+Alt+S");
  await rings(page, ".bar [role=treeitem]", "bar");
  await rings(page, ".bar .more, .bar > button", "bar");
  await page.locator(".pane.focused textarea").focus();
  await keys(page, "Shift+Alt+A");
  await check(page, "activity panel");
  await rings(page, ".activity input, .act", "activity panel");
  await keys(page, "Escape");
  await page.locator(".pane.focused textarea").focus();
  const own = await popup(page, () => page.keyboard.press("Shift+Alt+O"));
  await expect(own.locator(".term.live")).toBeVisible();
  await check(own, "own window");
  await rings(own, "header button", "own window");
  await own.close();
  await host.run(["web", "passwd", "--stdin"], "correct horse battery\n");
  await context.clearCookies();
  const fresh = await context.newPage();
  await fresh.evaluate(() => 0);
  await page.evaluate(() => indexedDB.databases().then((all) => all.forEach(({ name }) => indexedDB.deleteDatabase(name!))));
  await page.close();
  await visit(fresh, new URL(await host.link()).origin);
  await expect(fresh.getByLabel("Password")).toBeVisible();
  await check(fresh, "login");
  await rings(fresh, "input, button", "login");
});

/** What the page says to a screen reader, in order: which region, and what. */
function listen(): void {
  const said: [number, string][] = ((window as unknown as { said: [number, string][] }).said = []);
  const regions: Element[] = [];
  const last = new Map<Element, string>();
  new MutationObserver(() => {
    for (const region of document.querySelectorAll("[aria-live], [role=status], [role=alert]")) {
      const text = region.textContent!.trim();
      if (text === (last.get(region) ?? "")) continue;
      last.set(region, text);
      if (!regions.includes(region)) regions.push(region);
      if (text) said.push([regions.indexOf(region), text]);
    }
  }).observe(document, { subtree: true, childList: true, characterData: true, attributes: true });
}

test("each thing is said once, by one live region", async ({ page, host, faults }) => {
  await page.addInitScript(listen);
  await open(page, host, faults);
  const said = () => page.evaluate(() => (window as unknown as { said: [number, string][] }).said.splice(0).map(([, text]) => text));
  await said();
  await keys(page, "Control+b");
  await expect(page.locator(".pane.focused .mode").first()).toHaveText("Ctrl+B");
  await keys(page, "Escape");
  expect(await said()).toEqual(["Ctrl+B"]);
  await keys(page, "Control+b", "[");
  await expect(page.locator(".copy-cursor")).toBeVisible();
  await keys(page, "ArrowUp", "ArrowLeft", "ArrowLeft", "q");
  const copy = await said();
  expect(copy.filter((text) => text === "Copy mode")).toHaveLength(1);
  // Nothing is said twice over: not by two regions, nor again by one.
  expect(new Set(copy).size, copy.join(" / ")).toBe(copy.length);
  await keys(page, "Shift+Alt+P");
  await expect(page.locator("input[type=password]")).toBeFocused();
  await keys(page, "Escape");
  const password = await said();
  expect(new Set(password).size, password.join(" / ")).toBe(password.length);
});

/** What has the keyboard, by its name. */
const here = (page: Page) =>
  page.evaluate(() => {
    const el = document.activeElement as HTMLElement;
    if (el.matches("textarea")) return "terminal";
    return el.getAttribute("aria-label") ?? el.getAttribute("role") ?? el.textContent!.trim();
  });

test("Tab goes through the list and on to a pane, and what it passes has keys of its own", async ({ page, host, faults, browserName }) => {
  await open(page, host, faults);
  // Safari's Tab passes buttons by, unless Option is held.
  const tab = browserName === "webkit" ? "Alt+Tab" : "Tab";
  await keys(page, "Shift+Alt+S");
  const seen = [await here(page)];
  for (let i = 0; i < 3; i++) {
    await keys(page, `Shift+${tab}`);
    seen.unshift(await here(page));
  }
  await keys(page, "Shift+Alt+S", "Shift+Alt+S");
  for (let i = 0; i < 20 && seen.at(-1) !== "terminal"; i++) {
    await keys(page, tab);
    seen.push(await here(page));
  }
  for (const name of ["Activity", "Go to a session or pane", "New session", "treeitem", "Filter the list", "Width of the list", "Split right", "Split down", "Open in its own window", "Close pane", "terminal"]) {
    // The eye's name also says how many need you, once an agent has reported.
    expect(seen.some((got) => got === name || got.startsWith(`${name},`)), `${name} in ${seen.join("; ")}`).toBe(true);
  }
  // The other pane's buttons are behind the terminal, which keeps Tab: the
  // focused pane has their keys, and one leads to the other.
  await page.locator(".pane.focused textarea").focus();
  const first = await page.locator(".pane.focused").getAttribute("data-pane");
  await keys(page, "Control+b", "o");
  await expect(page.locator(".pane.focused")).not.toHaveAttribute("data-pane", first!);
  await expect(page.locator(".pane.focused textarea")).toBeFocused();
});

test("with less motion asked for, nothing moves", async ({ page, host, faults }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await open(page, host, faults);
  await keys(page, "Control+b", "[", "q", "Control+b", ">");
  const moving = await page.evaluate(() => [
    ...[...document.querySelectorAll("*")].flatMap((el) => {
      const { transitionDuration, animationName } = getComputedStyle(el);
      const moves = transitionDuration.split(", ").some((d) => parseFloat(d) > 0) || animationName !== "none";
      return moves ? [`${el.tagName}.${el.className}`] : [];
    }),
    ...document.getAnimations().map(() => "an animation"),
  ]);
  expect(moving).toEqual([]);
});

test("at twice the size nothing is cut off or out of reach", async ({ browser, host, faults }) => {
  // 1280 by 720 at 200 %.
  const context = await browser.newContext({ viewport: { width: 640, height: 360 }, deviceScaleFactor: 2 });
  const page = await context.newPage();
  page.on("pageerror", (error) => faults.errors.push(String(error)));
  await open(page, host, faults);
  /** Each control, scrolled to, is in the window and on top where it stands. */
  const within = async (state: string) => {
    const lost = await page.evaluate(() => {
      const modal = document.querySelector("dialog[open], [role=menu]");
      const doc = document.documentElement;
      const out = doc.scrollWidth > innerWidth || doc.scrollHeight > innerHeight ? ["the page scrolls"] : [];
      for (const el of (modal ?? document.body).querySelectorAll<HTMLElement>("button, input, [role=treeitem], [role=option], [role=menuitem], h1, h2, p")) {
        // A bar's other lines are reached by its count and the picker.
        if (!el.getClientRects().length || el.closest(".xterm, .spoken, .sr, [hidden], .strip") || getComputedStyle(el).visibility !== "visible") continue;
        el.scrollIntoView({ block: "nearest", inline: "nearest" });
        const { left, top, right, bottom, width, height } = el.getBoundingClientRect();
        if (!width || !height) continue;
        const at = document.elementFromPoint(left + width / 2, top + height / 2);
        const covered = !at || !(el.contains(at) || at.contains(el));
        if (left < -1 || top < -1 || right > innerWidth + 1 || bottom > innerHeight + 1 || covered) {
          out.push(`${el.tagName}.${el.className} "${el.textContent!.slice(0, 20)}" ${Math.round(left)},${Math.round(top)} ${Math.round(width)}x${Math.round(height)}${covered ? " covered" : ""}`);
        }
      }
      return out;
    });
    expect.soft(lost, state).toEqual([]);
  };
  await within("window");
  await keys(page, "Control+b", ">");
  await within("pane menu");
  await keys(page, "Escape", "Control+b", "w");
  await within("picker");
  await keys(page, "Escape", "Control+b", "Shift+Slash");
  await expect(page.locator("dialog.keys")).toBeVisible();
  await within("key list");
  await keys(page, "Escape", "Shift+Alt+P");
  await expect(page.locator("input[type=password]")).toBeFocused();
  await within("password");
  await keys(page, "Escape", "Shift+Alt+A");
  await expect(page.locator(".activity")).toBeVisible();
  await within("activity");
  await context.close();
});

test("with the system's own colours, focus and selection still show", async ({ page, host, faults, browserName }) => {
  test.skip(browserName === "webkit", "Safari has no forced colours, and WebKit no way to ask for them");
  await page.emulateMedia({ forcedColors: "active" });
  await open(page, host, faults);
  const style = (selector: string, ...props: string[]) =>
    page.locator(selector).first().evaluate((el, props) => props.map((prop) => getComputedStyle(el).getPropertyValue(prop)).join(" "), props);
  const differs = async (one: string, other: string, ...props: string[]) =>
    expect(await style(one, ...props), `${one} and ${other}`).not.toBe(await style(other, ...props));
  await differs(".pane.focused", ".pane:not(.focused)", "outline-style", "outline-width");
  await differs(".row[data-session][aria-current]", ".row[data-session]:not([aria-current])", "background-color");
  await differs(".tabs button[aria-current]", ".tabs button:not([aria-current])", "background-color");
  await keys(page, "Control+b", "w");
  await differs('.hit[aria-selected="true"]', '.hit[aria-selected="false"]', "background-color");
  await keys(page, "Escape", "Control+b", "[");
  await expect(page.locator(".copy-cursor")).toBeVisible();
  expect(await style(".copy-cursor", "outline-style")).toBe("solid");
  // The terminal keeps its colours, and so its selection.
  expect(await style(".slot:not([hidden]) .term", "forced-color-adjust")).toBe("none");
  await keys(page, "q", "Shift+Alt+S");
  for (const selector of [".sidebar .row[data-session]", ".sizer"]) {
    await page.keyboard.press("Shift");
    const one = page.locator(selector).first();
    await one.focus();
    expect(await style(selector, "outline-style"), selector).toBe("solid");
  }
});
