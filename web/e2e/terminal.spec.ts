// The terminal: programs, reconnecting, several pages, and what crosses the wire.
import type { Page } from "@playwright/test";
import { expect, logIn, setHidden, shell, Term, test, Wire, visit } from "./fixture.ts";

/** Numbers 1 to `last`, slowly enough to be cut off half way, then END2. */
const count = (last: number) => `clear; for i in $(seq 1 ${last}); do printf '<%d>' $i; sleep 0.01; done; echo END$((1+1))`;

/** All of them, each once and in order, whatever the lines' breaks. */
async function counted(term: Term, last: number): Promise<void> {
  await term.shows("END2");
  // Rows break anywhere in this, and hold no spaces to lose at a break.
  const printed = (await term.rows()).join("");
  const numbers = [...printed.matchAll(/<(\d+)>/g)].map((m) => Number(m[1]));
  expect(numbers).toEqual(Array.from({ length: last }, (_, i) => i + 1));
}

/** The column each of `chars` is drawn at, on the row that has them all. */
function columns(page: Page, chars: string[]): Promise<number[]> {
  return page.evaluate((chars) => {
    const rows = [...document.querySelectorAll(".slot:not([hidden]) .term .xterm-rows > div")];
    const text = (row: Element) => row.textContent!.replaceAll("\u00a0", " ");
    const ruler = rows.find((row) => text(row).startsWith("0123456789"))!;
    const left = (row: Element, char: string) => {
      const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const at = node.textContent!.indexOf(char);
        if (at < 0) continue;
        const range = document.createRange();
        range.setStart(node, at);
        range.setEnd(node, at + 1);
        return range.getBoundingClientRect().left - row.getBoundingClientRect().left;
      }
      return NaN;
    };
    const cell = left(ruler, "9") / 9;
    const row = rows.find((row) => chars.every((c) => text(row).includes(c)))!;
    return chars.map((c) => Math.round(left(row, c) / cell));
  }, chars);
}

test("typing reaches the program", async ({ page, host, faults }) => {
  const term = await shell(host, page, faults);
  await term.enter("echo typed $((6*7)) 'ä é 漢'");
  await term.shows(/^typed 42 ä é 漢$/m);
});

test("WebGL draws where the browser has it", async ({ page, host, faults, browserName }) => {
  await page.addInitScript(() => sessionStorage.setItem("test.webgl", "1"));
  await host.session();
  await logIn(page, faults, await host.web());
  await new Term(page).ready();
  const has = await page.evaluate(() => !!document.createElement("canvas").getContext("webgl2"));
  test.skip(!has, `headless ${browserName} has no WebGL 2`);
  await expect(page.locator(".slot:not([hidden]) .term .xterm-screen canvas").first()).toBeAttached();
  await expect(page.locator(".slot:not([hidden]) .term .xterm-rows")).toHaveCount(0);
});

for (const [program, start, ready, quit] of [
  ["vim", "vim -u NONE -N -n notes", "line 199", ":q\n"],
  ["htop", "htop -d 255", "Quit", "q"],
] as const) {
  test(`${program} looks the same after a reload, and the shell is back after it`, async ({ page, host, faults }) => {
    host.write("notes", Array.from({ length: 200 }, (_, i) => `line ${i}`).join("\n"));
    const wire = new Wire(page);
    const term = await shell(host, page, faults);
    await term.enter("echo under$((1+1))");
    await term.shows(/^under2$/m);
    await term.enter(start);
    if (program === "vim") await term.type("G");
    await term.shows(ready);
    await wire.quiet();
    const before = await term.look();
    await term.reload();
    await expect.poll(() => term.look()).toEqual(before);
    for (const key of quit) await page.keyboard.press(key === "\n" ? "Enter" : key);
    await term.shows(/^under2$/m);
  });
}

test("colours and newer emoji are the same after a reload", async ({ page, host, faults }) => {
  const term = await shell(host, page, faults);
  await term.enter(
    String.raw`clear; printf '\e[31mred\e[0m plain \e[44;93mboth\e[0m \e[38;5;208morange\e[38;2;10;200;90m rgb\e[0m\n0123456789\n🫠y 漢z\n'`,
  );
  await term.shows(/^0123456789$/m);
  await term.shows(/^\$$/m);
  await expect.poll(() => columns(page, ["y", "z"])).toEqual([2, 6]);
  const look = await term.look();
  await term.reload();
  await expect.poll(() => term.look()).toEqual(look);
  expect(await columns(page, ["y", "z"])).toEqual([2, 6]);
});

/** For each row of the screen with a red cell, the column of the first. */
async function redColumns(page: Page, rows: number, cols: number): Promise<number[]> {
  const png = (await page.locator(".slot:not([hidden]) .term .xterm-screen").screenshot()).toString("base64");
  return page.evaluate(
    async ([png, rows, cols]) => {
      const bytes = Uint8Array.from(atob(png), (c) => c.charCodeAt(0));
      const image = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
      const canvas = new OffscreenCanvas(image.width, image.height).getContext("2d")!;
      canvas.drawImage(image, 0, 0);
      const columns: number[] = [];
      for (let row = 0; row < rows; row++) {
        const line = canvas.getImageData(0, Math.floor(((row + 0.5) * image.height) / rows), image.width, 1).data;
        for (let x = 0; x < image.width; x++) {
          const [r, g, b] = line.subarray(4 * x, 4 * x + 3);
          if (r! > 150 && g! < 40 && b! < 40) {
            columns.push(Math.round((x * cols) / image.width));
            break;
          }
        }
      }
      return columns;
    },
    [png, rows, cols] as const,
  );
}

// The element renderer, which the other tests read, draws some emoji sequences
// as one glyph; what people see is WebGL's, which only a picture can show.
test("text after flags and newer emoji is at the right column, also after a reload", async ({ page, host, faults, browserName }) => {
  await page.addInitScript(() => sessionStorage.setItem("test.webgl", "1"));
  await host.session();
  await logIn(page, faults, await host.web());
  const term = new Term(page);
  await term.ready();
  const has = await page.evaluate(() => !!document.createElement("canvas").getContext("webgl2"));
  test.skip(!has, `headless ${browserName} has no WebGL 2`);
  // A red cell after each: a flag's two letters (4 columns), a Unicode 14 emoji
  // (2), a thumb and its tone (4), a family joined (6), a wide character (2).
  host.write("show", "\x1b[2J\x1b[H" + ["🇩🇪", "🫠", "👍🏽", "👨\u200d👩\u200d👧", "漢"].map((c) => `${c}\x1b[41m \x1b[0m\r\n`).join(""));
  const size = async () => {
    await term.page.keyboard.type("stty size >size\r");
    await expect.poll(() => host.read("size").trim()).toMatch(/^\d+ \d+$/);
    return host.read("size").trim().split(" ").map(Number) as [number, number];
  };
  host.write("size", "");
  const [rows, cols] = await size();
  await term.enter("clear; cat show; sleep 100");
  const red = () => redColumns(page, rows, cols);
  await expect.poll(red).toEqual([4, 2, 4, 6, 2]);
  await term.reload();
  await expect.poll(red).toEqual([4, 2, 4, 6, 2]);
});

test("several lines are pasted as they are", async ({ page, host, faults }) => {
  const term = await shell(host, page, faults);
  // Copied with the keys, as a person would, then pasted into `cat`.
  await page.evaluate(() => {
    const from = document.body.appendChild(document.createElement("textarea"));
    from.id = "from";
    from.value = "one two\n  three\nfour\n";
    from.select();
    from.focus();
  });
  await page.keyboard.press("ControlOrMeta+c");
  await page.evaluate(() => document.getElementById("from")!.remove());
  await page.locator(".slot:not([hidden]) .term .xterm-screen").click();
  await term.enter("clear; echo ready; cat > pasted; echo got$((1+1))");
  // By then the shell has given the terminal to `cat`, brackets and all.
  await term.shows(/^ready$/m);
  await page.keyboard.press("Shift+Insert");
  await term.shows(/^four$/m);
  await page.keyboard.press("Control+d");
  await term.shows(/^got2$/m);
  expect(host.read("pasted")).toBe("one two\n  three\nfour\n");
});

/** Puts `text` on the clipboard, copied with the keys, and gets back to the terminal. */
async function copy(page: Page, text: string): Promise<void> {
  await page.evaluate((text) => {
    const from = document.body.appendChild(document.createElement("textarea"));
    from.id = "from";
    from.value = text;
    from.select();
    from.focus();
  }, text);
  await page.keyboard.press("ControlOrMeta+c");
  await page.evaluate(() => document.getElementById("from")!.remove());
  await page.locator(".slot:not([hidden]) .term .xterm-screen").click();
}

for (const name of ["bash", "zsh"]) {
  test(`${name} holds a paste with control characters until Return`, async ({ page, host, faults }) => {
    const term = await shell(host, page, faults);
    if (name === "zsh") {
      await term.enter("clear; zsh");
      await term.shows(/^%/m);
    }
    await copy(page, "echo he\x03ld\x1c$((1+1))\necho more$((2+1))");
    await page.keyboard.press("Shift+Insert");
    // Both lines wait at the prompt, and neither has run.
    await term.shows("more$((2+1))");
    expect(await term.text()).not.toMatch(/^(held2|more3)$/m);
    await page.keyboard.press("Enter");
    await term.shows(/^held2\nmore3$/m);
  });
}

test("a paste cannot end itself early", async ({ page, host, faults }) => {
  const term = await shell(host, page, faults);
  await copy(page, "one\x1b[201~two\u009b201~\x03\x1c\tthree\n");
  // `cat` is given the brackets too, as a program that asks for them is.
  await term.enter("clear; printf '\\e[?2004h'; echo ready; cat > pasted; echo got$((1+1))");
  await term.shows(/^ready$/m);
  await page.keyboard.press("Shift+Insert");
  await term.shows("three");
  // One ends the line that the closing bracket is on, one the input.
  await page.keyboard.press("Control+d");
  await page.keyboard.press("Control+d");
  await term.shows(/got2$/m);
  expect(host.read("pasted")).toBe("\x1b[200~one[201~two201~\tthree\n\x1b[201~");
});

for (const what of ["web", "server"] as const) {
  test(`foo ${what} killed and restarted in the middle of output`, async ({ page, host, faults }) => {
    const term = await shell(host, page, faults);
    await term.enter(count(400));
    await term.shows("<50>");
    faults.endsWeb = what === "web";
    await host.crash(what);
    await expect(page.locator(".sidebar.lost")).toBeVisible();
    if (what === "web") await host.web();
    else {
      await host.run(["server", "start"]);
      // `foo web` does not watch for a server: the page asks when there is reason to.
      await page.evaluate(() => dispatchEvent(new Event("online")));
    }
    await expect(page.locator(".sidebar:not(.lost)")).toBeVisible();
    await counted(term, 400);
    await term.enter("echo still$((1+1))");
    await term.shows(/^still2$/m);
  });
}

test("two pages of different sizes: the one in use sets the size", async ({ page, context, host, faults }) => {
  const term = await shell(host, page, faults);
  // Each asks under its own name, as both show what the other printed.
  let asked = 0;
  const size = async (on: Term) => {
    const line = new RegExp(`^size${++asked} (\\d+) \\d+$`, "m");
    await on.enter(`clear; echo size${asked} $(stty size)`);
    await on.shows(line);
    return Number(line.exec(await on.text())![1]);
  };
  const large = await size(term);
  const second = await context.newPage();
  await second.setViewportSize({ width: 800, height: 420 });
  await visit(second, new URL(page.url()).origin);
  const other = new Term(second);
  await other.ready();
  const small = await size(other);
  expect(small).toBeLessThan(large);
  // The first page follows, and takes the pane back by being typed into.
  await expect.poll(() => term.rows().then((r) => r.length)).toBe(small);
  expect(await size(term)).toBe(large);
  await expect.poll(() => other.rows().then((r) => r.length)).toBe(large);
});

test("only the page in use reports the focus", async ({ page, context, host, faults }) => {
  const term = await shell(host, page, faults);
  await term.enter(String.raw`clear; stty -echo -icanon; printf '\e[?1004hready\n'; cat -v`);
  await term.shows(/^ready$/m);
  const reports = async (on: Term) => ((await on.rows()).join("").match(/\^\[\[[IO]/g) ?? []).map((r) => r.at(-1)).join("");
  const list = (on: Page) => on.keyboard.press("Shift+Alt+S");
  const back = (on: Page) => on.locator(".slot:not([hidden]) .term .xterm-screen").click();

  await list(page);
  await back(page);
  await expect.poll(() => reports(term)).toBe("OI");

  const second = await context.newPage();
  await second.setViewportSize({ width: 900, height: 500 });
  await visit(second, new URL(page.url()).origin);
  const other = new Term(second);
  await other.ready();
  // One report, for the screen it has just been given.
  await expect.poll(() => reports(other)).toBe("OII");
  await expect.poll(() => term.rows().then((r) => r.length)).toBeLessThan(30);

  // The first page is not in use: leaving its terminal says nothing.
  // No key here: pressing one would be using the page.
  await page.evaluate(() => (document.activeElement as HTMLElement).blur());
  await list(second);
  await back(second);
  await expect.poll(() => reports(other)).toBe("OIIOI");
  // Back to the first: one report, not two.
  await back(page);
  await expect.poll(() => reports(term)).toBe("OIIOII");
  await term.reload();
  await expect.poll(() => reports(term)).toBe("OIIOIII");
  // Anything else on its way has arrived once what is typed now shows.
  await term.type("end");
  await term.shows("end");
  expect(await reports(term)).toBe("OIIOIII");
});

test("the list, the menu and the dialog work by keyboard", async ({ page, host, faults }) => {
  const term = await shell(host, page, faults);
  await term.enter("echo first$((1+1))");
  await term.shows("first2");
  // Something is running in it, so ending it asks.
  await term.enter("sleep 600");
  // The host tells of it at most a second later.
  await expect(page.locator(".pane.focused h2")).toHaveText("sleep");
  await page.keyboard.press("Shift+Alt+N");
  const rows = page.locator(".row");
  await expect(rows).toHaveCount(2);
  await expect(page.locator(".row").nth(1)).toHaveAttribute("aria-current", "true");
  await term.ready();
  await expect.poll(() => term.text()).not.toContain("first2");

  await page.keyboard.press("Shift+Alt+S");
  await expect(rows.nth(1)).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(rows.nth(0)).toBeFocused();
  await page.keyboard.press("Enter");
  await term.ready();
  await term.shows("first2");

  await page.keyboard.press("Shift+Alt+S");
  await page.keyboard.press("Shift+F10");
  await expect(page.getByRole("menuitem", { name: "Rename" })).toBeFocused();
  await page.keyboard.press("ArrowDown");
  const end = page.getByRole("menuitem", { name: "End session" });
  await expect(end).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(rows.nth(0)).toBeFocused();
  await page.keyboard.press("Shift+F10");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(dialog).toHaveCount(0);
  await expect(rows.nth(0)).toBeFocused();
  await page.keyboard.press("Shift+F10");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  // The dialog comes once the host has answered.
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(dialog.getByRole("button", { name: "End" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(rows).toHaveCount(1);
  // The ended session was the one shown: the keyboard goes to the next's terminal.
  await term.ready();
});

test("a page hidden for 10 s stops streaming, and catches up when shown", async ({ page, host, faults }) => {
  const wire = new Wire(page);
  const term = await shell(host, page, faults);
  await term.enter("clear; i=0; while [ ! -e stop ]; do i=$((i+1)); echo tick $i; sleep 0.2; done; echo stopped$((1+1))");
  await term.shows("tick 1");
  const hidden = Date.now();
  await setHidden(page, true);
  // The program never pauses for a second: only the page can make this quiet.
  await wire.quiet();
  expect(Date.now() - hidden).toBeGreaterThan(10_000);
  const last = Number((await term.text()).match(/tick (\d+)/g)!.at(-1)!.slice(5));
  host.write("stop", "");
  await setHidden(page, false);
  await term.shows(/^stopped2$/m);
  const now = Number((await term.text()).match(/tick (\d+)/g)!.at(-1)!.slice(5));
  expect(now).toBeGreaterThan(last);
});

test("20 s idle sends nothing either way", async ({ page, host, faults }) => {
  const wire = new Wire(page);
  await shell(host, page, faults);
  await wire.quiet();
  const [up, down] = [wire.up.length, wire.down.length];
  expect(up).toBeGreaterThan(0);
  await page.waitForTimeout(20_000);
  expect([wire.up.length, wire.down.length]).toEqual([up, down]);
});
