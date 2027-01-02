// The password field: where it appears and where not, that what is typed into
// it reaches the program that asked and nothing else, and that it never
// navigates. Real sudo, sudo-rs and ssh run beside `foo` in the container.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import type { Page } from "@playwright/test";
import { expect, type Faults, type Host, PASSWORD, shell, type Term, test, USER, Wire, WHO } from "./fixture.ts";

const field = (page: Page) => page.getByLabel(`Password for ${WHO}`);
const form = (page: Page) => page.locator("form.ask");
const note = (page: Page) => page.locator("form.ask [role=status]");

/** What a program says it got: never the text itself. */
const digest = (text: string) => `${Buffer.byteLength(text)} ${createHash("sha256").update(text).digest("hex").slice(0, 16)}`;

/** `ask.py PROMPT...` reads a password for each prompt and prints what it got. */
const ASK = `
import getpass, hashlib, sys
for prompt in sys.argv[1:]:
    p = getpass.getpass(prompt + ": ").encode()
    print("got", len(p), hashlib.sha256(p).hexdigest()[:16])
`;

/** The shell, with `ask.py` and a count of every field that ever appears. */
async function ready(host: Host, page: Page, faults: Faults): Promise<Term> {
  host.write("ask.py", ASK);
  await page.addInitScript(() => {
    const seen = window as unknown as { fields: number };
    seen.fields = 0;
    new MutationObserver((changes) => {
      for (const node of changes.flatMap((c) => [...c.addedNodes])) {
        if (node instanceof Element && (node.matches("form.ask") || node.querySelector("form.ask"))) seen.fields++;
      }
    }).observe(document, { childList: true, subtree: true });
  });
  return shell(host, page, faults);
}
const appeared = (page: Page) => page.evaluate(() => (window as unknown as { fields: number }).fields);

/** Waits for the field with the keyboard, and sends `value` from it. */
async function answer(page: Page, value: string): Promise<void> {
  await expect(field(page)).toBeFocused();
  await field(page).fill(value);
  await page.keyboard.press("Enter");
}

/** Nothing of `canary` on the screen or in the shell's history. */
async function nowhere(host: Host, term: Term, canary: string): Promise<void> {
  // Once this shows, so does whatever reached the terminal before it.
  await term.enter("echo mark$((1+1))");
  await term.shows(/^mark2$/m);
  expect(await term.text()).not.toContain(canary);
  await term.enter("clear; history -w history; echo wrote$((1+1))");
  await term.shows(/^wrote2$/m);
  expect(host.read("history")).toContain("history -w history");
  expect(host.read("history")).not.toContain(canary);
}

test("getpass: the field takes the keyboard, and the program gets what was typed", async ({ page, host, faults }) => {
  const term = await ready(host, page, faults);
  const secret = "pass word 🫠 é";
  await term.enter("clear; python3 ask.py Password");
  await answer(page, secret);
  await term.shows(`got ${digest(secret)}`);
  await expect(form(page)).toHaveCount(0);
  await expect(page.locator(".slot:not([hidden]) .term textarea")).toBeFocused();
  expect(await term.text()).not.toContain(secret);
});

test("read -s", async ({ page, host, faults }) => {
  const term = await ready(host, page, faults);
  await term.enter('clear; IFS= read -rs x; printf %s "$x" >x; echo end$((1+1))');
  await answer(page, "read me quietly");
  await term.shows("end2");
  expect(host.read("x")).toBe("read me quietly");
});

for (const sudo of ["sudo", "sudo-rs"]) {
  test(`${sudo}: a wrong password, then the right one`, async ({ page, host, faults }) => {
    const term = await ready(host, page, faults);
    await term.enter(`clear; ${sudo} -k; ${sudo} id -u`);
    await answer(page, "not the password");
    // The next prompt has its field without being asked for.
    await expect(page.locator(".slot:not([hidden]) .term")).toContainText(/try again|incorrect|Authentication failed/i);
    await expect(field(page)).toHaveValue("");
    await answer(page, PASSWORD);
    await term.shows(/^0$/m);
    await expect(form(page)).toHaveCount(0);
  });
}

test("ssh", async ({ page, host, faults }) => {
  const term = await ready(host, page, faults);
  await term.enter(
    `clear; ssh -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o PubkeyAuthentication=no -o LogLevel=ERROR ${USER}@127.0.0.1 'echo over$((1+1))'`,
  );
  await answer(page, PASSWORD);
  await term.shows(/^over2$/m);
});

test("no field at bash, zsh, vim, htop or a flood", async ({ page, host, faults }) => {
  const wire = new Wire(page);
  const term = await ready(host, page, faults);
  // The host looks when output pauses: each pauses here for long enough.
  await wire.quiet();
  await term.enter("zsh");
  await term.shows(/^%/m);
  await wire.quiet();
  await term.enter("exit");
  // Typed ahead of the shell's return, a command may be lost.
  await term.shows(/% exit\n\$$/);
  await term.enter("vim -u NONE -N -n notes");
  await term.shows("~");
  await wire.quiet();
  await term.type("iwords");
  await wire.quiet();
  await page.keyboard.press("Escape");
  await term.type(":q!\n");
  await term.shows(/notes\n\$$/);
  await term.enter("htop -d 5");
  await term.shows("Quit");
  // htop draws again and again: several of its pauses are to pass.
  await page.waitForTimeout(1500);
  await term.type("q");
  await term.shows(/htop -d 5\n\$$/);
  await term.enter("clear; seq 1 300000; echo flooded$((1+1))");
  await term.shows(/^flooded2$/m);
  await wire.quiet();
  expect(await appeared(page)).toBe(0);
  // And it would have: the host has been telling all along.
  await term.enter("read -s x");
  await expect(field(page)).toBeFocused();
  expect(await appeared(page)).toBe(1);
});

test("a field filled when its prompt ends is emptied, and Return sends nothing", async ({ page, host, faults }) => {
  const term = await ready(host, page, faults);
  await term.enter("clear; read -s -t 2 x; echo \"[$x]\"");
  await expect(field(page)).toBeFocused();
  await field(page).fill("canaryfilled");
  await expect(note(page)).toHaveText("The program stopped asking. Nothing was sent.");
  await expect(field(page)).toHaveValue("");
  await expect(field(page)).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(form(page)).toHaveCount(0);
  await expect(page.locator(".slot:not([hidden]) .term textarea")).toBeFocused();
  await nowhere(host, term, "canaryfilled");
});

/** Lets what the host sends be held back from the page for a while. */
async function holdable(page: Page): Promise<{ hold(): void; release(): void }> {
  let held: (string | Buffer)[] | undefined;
  let send = (_: string | Buffer) => {};
  await page.routeWebSocket(/\/ws$/, (socket) => {
    const host = socket.connectToServer();
    send = (message) => socket.send(message);
    socket.onMessage((message) => host.send(message));
    host.onMessage((message) => (held ? held.push(message) : send(message)));
  });
  return {
    hold: () => void (held = []),
    release: () => {
      held!.forEach(send);
      held = undefined;
    },
  };
}

// The page has not heard that the prompt is over when Return is pressed. The
// host may have, where the program printed and went quiet; where it goes on
// printing, only the look right before writing can tell.
for (const [then, first, step] of [
  ["prints and goes quiet", "echo over", "sleep 0.5"],
  ["goes on printing", ":", "printf .; sleep 0.01"],
] as const) {
  test(`Return just after a prompt ended, unheard, where the program ${then}`, async ({ page, host, faults }) => {
    const frames = await holdable(page);
    const term = await ready(host, page, faults);
    await term.enter(`clear; read -s -t 2 x; echo "[$x]" >out; ${first}; while [ ! -e stop ]; do ${step}; done`);
    await expect(field(page)).toBeFocused();
    await field(page).fill("canaryraced");
    frames.hold();
    await expect.poll(() => existsSync(host.file("out")) && host.read("out").trim(), { intervals: [50] }).toBe("[]");
    await page.keyboard.press("Enter");
    frames.release();
    await expect(note(page)).toHaveText("The program stopped asking. Nothing was sent.");
    await page.keyboard.press("Enter");
    await expect(form(page)).toHaveCount(0);
    host.write("stop", "");
    await nowhere(host, term, "canaryraced");
  });
}

test("what is typed while a prompt times out reaches nothing", async ({ page, host, faults }) => {
  const term = await ready(host, page, faults);
  await term.enter("clear; read -s -t 2 x");
  await expect(field(page)).toBeFocused();
  // Typing goes on through the timeout and well past it.
  await page.keyboard.type("Q".repeat(40), { delay: 100 });
  await expect(note(page)).toHaveText("The program stopped asking. Nothing was sent.");
  await page.keyboard.press("Enter");
  await expect(form(page)).toHaveCount(0);
  await nowhere(host, term, "QQ");
});

for (const close of ["Enter", "Escape"]) {
  test(`an empty field with the keyboard stays after its prompt until ${close}`, async ({ page, host, faults }) => {
    const term = await ready(host, page, faults);
    await term.enter("clear; read -s -t 1 x");
    await expect(note(page)).toHaveText("The program stopped asking. Nothing was sent.");
    await expect(field(page)).toBeFocused();
    await page.keyboard.press(close);
    await expect(form(page)).toHaveCount(0);
    await expect(page.locator(".slot:not([hidden]) .term textarea")).toBeFocused();
    await term.enter("echo back$((1+1))");
    await term.shows(/^back2$/m);
  });
}

test("one prompt straight after another gets a field of its own", async ({ page, host, faults }) => {
  const term = await ready(host, page, faults);
  await term.enter("clear; python3 ask.py First Second");
  await answer(page, "the first one");
  await term.shows("Second:");
  await expect(field(page)).toHaveValue("");
  await answer(page, "and the second");
  await term.shows(`got ${digest("and the second")}`);
  await term.shows(`got ${digest("the first one")}`);
});

test("new password, typed twice, as passwd asks", async ({ page, host, faults }) => {
  const term = await ready(host, page, faults);
  await term.enter("clear; python3 ask.py 'New password' 'Retype new password'");
  await answer(page, "fresh and long");
  await term.shows("Retype new password:");
  await answer(page, "fresh and long");
  await expect.poll(async () => (await term.text()).split(`got ${digest("fresh and long")}`).length).toBe(3);
});

test("no way of submitting the field navigates", async ({ page, host, faults }) => {
  const term = await ready(host, page, faults);
  let navigations = 0;
  page.on("framenavigated", () => navigations++);
  await term.enter("clear; python3 ask.py One Two Three");
  await expect(field(page)).toBeFocused();
  // Skips the handler: nothing is sent, and the program still waits.
  await field(page).fill("kept");
  // Firefox throws for a `dialog` form with no dialog around it.
  await form(page).evaluate((f: HTMLFormElement) => {
    try {
      f.submit();
    } catch {
      // It goes nowhere either way.
    }
  });
  await expect(field(page)).toHaveValue("kept");
  await form(page).evaluate((f: HTMLFormElement) => f.requestSubmit());
  await term.shows(`got ${digest("kept")}`);
  await term.shows("Two:");
  await expect(field(page)).toBeFocused();
  await field(page).fill("clicked");
  await form(page).locator("button").evaluate((b: HTMLButtonElement) => b.click());
  await term.shows(`got ${digest("clicked")}`);
  await term.shows("Three:");
  await answer(page, "returned");
  await term.shows(`got ${digest("returned")}`);
  expect(navigations).toBe(0);
});

test("a field opened by hand becomes checked when a prompt arrives", async ({ page, host, faults }) => {
  execFileSync("mkfifo", [host.file("gate")]);
  const term = await ready(host, page, faults);
  await term.enter('clear; cat gate; read -rsp "Value: " x; printf %s "$x" >x; echo end$((1+1))');
  await page.keyboard.press("Shift+Alt+P");
  const warning = page.getByText("Foo can't check this prompt.");
  await expect(warning).toBeVisible();
  await field(page).fill("typed early");
  host.write("gate", "");
  await expect(warning).toHaveCount(0);
  // Nothing begun before the prompt may go to it.
  await expect(field(page)).toHaveValue("");
  await expect(note(page)).toHaveText("Start again: what you had typed was cleared.");
  await answer(page, "typed at the prompt");
  await term.shows("end2");
  expect(host.read("x")).toBe("typed at the prompt");
});

test("a session that ends under its open field", async ({ page, host, faults }) => {
  const term = await ready(host, page, faults);
  const other = await host.session();
  await expect(page.locator(".row")).toHaveCount(2);
  const first = (await host.json<{ panes: { pane: number }[] }>("ls")).panes.find((p) => p.pane !== other)!.pane;
  await term.enter("clear; read -s x");
  await expect(field(page)).toBeFocused();
  await field(page).fill("canaryended");
  await host.run(["kill", String(first)]);
  await expect(note(page)).toHaveText("The session ended. Nothing was sent.");
  await expect(field(page)).toHaveValue("");
  // The other session's terminal gets nothing while the field is there.
  await page.keyboard.type("canarytyped");
  await page.keyboard.press("Enter");
  await expect(form(page)).toHaveCount(0);
  await term.ready();
  await term.shows(/^\$$/m);
  await nowhere(host, term, "canary");
});

test("Ctrl-C closes the field and reaches the program", async ({ page, host, faults }) => {
  const term = await ready(host, page, faults);
  await term.enter("clear; python3 ask.py Password");
  await expect(field(page)).toBeFocused();
  await field(page).fill("canaryinterrupted");
  await page.keyboard.press("Control+c");
  await expect(form(page)).toHaveCount(0);
  await term.shows("KeyboardInterrupt");
  await expect(page.locator(".slot:not([hidden]) .term textarea")).toBeFocused();
  await nowhere(host, term, "canaryinterrupted");
});
