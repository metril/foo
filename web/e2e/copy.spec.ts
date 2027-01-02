// Copy mode by keyboard and mouse, with the clipboard read back by pasting.
import { existsSync } from "node:fs";
import type { Page } from "@playwright/test";
import { expect, type Faults, type Host, logIn, popup, shell, Term, test, Wire } from "./fixture.ts";

// Headless Chromium refuses the clipboard's writing without being told not to.
test.use({ permissions: async ({ browserName }, use) => use(browserName === "chromium" ? ["clipboard-read", "clipboard-write"] : []) });

const shown = (page: Page) => page.locator(".slot:not([hidden]) .pane");
const focused = (page: Page) => page.locator(".pane.focused");
const indicator = (page: Page) => focused(page).locator("header .mode:not([role])");
const search = (page: Page) => focused(page).locator("input.copy-search");

async function tmux(page: Page, key: string): Promise<void> {
  await page.keyboard.press("Control+b");
  await page.keyboard.press(key);
}

async function press(page: Page, ...keys: string[]): Promise<void> {
  for (const key of keys) await page.keyboard.press(key);
}

/** What is on the clipboard, by pasting it, and then back to the terminal. */
async function clipboard(page: Page): Promise<string> {
  await page.evaluate(() => {
    const to = document.body.appendChild(document.createElement("textarea"));
    to.id = "to";
    to.focus();
  });
  await page.keyboard.press("ControlOrMeta+v");
  const text = await page.evaluate(() => {
    const to = document.getElementById("to") as HTMLTextAreaElement;
    const { value } = to;
    to.remove();
    return value;
  });
  await page.locator(".pane.focused .term textarea").focus();
  return text;
}

/**
 * The text from copy mode's cursor to the end of its row. The cursor is moved at
 * once and xterm.js draws its rows with the next frame, so that is waited for.
 */
const here = (page: Page) =>
  page.evaluate(async () => {
    await new Promise(requestAnimationFrame);
    const cursor = document.querySelector<HTMLElement>(".pane.focused .copy-cursor")!;
    const row = Math.round(parseFloat(cursor.style.top) / parseFloat(cursor.style.height));
    const text = document.querySelectorAll(".pane.focused .xterm-rows > div")[row]!.textContent!.replaceAll("\u00a0", " ");
    const box = cursor.getBoundingClientRect();
    const screen = cursor.parentElement!.getBoundingClientRect();
    return text.slice(Math.round((box.left - screen.left) / box.width)).trimEnd();
  });

const written = (host: Host, name: string) => {
  try {
    return host.read(name);
  } catch {
    return "";
  }
};

/** What `cat` was given, once the last line of it is in. */
async function got(host: Host, page: Page): Promise<string> {
  await page.keyboard.type("done\n");
  await expect.poll(() => written(host, "typed")).toContain("done\n");
  return host.read("typed");
}

/** 100 numbered lines, a line that wraps, and a `cat` that keeps what is typed. */
async function filled(host: Host, page: Page, faults: Faults, then = "cat > typed") {
  const term = await shell(host, page, faults);
  await term.enter(`clear; seq 100; printf 'alpha %s omega\\n' "$(printf 'x%.0s' {1..150})"; echo 'a漢字🙂b end'; echo OPEN; ${then}`);
  await term.shows(/^OPEN$/m);
  return term;
}

test("reads back, searches, selects and copies by keyboard, typing nothing", async ({ page, host, faults }) => {
  const term = await filled(host, page, faults);
  await tmux(page, "[");
  await expect(indicator(page)).toHaveText(/^copy 0\/\d+$/);
  await expect(focused(page).locator(".spoken")).toHaveText("Copy mode");
  await press(page, "x", "z", "Tab", "Delete", "Backspace", "Control+z", "Control+l", "1");
  await press(page, "PageUp", "g", "0");
  await expect(indicator(page)).toHaveText(/^copy (\d+)\/\1$/);
  await term.shows(/\$ clear|^1$/m);
  await press(page, "/");
  await expect(search(page)).toBeFocused();
  await page.keyboard.type("alpha x");
  await press(page, "Enter");
  await expect(search(page)).toHaveCount(0);
  await expect(page.locator(".slot:not([hidden]) .term textarea")).toBeFocused();
  expect(await here(page)).toMatch(/^alpha xxx/);
  await press(page, "v", "$", "Enter");
  await expect(indicator(page)).toHaveCount(0);
  // The wrapped line, joined.
  expect(await clipboard(page)).toBe(`alpha ${"x".repeat(150)} omega`);
  // Back at the end.
  await term.shows(/^OPEN$/m);

  // Wide characters and emoji, whole.
  await tmux(page, "[");
  await press(page, "?");
  await page.keyboard.type("漢");
  await press(page, "Enter", "v", "l", "l", "y");
  await expect(indicator(page)).toHaveCount(0);
  expect(await clipboard(page)).toBe("漢字🙂");

  // Whole lines, and Escape first ends the selection.
  await tmux(page, "[");
  await press(page, "g", "Shift+V", "Escape");
  await expect(indicator(page)).toHaveCount(1);
  await press(page, "Escape");
  await expect(indicator(page)).toHaveCount(0);
  expect(await got(host, page)).toBe("done\n");
});

test("what is copied is what the mouse copies", async ({ page, host, faults }) => {
  const term = await filled(host, page, faults);
  await expect(page.locator(".slot:not([hidden]) .xterm-rows")).toContainText("omega");
  const rows = await term.rows();
  const first = rows.findIndex((row) => row.startsWith("alpha x"));
  const last = rows.findIndex((row, i) => i > first && row.endsWith("omega"));
  const screen = (await page.locator(".slot:not([hidden]) .xterm-screen").boundingBox())!;
  const y = (row: number) => screen.y + (row + 0.5) * (screen.height / rows.length);
  await page.mouse.move(screen.x + 1, y(first));
  await page.mouse.down();
  await page.mouse.move(screen.x + screen.width - 1, y(last), { steps: 5 });
  await page.mouse.up();
  await page.keyboard.press("Control+Shift+C");
  const mouse = await clipboard(page);
  expect(mouse).toContain("omega");

  // The same by the keys, and the mouse's own selection copied in the mode.
  await tmux(page, "[");
  await press(page, "?");
  await page.keyboard.type("alpha x");
  await press(page, "Enter", "Shift+V", "Enter");
  await expect(indicator(page)).toHaveCount(0);
  expect(await clipboard(page)).toBe(mouse);

  await tmux(page, "[");
  await page.mouse.move(screen.x + 1, y(first));
  await page.mouse.down();
  await page.mouse.move(screen.x + screen.width - 1, y(last), { steps: 5 });
  await page.mouse.up();
  await expect(indicator(page)).toHaveCount(1);
  await press(page, "Enter");
  await expect(indicator(page)).toHaveCount(0);
  expect(await clipboard(page)).toBe(mouse);
});

test("without the clipboard's own way it copies as the browser does, and says when it is refused", async ({ page, host, faults }) => {
  await filled(host, page, faults);
  await page.evaluate(() => {
    const real = navigator.clipboard.writeText.bind(navigator.clipboard);
    (window as unknown as { refuse: boolean }).refuse = true;
    navigator.clipboard.writeText = (text) => ((window as unknown as { refuse: boolean }).refuse ? Promise.reject(new Error("no")) : real(text));
  });
  await tmux(page, "[");
  await press(page, "k", "k", "0", "v", "$", "Enter");
  await expect(focused(page).locator("header [role=status]")).toHaveText("The browser refused to copy.");
  await expect(focused(page).locator(".copy-cursor")).toBeVisible();
  // As on a page without https.
  await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined }));
  await press(page, "Enter");
  await expect(focused(page).locator(".copy-cursor")).toHaveCount(0);
  expect(await clipboard(page)).toBe("a漢字🙂b end");
});

test("held keys move on, and type nothing as the mode ends under them", async ({ page, host, faults }) => {
  await filled(host, page, faults);
  await tmux(page, "[");
  await press(page, "g");
  for (let i = 0; i < 6; i++) await page.keyboard.down("j");
  await expect(indicator(page)).toHaveText(/^copy/);
  expect(await here(page)).toMatch(/^\d|^\$|^$/);
  // Left while it is held: its repeats go nowhere.
  await page.keyboard.press("q");
  await expect(indicator(page)).toHaveCount(0);
  for (let i = 0; i < 4; i++) await page.keyboard.down("j");
  await page.keyboard.up("j");
  for (const key of ["q", "Escape", "Enter"]) {
    await tmux(page, "[");
    for (let i = 0; i < 4; i++) await page.keyboard.down(key);
    await page.keyboard.up(key);
    await expect(indicator(page)).toHaveCount(0);
  }
  // Held from the search field's Return too.
  await tmux(page, "[");
  await press(page, "?");
  await page.keyboard.type("alpha");
  for (let i = 0; i < 4; i++) await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  await expect(indicator(page)).toHaveCount(1);
  await press(page, "q");
  expect(await got(host, page)).toBe("done\n");
});

test("composed and pasted text goes nowhere", async ({ page, host, faults, browserName }) => {
  await filled(host, page, faults);
  await page.evaluate(() => navigator.clipboard.writeText("pasted"));
  await tmux(page, "[");
  await page.keyboard.insertText("にほん");
  if (browserName === "chromium") {
    const ime = await page.context().newCDPSession(page);
    await ime.send("Input.imeSetComposition", { text: "にほ", selectionStart: 2, selectionEnd: 2 });
    await ime.send("Input.insertText", { text: "日本" });
  }
  await press(page, "Shift+Insert", "ControlOrMeta+v");
  // Ctrl+B twice would send one.
  await tmux(page, "Control+b");
  await expect(indicator(page)).toHaveCount(1);
  await press(page, "q");
  expect(await got(host, page)).toBe("done\n");
});

test("a paste asked for by name leaves the mode and pastes", async ({ page, host, faults, browserName, context }) => {
  test.skip(browserName !== "chromium", "only Chromium lets a test grant the clipboard's reading");
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await filled(host, page, faults);
  await page.evaluate(() => navigator.clipboard.writeText("pasted "));
  await tmux(page, "[");
  await tmux(page, "]");
  await expect(indicator(page)).toHaveCount(0);
  await expect(page.locator(".slot:not([hidden]) .xterm-rows")).toContainText("pasted");
  expect(await got(host, page)).toBe("pasted done\n");
});

test("what is read stays as output arrives, and across panes, splits, zoom and tabs", async ({ page, host, faults }) => {
  const term = await shell(host, page, faults);
  await term.enter("clear; seq 100; echo OPEN; until [ -e go ]; do sleep .1; done; seq 500 800; echo MORE");
  await term.shows(/^OPEN$/m);
  await tmux(page, "PageUp");
  await expect(indicator(page)).toHaveText(/^copy [1-9]\d*\/\d+$/);
  // First, as it waits for the rows to be drawn.
  const line = await here(page);
  const rows = await term.rows();
  const place = await indicator(page).textContent();
  host.write("go", "");
  await expect(indicator(page)).not.toHaveText(place!);
  // All of it is taken while it is read.
  await expect.poll(async () => Number((await indicator(page).textContent())!.split("/")[1])).toBeGreaterThan(300);
  expect(await term.rows()).toEqual(rows);
  expect(await here(page)).toBe(line);

  const first = (await focused(page).getAttribute("data-pane"))!;
  const pane = page.locator(`.pane[data-pane="${first}"]`);
  await tmux(page, "Shift+Digit5");
  await expect(shown(page)).toHaveCount(2);
  await expect(focused(page)).not.toHaveAttribute("data-pane", first);
  await expect(pane.locator(".copy-cursor")).toBeVisible();
  await tmux(page, "ArrowLeft");
  await expect(focused(page)).toHaveAttribute("data-pane", first);
  expect(await here(page)).toBe(line);
  await tmux(page, "Control+ArrowLeft");
  await tmux(page, "z");
  await expect(shown(page)).toHaveCount(1);
  expect(await here(page)).toBe(line);
  await tmux(page, "z");
  await expect(shown(page)).toHaveCount(2);
  await tmux(page, "c");
  await expect(pane).toBeHidden();
  await tmux(page, "l");
  await expect(focused(page)).toHaveAttribute("data-pane", first);
  await expect.poll(() => here(page)).toBe(line);
  await press(page, "q");
  await expect(pane.locator(".xterm-rows")).toContainText("MORE");
});

test("a password prompt ends the mode and takes the keyboard", async ({ page, host, faults }) => {
  const term = await shell(host, page, faults);
  await term.enter("clear; echo OPEN; until [ -e go ]; do sleep .1; done; read -rs -p 'Password: ' x; echo \"[$x]\" > secret");
  await term.shows(/^OPEN$/m);
  await tmux(page, "[");
  await press(page, "/");
  await expect(search(page)).toBeFocused();
  host.write("go", "");
  const field = page.locator(".slot:not([hidden]) input[type=password]");
  await expect(field).toBeFocused();
  await expect(indicator(page)).toHaveCount(0);
  await expect(search(page)).toHaveCount(0);
  await page.keyboard.type("hunter2");
  await press(page, "Enter");
  await expect.poll(() => written(host, "secret")).toBe("[hunter2]\n");
});

test("on the program's own screen it reads what is there, and the cursor keeps its place", async ({ page, host, faults }) => {
  const term = await shell(host, page, faults);
  await term.enter("printf '\\e[?1049h\\e[Hone\\r\\ntwo words\\r\\n'; until [ -e go ]; do sleep .1; done; printf '\\e[Hnew\\r\\nnew words'; cat > typed");
  await term.shows(/^two words$/m);
  await tmux(page, "[");
  await expect(indicator(page)).toHaveText("copy 0/0");
  await press(page, "g", "j", "0");
  expect(await here(page)).toBe("two words");
  host.write("go", "");
  await expect.poll(() => here(page)).toBe("new words");
  // The wheel, which would be arrows to the program.
  await page.locator(".slot:not([hidden]) .xterm-screen").hover();
  await page.mouse.wheel(0, -400);
  await expect.poll(() => here(page)).toBe("new");
  await press(page, "q");
  expect(await got(host, page)).toBe("done\n");
});

test("a click or the wheel moves there, and a program that follows the mouse hears nothing", async ({ page, host, faults }) => {
  for (const mouse of ["", "printf '\\e[?1003h\\e[?1006h'; "]) {
    const term = mouse ? new Term(page) : await shell(host, page, faults);
    // The first round's word is still on the screen: the second has its own.
    const open = mouse ? "OPEN2" : "OPEN";
    await term.enter(`clear; seq 100; ${mouse}echo ${open}; cat > typed`);
    await term.shows(new RegExp(`^${open}$`, "m"));
    await tmux(page, "[");
    const screen = (await page.locator(".slot:not([hidden]) .xterm-screen").boundingBox())!;
    const rows = await term.rows();
    const row = rows.indexOf("90");
    await page.mouse.click(screen.x + 2, screen.y + (row + 0.5) * (screen.height / rows.length));
    await expect.poll(() => here(page)).toBe("90");
    await page.mouse.wheel(0, -600);
    await expect(indicator(page)).not.toHaveText(/^copy 0\//);
    await expect.poll(async () => Number(await here(page))).toBeLessThan(91);
    await expect(page.locator(".slot:not([hidden]) .copy-cursor")).toBeVisible();
    await press(page, "q");
    await expect(indicator(page)).toHaveCount(0);
    await term.shows(new RegExp(`^${open}$`, "m"));
    expect(await got(host, page)).toBe("done\n");
    await press(page, "Control+d");
    await term.enter("printf '\\e[?1003l'; rm typed");
  }
});

test("nothing is sent while moving, selecting and searching, and the browser keeps its keys", async ({ page, host, faults }) => {
  const wire = new Wire(page);
  const term = await shell(host, page, faults);
  // A program that hears of the focus, which the search field takes.
  await term.enter("clear; seq 100; printf '\\e[?1004h'; echo OPEN; cat > typed");
  await term.shows(/^OPEN$/m);
  await tmux(page, "[");
  await wire.quiet();
  const sent = wire.up.length;
  await press(page, "k", "k", "PageUp", "v", "j", "Escape", "g", "/");
  await page.keyboard.type("50");
  await press(page, "Enter", "n", "N", "?", "Escape");
  await page.mouse.wheel(0, -300);
  await wire.quiet();
  expect(wire.up.length).toBe(sent);
  // The browser's own: a key the mode has no use for is not taken from it.
  await page.evaluate(() => addEventListener("keydown", (e) => ((window as unknown as { kept: boolean }).kept = !e.defaultPrevented)));
  const kept = await page.evaluate(() =>
    ["+", "z", "d"].map((key) => {
      const event = new KeyboardEvent("keydown", { key, ctrlKey: true, bubbles: true, cancelable: true });
      document.querySelector(".pane.focused textarea")!.dispatchEvent(event);
      return !event.defaultPrevented;
    }),
  );
  expect(kept).toEqual([true, true, false]);
  await press(page, "q");
  expect(await got(host, page)).toBe("done\n");
});

test("drawn with WebGL, the program's cursor gives way to the mode's", async ({ page, host, faults, browserName }) => {
  test.skip(browserName !== "chromium", "the others have no WebGL headless");
  await page.addInitScript(() => sessionStorage.setItem("test.webgl", "1"));
  await host.session();
  await logIn(page, faults, await host.web());
  // WebGL draws on a canvas, whose text is not to be read.
  await new Term(page).ready();
  await tmux(page, "[");
  await expect(focused(page).locator(".copy-cursor")).toBeVisible();
  await press(page, "h", "h");
  if (process.env.SHOTS) await page.screenshot({ path: "../build/shots/webgl.png", clip: { x: 280, y: 0, width: 400, height: 120 } });
  await press(page, "q");
  await expect(focused(page).locator(".copy-cursor")).toHaveCount(0);
});

test("search shows that it found nothing, by the field alone", async ({ page, host, faults }) => {
  await filled(host, page, faults);
  await tmux(page, "[");
  await press(page, "g", "/");
  const place = await focused(page).locator(".copy-cursor").boundingBox();
  await page.keyboard.type("no such words");
  await press(page, "Enter");
  await expect(search(page)).toHaveAttribute("data-missed");
  expect(await focused(page).locator(".copy-cursor").boundingBox()).toEqual(place);
  await press(page, "Backspace");
  await expect(search(page)).not.toHaveAttribute("data-missed");
  await press(page, "Escape");
  await expect(search(page)).toHaveCount(0);
  await expect(indicator(page)).toHaveCount(1);
  await press(page, "q");
  expect(await got(host, page)).toBe("done\n");
});

test("in a window of its own, and from the pane's menu", async ({ page, host, faults }) => {
  await filled(host, page, faults);
  await tmux(page, "Shift+Period");
  await page.getByRole("menuitem", { name: "Scroll back and copy" }).press("Enter");
  await expect(indicator(page)).toHaveCount(1);
  await press(page, "q");
  const own = await popup(page, () => page.keyboard.press("Shift+Alt+O"));
  await expect(own.locator(".term.live textarea")).toBeFocused();
  await tmux(own, "[");
  await expect(indicator(own)).toHaveText(/^copy 0\//);
  await press(own, "q");
  await tmux(own, "?");
  await expect(own.getByRole("dialog")).toContainText("Copy mode");
});

for (const scheme of ["dark", "light"] as const) {
  test(`looks right, ${scheme}`, async ({ page, host, faults, browserName }) => {
    test.skip(!process.env.SHOTS, "only for looking at");
    await page.emulateMedia({ colorScheme: scheme });
    await filled(host, page, faults);
    const shot = (name: string) => page.screenshot({ path: `../build/shots/${browserName}-${scheme}-${name}.png` });
    await tmux(page, "[");
    await press(page, "k", "k", "k", "0", "l");
    await shot("cursor");
    await press(page, "?");
    await page.keyboard.type("alpha x");
    await shot("search");
    await press(page, "Enter", "v", "j", "$");
    // WebKit paints the selection a frame or two after it is made.
    await expect(page.locator(".pane.focused .xterm-selection div").first()).toBeAttached();
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    await shot("selection");
    await press(page, "?");
    await page.keyboard.type("nothing like it");
    await press(page, "Enter");
    await shot("missed");
    await page.setViewportSize({ width: 480, height: 320 });
    await shot("small-missed");
    await press(page, "Escape");
    await shot("small");
    await tmux(page, "Shift+Digit5");
    await expect(shown(page)).toHaveCount(2);
    await shot("narrow-unfocused");
    await tmux(page, "ArrowLeft");
    await shot("narrow");
    await press(page, "/");
    await shot("narrow-search");
    await press(page, "Escape");
    await tmux(page, "?");
    await page.getByRole("heading", { name: "Copy mode" }).scrollIntoViewIfNeeded();
    await shot("keys");
    await page.setViewportSize({ width: 1280, height: 720 });
    await shot("keys-wide");
  });
}

test("a pane that is offline can still be read", async ({ page, host, faults }) => {
  await filled(host, page, faults);
  await tmux(page, "[");
  faults.endsWeb = true;
  await host.crash("web");
  await expect(page.locator(".sidebar.lost")).toBeVisible();
  await press(page, "g", "j", "0");
  expect(await here(page)).toBe("2");
  await expect(indicator(page)).toHaveCount(1);
});

test("an erase of the screen leaves the reader where it was", async ({ page, host, faults }) => {
  const term = await shell(host, page, faults);
  await term.enter("clear; seq 100; echo OPEN; until [ -e go ]; do sleep .1; done; printf '\\033[H\\033[2J'; cat > typed");
  await term.shows(/^OPEN$/m);
  await tmux(page, "[");
  await press(page, "k", "k", "k", "0", "v", "k");
  const place = (await indicator(page).textContent())!;
  const cursor = await focused(page).locator(".copy-cursor").boundingBox();
  host.write("go", "");
  await expect.poll(() => term.text()).not.toMatch(/OPEN/);
  await expect(indicator(page)).toHaveText(place);
  expect(await focused(page).locator(".copy-cursor").boundingBox()).toEqual(cursor);
});

test("a word motion over 120 KB of unbroken text is quick", async ({ page, host, faults }) => {
  const term = await shell(host, page, faults);
  await term.enter("clear; head -c 120000 /dev/zero | tr '\\0' a; echo; echo OPEN");
  await term.shows(/^OPEN$/m);
  await tmux(page, "[");
  await press(page, "k", "k");
  const took: Record<string, number> = {};
  // The best of three of each, as other tests share the machine.
  for (const key of ["b", "w", "b", "e", "b", "w", "b", "e", "b", "w", "b", "e"]) {
    const ms = await page.evaluate((key) => {
      const textarea = document.querySelector(".pane.focused textarea")!;
      const start = performance.now();
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key, code: `Key${key.toUpperCase()}`, bubbles: true, cancelable: true }));
      textarea.dispatchEvent(new KeyboardEvent("keyup", { key, code: `Key${key.toUpperCase()}`, bubbles: true }));
      return performance.now() - start;
    }, key);
    took[key] = Math.min(took[key] ?? Infinity, Math.round(ms));
  }
  console.log(`word motions over 120 KB, ms: ${JSON.stringify(took)}`);
  // Under 50 alone; without the rows' cache, over 200.
  for (const ms of Object.values(took)) expect(ms).toBeLessThan(150);
});

test("a snapshot in place of the backlog leaves the reader on its own line", async ({ page, host, faults }) => {
  const term = await shell(host, page, faults);
  // More than a replay is for, in bytes that make no rows.
  await term.enter("clear; seq 100; echo OPEN; until [ -e go ]; do sleep .1; done; head -c 1500000 /dev/zero; seq 500 600; touch done; cat > typed");
  await term.shows(/^OPEN$/m);
  await tmux(page, "[");
  await press(page, "g");
  for (let i = 0; i < 40; i++) await press(page, "j");
  // Once the rows are drawn.
  await expect.poll(() => here(page)).toBe("41");
  const place = (await indicator(page).textContent())!;
  const top = () => page.locator(".copy-cursor").evaluate((el) => (el as HTMLElement).style.top);
  const row = await top();
  faults.endsWeb = true;
  await host.crash("web");
  await expect(page.locator(".sidebar.lost")).toBeVisible();
  host.write("go", "");
  await expect.poll(() => existsSync(host.file("done"))).toBe(true);
  await host.web();
  await expect(page.locator(".sidebar:not(.lost)")).toBeVisible();
  await expect(indicator(page)).not.toHaveText(place);
  await expect.poll(() => here(page)).toBe("41");
  // On the screen row it had.
  expect(await top()).toBe(row);
});
