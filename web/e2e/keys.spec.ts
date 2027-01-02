// What a real keyboard, pointer and screen do that the unit tests cannot show:
// held keys, an input method, a slow link, dragging, and what is drawn.
import type { Page, WebSocketRoute } from "@playwright/test";
import { expect, type Faults, type Host, shell, test } from "./fixture.ts";

const focused = (page: Page) => page.locator(".pane.focused");
const shown = (page: Page) => page.locator(".slot:not([hidden]) .pane");
const box = async (page: Page, pane: number) => (await page.locator(`.pane[data-pane="${pane}"]`).boundingBox())!;

async function tmux(page: Page, key: string): Promise<void> {
  await page.keyboard.press("Control+b");
  await page.keyboard.press(key);
}

/** Down, then repeating as a held key does, then let go. */
async function hold(page: Page, key: string): Promise<void> {
  for (let i = 0; i < 4; i++) await page.keyboard.down(key);
  await page.keyboard.up(key);
}

/** A shell whose `cat` keeps in a file every byte its pane is typed. */
async function typed(host: Host, page: Page, faults: Faults) {
  const term = await shell(host, page, faults);
  await term.enter("clear; echo OPEN; cat > typed");
  await term.shows(/^OPEN/m);
  return term;
}

/** A file in the home directory, once a program has made it. */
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

test("a held key a command took types nothing", async ({ page, host, faults }) => {
  await typed(host, page, faults);
  await page.keyboard.press("Control+b");
  await hold(page, "z");
  await tmux(page, "Shift+Slash");
  await expect(page.getByRole("dialog")).toBeVisible();
  await hold(page, "Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await tmux(page, ",");
  await expect(page.getByRole("textbox", { name: "Tab name" })).toBeFocused();
  await page.keyboard.type("logs");
  await hold(page, "Enter");
  await expect(page.locator(".slot:not([hidden]) .term textarea")).toBeFocused();
  expect(await got(host, page)).toBe("done\n");
});

test("a held Return that ends the Move mode types nothing", async ({ page, host, faults }) => {
  await typed(host, page, faults);
  const first = Number(await focused(page).getAttribute("data-pane"));
  await tmux(page, "Shift+Digit5");
  await expect(shown(page)).toHaveCount(2);
  await expect(focused(page)).not.toHaveAttribute("data-pane", String(first));
  await tmux(page, "ArrowLeft");
  await expect(focused(page)).toHaveAttribute("data-pane", String(first));
  await tmux(page, "Shift+Period");
  await page.getByRole("menuitem", { name: "Arrange" }).press("Enter");
  await page.getByRole("menuitem", { name: "Move pane…" }).press("Enter");
  await page.keyboard.press("ArrowRight");
  await hold(page, "Enter");
  expect(await got(host, page)).toBe("done\n");
});

test("Return held on a row of the list, or after a password, types nothing", async ({ page, host, faults }) => {
  const term = await shell(host, page, faults);
  await term.enter("clear; read -rs -p 'Password: ' x; echo OPEN; cat > typed");
  const field = page.locator(".slot:not([hidden]) input[type=password]");
  await expect(field).toBeFocused();
  await page.keyboard.type("abc");
  await hold(page, "Enter");
  await term.shows(/OPEN/);
  await page.keyboard.press("Shift+Alt+S");
  await expect(page.locator(".row[aria-current]")).toBeFocused();
  await hold(page, "Enter");
  await expect(page.locator(".slot:not([hidden]) .term textarea")).toBeFocused();
  expect(await got(host, page)).toBe("done\n");
});

test("a held arrow or Tab goes on through a menu and the session list", async ({ page, host, faults }) => {
  await shell(host, page, faults);
  await page.keyboard.press("Shift+Alt+N");
  const rows = page.locator(".row");
  await expect(rows).toHaveCount(2);
  await expect(page.locator(".slot:not([hidden]) .term textarea")).toBeFocused();
  await tmux(page, "Shift+Period");
  const items = page.getByRole("menuitem");
  await expect(items.first()).toBeFocused();
  for (let i = 0; i < 4; i++) await page.keyboard.down("ArrowDown");
  await page.keyboard.up("ArrowDown");
  await expect(items.nth(4)).toBeFocused();
  await page.keyboard.press("Escape");

  await page.keyboard.press("Shift+Alt+S");
  await expect(rows.nth(1)).toBeFocused();
  // Held, an arrow goes on through the rows: up past the first to the host.
  await page.keyboard.down("ArrowUp");
  await page.keyboard.down("ArrowUp");
  await page.keyboard.up("ArrowUp");
  await expect(page.locator(".sidebar .host")).toBeFocused();
  await page.keyboard.down("ArrowDown");
  await page.keyboard.down("ArrowDown");
  await page.keyboard.up("ArrowDown");
  await expect(rows.nth(1)).toBeFocused();
});

test("an input method's letter after the prefix is the command, and no more of it", async ({ page, context, host, faults, browserName }) => {
  test.skip(browserName !== "chromium", "only Chromium can be given an input method");
  await typed(host, page, faults);
  await tmux(page, "Shift+Digit5");
  await expect(shown(page)).toHaveCount(2);
  await tmux(page, "ArrowLeft");
  const cdp = await context.newCDPSession(page);
  const compose = (text: string) => cdp.send("Input.imeSetComposition", { text, selectionStart: text.length, selectionEnd: text.length });
  const key = (type: "rawKeyDown" | "keyUp", name: string, code: number) =>
    cdp.send("Input.dispatchKeyEvent", { type, key: name, code: "KeyZ", windowsVirtualKeyCode: code });
  await page.keyboard.press("Control+b");
  await key("rawKeyDown", "Process", 229);
  await compose("z");
  await key("keyUp", "z", 90);
  await expect(shown(page)).toHaveCount(1);
  await key("rawKeyDown", "Process", 229);
  await compose("zz");
  await key("keyUp", "z", 90);
  await cdp.send("Input.insertText", { text: "zz" });
  await expect(page.locator(".pane.focused textarea")).toHaveValue("");
  // Words composed after it are the person's own.
  for (const word of ["日本", "語"]) {
    await key("rawKeyDown", "Process", 229);
    await compose("a");
    await key("keyUp", "a", 65);
    await cdp.send("Input.insertText", { text: word });
  }
  expect(await got(host, page)).toBe("日本語done\n");
});

// A slow page may hear what is typed before the timers that follow it run.
test("words composed on a slow page arrive once each", async ({ page, context, host, faults, browserName }) => {
  test.skip(browserName !== "chromium", "only Chromium can be given an input method");
  await typed(host, page, faults);
  const cdp = await context.newCDPSession(page);
  const key = (type: "rawKeyDown" | "keyUp", name: string, code: number) =>
    cdp.send("Input.dispatchKeyEvent", { type, key: name, code: "KeyZ", windowsVirtualKeyCode: code });
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: 20 });
  const words = ["日本", "語", "中文", "한글", "かな", "漢字"];
  for (const word of [...words, ...words]) {
    await key("rawKeyDown", "Process", 229);
    await cdp.send("Input.imeSetComposition", { text: "a", selectionStart: 1, selectionEnd: 1 });
    await key("keyUp", "a", 65);
    await cdp.send("Input.insertText", { text: word });
  }
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
  expect(await got(host, page)).toBe(`${words.join("").repeat(2)}done\n`);
});

test("the prefix twice gives the program one Ctrl+B", async ({ page, host, faults }) => {
  await typed(host, page, faults);
  await tmux(page, "Control+b");
  expect(await got(host, page)).toBe("\x02done\n");
});

/** Each message 40 ms late either way. */
async function slow(page: Page): Promise<void> {
  await page.routeWebSocket(/./, (socket: WebSocketRoute) => {
    const server = socket.connectToServer();
    socket.onMessage((message) => void setTimeout(() => server.send(message), 40));
    server.onMessage((message) => void setTimeout(() => socket.send(message), 40));
  });
}

test("what is typed right after a split or a close reaches the pane that gets the keyboard", async ({ page, host, faults }) => {
  await slow(page);
  const term = await shell(host, page, faults);
  const first = await focused(page).getAttribute("data-pane");
  await tmux(page, "Shift+Digit5");
  await term.enter("echo NEW-$((1+1)) > after-split");
  await expect.poll(() => written(host, "after-split").trim()).toBe("NEW-2");
  await expect(focused(page)).not.toHaveAttribute("data-pane", first!);
  await expect(page.locator(`.pane[data-pane="${first}"] .xterm-rows`)).not.toContainText("NEW");
  await page.waitForTimeout(1100);
  await tmux(page, "x");
  await term.enter("echo OLD-$((2+2))");
  await expect(shown(page)).toHaveCount(1);
  await expect(focused(page).locator(".xterm-rows")).toContainText("OLD-4");
});

test("the mouse over a pane whose program follows it never types into the next", async ({ page, host, faults }) => {
  await slow(page);
  const term = await shell(host, page, faults);
  await term.enter("clear; printf '\\033[?1003h\\033[?1006h'; echo OPEN; cat > /dev/null");
  await term.shows(/^OPEN/m);
  const old = (await box(page, Number(await focused(page).getAttribute("data-pane"))));
  await tmux(page, "Shift+Digit5");
  await page.keyboard.type("cat > new\n");
  for (let i = 0; i < 20; i++) {
    await page.mouse.move(old.x + 20 + i * 9, old.y + 80);
    await page.waitForTimeout(10);
  }
  await page.keyboard.type("done\n");
  await expect.poll(() => written(host, "new")).toContain("done\n");
  expect(written(host, "new")).toBe("done\n");
});

test("drags a gap and a header with the pointer", async ({ page, host, faults }) => {
  await shell(host, page, faults);
  const first = Number(await focused(page).getAttribute("data-pane"));
  await tmux(page, "Shift+Digit5");
  await expect(shown(page)).toHaveCount(2);
  await expect(focused(page)).not.toHaveAttribute("data-pane", String(first));
  const second = Number(await focused(page).getAttribute("data-pane"));
  const wide = (await box(page, first)).width;
  const gap = (await page.locator(".gap").boundingBox())!;
  const drag = async (from: { x: number; y: number }, to: { x: number; y: number }) => {
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(to.x, to.y, { steps: 5 });
  };
  const middle = { x: gap.x + gap.width / 2, y: gap.y + gap.height / 2 };
  await drag(middle, { x: middle.x + 150, y: middle.y });
  await page.mouse.up();
  await expect.poll(async () => (await box(page, first)).width).toBeGreaterThan(wide + 100);
  // Escape puts a drag back.
  const moved = (await page.locator(".gap").boundingBox())!;
  const held = { x: moved.x + moved.width / 2, y: moved.y + moved.height / 2 };
  await drag(held, { x: held.x - 200, y: held.y });
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await expect.poll(async () => (await box(page, first)).width).toBeGreaterThan(wide + 100);

  const header = (await page.locator(`.pane[data-pane="${first}"] header h2`).boundingBox())!;
  const other = await box(page, second);
  await drag({ x: header.x + 5, y: header.y + 5 }, { x: other.x + other.width - 20, y: other.y + other.height / 2 });
  await page.mouse.up();
  await expect.poll(async () => (await box(page, first)).x - (await box(page, second)).x).toBeGreaterThan(0);
});

test("a narrow header cuts the folder before the name, and the host's name is readable", async ({ page, host, faults }) => {
  const term = await shell(host, page, faults);
  await term.enter("mkdir -p a-rather-long-folder-name/and-another-one && cd $_ && clear");
  await expect(focused(page).locator(".folder")).toContainText("another");
  await tmux(page, "Shift+Digit5");
  await expect(shown(page)).toHaveCount(2);
  for (const width of [1200, 1000, 900, 800]) {
    await page.setViewportSize({ width, height: 600 });
    const cut = await page.locator(".slot:not([hidden]) header").evaluateAll((headers) =>
      headers.map((header) => {
        const [name, folder] = [header.querySelector("h2")!, header.querySelector(".folder")!];
        return name.scrollWidth > name.clientWidth && folder.clientWidth > 1;
      }),
    );
    expect(cut, `at ${width}`).toEqual([false, false]);
  }
  await page.setViewportSize({ width: 1280, height: 720 });
  for (const colorScheme of ["dark", "light"] as const) {
    await page.emulateMedia({ colorScheme });
    const ratios = await page.locator(".slot:not([hidden]) .chip").evaluateAll((chips) =>
      chips.map((chip) => {
        const canvas = Object.assign(document.createElement("canvas"), { width: 1, height: 1 });
        const draw = canvas.getContext("2d", { willReadFrequently: true })!;
        /** The colour of the layers, one over the other. */
        const painted = (...colours: string[]) => {
          for (const colour of colours) {
            draw.fillStyle = colour;
            draw.fillRect(0, 0, 1, 1);
          }
          const [r, g, b] = [...draw.getImageData(0, 0, 1, 1).data].map((v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
          return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
        };
        const ground = getComputedStyle(chip.closest(".pane")!).backgroundColor;
        const { color, backgroundColor } = getComputedStyle(chip);
        const [under, text] = [painted(ground, backgroundColor), painted(color)];
        return (Math.max(under, text) + 0.05) / (Math.min(under, text) + 0.05);
      }),
    );
    for (const ratio of ratios) expect(ratio, colorScheme).toBeGreaterThanOrEqual(4.5);
  }
});

test("the key list opens at its top, scrolls by keys, and keeps the keyboard", async ({ page, host, faults }) => {
  await shell(host, page, faults);
  const dialog = page.getByRole("dialog");
  const scrolled = () => dialog.evaluate((el) => el.scrollTop);
  await tmux(page, "?");
  await expect(page.getByRole("heading", { name: "Keyboard shortcuts" })).toBeInViewport({ ratio: 1 });
  expect(await scrolled()).toBe(0);
  // All of it at 1280 by 720.
  expect(await dialog.evaluate((el) => el.scrollHeight - el.clientHeight)).toBe(0);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);

  await page.setViewportSize({ width: 480, height: 320 });
  await tmux(page, "?");
  await expect(page.getByRole("heading", { name: "Keyboard shortcuts" })).toBeInViewport({ ratio: 1 });
  expect(await scrolled()).toBe(0);
  // There at once, by each key: a glide loses the next key in Chromium.
  const most = await dialog.evaluate((el) => el.scrollHeight - el.clientHeight);
  await page.keyboard.press("ArrowDown");
  expect(await scrolled()).toBe(40);
  await page.keyboard.press("PageDown");
  expect(await scrolled()).toBeGreaterThan(150);
  await page.keyboard.press("End");
  // Firefox keeps a fraction.
  expect(Math.abs((await scrolled()) - most)).toBeLessThan(1);
  await page.keyboard.press("Home");
  expect(await scrolled()).toBe(0);
  await page.keyboard.press("Space");
  expect(await scrolled()).toBeGreaterThan(150);
  for (const key of ["PageUp", "ArrowUp"]) await page.keyboard.press(key);
  expect(await scrolled()).toBe(0);
  for (let i = 0; i < 3; i++) {
    await page.keyboard.press("Tab");
    expect(await page.evaluate(() => !!document.activeElement?.closest("dialog"))).toBe(true);
  }
  await page.keyboard.press("Shift+Tab");
  expect(await page.evaluate(() => !!document.activeElement?.closest("dialog"))).toBe(true);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await tmux(page, "?");
  await page.keyboard.press("Enter");
  await expect(dialog).toHaveCount(0);
  await expect(page.locator(".slot:not([hidden]) .term textarea")).toBeFocused();
});
