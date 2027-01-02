import { create } from "@bufbuild/protobuf";
import { signal } from "@preact/signals";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Attached_Mode, PaneInfoSchema } from "./gen/foo_pb.ts";
import { PaneStream } from "./pane.ts";
import { placement, SecretPrompt } from "./secret.ts";
import { connection, FakeView } from "./testing.ts";
import type { ClientEvents } from "./wire/client.ts";

beforeEach(() => {
  vi.stubGlobal("requestAnimationFrame", () => 1);
  vi.stubGlobal("cancelAnimationFrame", () => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const bytes = (text: string) => new TextEncoder().encode(text);
const ENDED = "The program stopped asking. Nothing was sent.";

/** A field on screen with the keyboard, and what is typed into it. */
function holding(prompt: SecretPrompt, text = "") {
  const field = { text, focused: () => false, held: () => true, filled: () => field.text !== "", clear: () => void (field.text = "") };
  prompt.field = field;
  return field;
}

const STOPPED = ENDED;
const GONE = "The session ended. Nothing was sent.";
const LOST = "The connection was lost. Nothing was sent.";

/** A prompt for a pane that is on screen. */
async function shown(more: { canCheckSecret?: boolean; asksSecret?: boolean } = {}) {
  const view = new FakeView();
  const pane = new PaneStream(3, view);
  const events: ClientEvents = { attached: (a, id) => pane.attached(a, id), output: (_, b) => pane.output(b), snapshot: (_, b) => pane.snapshot(b) };
  const info = signal(create(PaneInfoSchema, { pane: 3, canCheckSecret: true, ...more }));
  const prompt = new SecretPrompt(pane, info);
  const connect = async () => {
    const server = connection(events);
    pane.attach(server.client);
    await vi.waitFor(() => expect(server.all("attach")).toHaveLength(1));
    server.say({ case: "attached", value: { pane: 3, mode: Attached_Mode.SCREEN_TEXT, cols: 80, rows: 24 } }, server.all("attach")[0]!.id);
    server.snapshot(3, "");
    await vi.waitFor(() => expect(pane.state.value).toBe("live"));
    return server;
  };
  const server = await connect();
  const asks = (asksSecret: boolean) => void (info.value = { ...info.value, asksSecret });
  const secrets = () => server.all("sendSecret").map((s) => new TextDecoder().decode(s.value));
  const inputs = () => server.sent.flatMap((m) => ("input" in m ? [m.input] : []));
  const done = () => server.say({ case: "done", value: {} }, server.all("sendSecret").at(-1)!.id);
  const fail = (code: string) => server.say({ case: "error", value: { code } }, server.all("sendSecret").at(-1)!.id);
  const focuses = () => view.log.filter((l) => l === "focus").length;
  return { view, pane, info, prompt, server, connect, asks, secrets, inputs, done, fail, focuses };
}

it("opens when asked and closes when it ends", async () => {
  const { prompt, asks, pane } = await shown();
  expect(prompt.open.value).toBeUndefined();
  asks(true);
  expect(prompt.open.value).toBe("checked");
  expect(prompt.takes).toBe(true);
  asks(false);
  expect(prompt.open.value).toBeUndefined();
  asks(true);
  pane.ended();
  expect(prompt.open.value).toBeUndefined();
});

it("opens for a pane already asking when it attaches", async () => {
  const { prompt } = await shown({ asksSecret: true });
  expect(prompt.open.value).toBe("checked");
});

it("closes when the connection is lost, and opens again if still asked", async () => {
  const { prompt, asks, pane, connect } = await shown();
  asks(true);
  pane.offline();
  expect(prompt.open.value).toBeUndefined();
  await connect();
  expect(prompt.open.value).toBe("checked");
});

it("takes the keyboard only if the terminal had it", async () => {
  const { prompt, view, asks } = await shown();
  view.keyboard = false;
  asks(true);
  expect(prompt.takes).toBe(false);
});

it("gives the keyboard back to the terminal", async () => {
  const { prompt, asks, focuses, done } = await shown();
  asks(true);
  prompt.cancel();
  expect(prompt.open.value).toBeUndefined();
  expect(focuses()).toBe(1);
  asks(false);
  asks(true);
  holding(prompt);
  void prompt.submit("x");
  done();
  await vi.waitFor(() => expect(prompt.open.value).toBeUndefined());
  expect(focuses()).toBe(2);
});

it("leaves the keyboard where it is when it is elsewhere", async () => {
  const { prompt, asks, focuses } = await shown();
  asks(true);
  holding(prompt).held = () => false;
  asks(false);
  expect(focuses()).toBe(0);
});

it("stays away when typing had already begun", async () => {
  const { prompt, asks } = await shown();
  prompt.typed(bytes("sudo x\r"));
  prompt.typed(bytes("hun"));
  asks(true);
  expect(prompt.open.value).toBeUndefined();
  asks(false);
  prompt.typed(bytes("ter2\r"));
  asks(true);
  expect(prompt.open.value).toBe("checked");
});

it("forgets what was typed at Return, Ctrl-C and Ctrl-D, and does not count mouse reports", async () => {
  const { prompt, asks } = await shown();
  for (const typed of ["a\r", "a\x03", "a\x04", "\x1b[<0;3;4M", "\x1b[M !!", ""]) {
    asks(false);
    prompt.typed(bytes(typed));
    asks(true);
    expect(prompt.open.value, JSON.stringify(typed)).toBe("checked");
  }
  asks(false);
  prompt.typed(bytes("a\rb"));
  asks(true);
  expect(prompt.open.value).toBeUndefined();
});

it("sends exactly the value", async () => {
  const { prompt, asks, secrets, inputs } = await shown();
  asks(true);
  void prompt.submit(" pä55 wörd \n");
  void prompt.submit("again");
  expect(secrets()).toEqual([" pä55 wörd "]);
  expect(inputs()).toEqual([]);
});

it("opens again for a second prompt that no event announced, once output is quiet", async () => {
  const { prompt, asks, done } = await shown();
  asks(true);
  void prompt.submit("one");
  vi.useFakeTimers();
  done();
  await vi.advanceTimersByTimeAsync(1000);
  expect(prompt.open.value).toBeUndefined();
  prompt.printed();
  await vi.advanceTimersByTimeAsync(200);
  prompt.printed();
  await vi.advanceTimersByTimeAsync(200);
  expect(prompt.open.value).toBeUndefined();
  await vi.advanceTimersByTimeAsync(100);
  expect(prompt.open.value).toBe("checked");
});

it("stays closed after output when the program stopped asking, or after Esc", async () => {
  const { prompt, asks, done } = await shown();
  asks(true);
  void prompt.submit("one");
  vi.useFakeTimers();
  done();
  await vi.advanceTimersByTimeAsync(0);
  prompt.printed();
  asks(false);
  await vi.advanceTimersByTimeAsync(1000);
  expect(prompt.open.value).toBeUndefined();
  asks(true);
  prompt.cancel();
  prompt.printed();
  await vi.advanceTimersByTimeAsync(1000);
  expect(prompt.open.value).toBeUndefined();
});

it("says so when the program stopped asking", async () => {
  const { prompt, asks, fail, secrets } = await shown();
  asks(true);
  void prompt.submit("pw");
  // The event comes first: the field stays for the answer.
  asks(false);
  expect(prompt.open.value).toBe("checked");
  fail("secret_ended");
  await vi.waitFor(() => expect(prompt.note.value).toBe(ENDED));
  expect(prompt.open.value).toBe("checked");
  expect(secrets()).toHaveLength(1);
  asks(true);
  expect(prompt.note.value).toBe("");
});

it.each([
  ["secret_invalid", "Nothing was sent: it's empty, too long or has control characters."],
  ["secret_unsupported", "Nothing was sent: this pane can't check its prompt."],
  ["not_attached", "Nothing was sent: the pane isn't attached."],
])("says why after %s", async (code, why) => {
  const { prompt, asks, fail } = await shown();
  asks(true);
  void prompt.submit("pw");
  fail(code);
  await vi.waitFor(() => expect(prompt.note.value).toBe(why));
});

it("says that the connection was lost under a send", async () => {
  const { prompt, asks, pane, server } = await shown();
  asks(true);
  const sending = prompt.submit("pw");
  server.client.close();
  pane.offline();
  await sending;
  expect(prompt.note.value).toBe("The connection was lost, so the password may not have been sent.");
  expect(prompt.open.value).toBe("checked");
});

it("keeps the value nowhere after closing", async () => {
  const { prompt, asks, done, view, server } = await shown();
  const logged = vi.spyOn(console, "log");
  asks(true);
  void prompt.submit("hunter2");
  done();
  await vi.waitFor(() => expect(prompt.open.value).toBeUndefined());
  const signals = [prompt.open.value, prompt.note.value];
  expect(JSON.stringify([signals, view.log, prompt, Object.keys(server)], (k, v) => (k === "pane" ? 0 : v))).not.toContain("hunter2");
  expect(logged).not.toHaveBeenCalled();
});

it("Ctrl-C and Ctrl-D reach the program", async () => {
  const { prompt, asks, inputs, focuses } = await shown();
  asks(true);
  prompt.interrupt("\x03");
  expect(prompt.open.value).toBeUndefined();
  asks(false);
  asks(true);
  prompt.interrupt("\x04");
  expect(inputs()).toEqual(["\x03", "\x04"]);
  expect(focuses()).toBe(2);
});

it("by hand it warns and sends as typing", async () => {
  const { prompt, secrets, inputs } = await shown({ canCheckSecret: false, asksSecret: true });
  expect(prompt.open.value).toBeUndefined();
  prompt.openByHand();
  expect(prompt.open.value).toBe("unchecked");
  expect(prompt.takes).toBe(true);
  await prompt.submit("pw\n");
  expect(inputs()).toEqual(["pw\r"]);
  expect(secrets()).toEqual([]);
  expect(prompt.open.value).toBeUndefined();
});

it("by hand at a prompt it can check, checks", async () => {
  const { prompt, asks } = await shown();
  asks(true);
  prompt.cancel();
  prompt.openByHand();
  expect(prompt.open.value).toBe("checked");
});

it("another pane's prompt opens nothing", async () => {
  const other = await shown();
  const { prompt } = await shown();
  other.asks(true);
  expect(prompt.open.value).toBeUndefined();
});

it("does nothing once disposed", async () => {
  const { prompt, asks } = await shown();
  asks(true);
  prompt.dispose();
  expect(prompt.open.value).toBeUndefined();
  asks(false);
  asks(true);
  expect(prompt.open.value).toBeUndefined();
});

it("sits below the cursor's line, or above it, and inside the card", () => {
  const room = { width: 600, height: 400 };
  const field = { width: 260, height: 80 };
  expect(placement({ x: 100, y: 50, height: 17 }, room, field)).toEqual({ left: 100, top: 71 });
  expect(placement({ x: 590, y: 380, height: 17 }, room, field)).toEqual({ left: 336, top: 296 });
  // Too little room either way: the side with more, never over the line.
  expect(placement({ x: 0, y: 40, height: 17 }, { width: 200, height: 100 }, field)).toEqual({ left: 4, top: 61 });
});

it.each([
  ["the prompt ends", STOPPED, (s: Shown) => s.asks(false)],
  ["the pane ends", GONE, (s: Shown) => s.pane.ended()],
  ["the connection is lost", LOST, (s: Shown) => s.pane.offline()],
])("keeps a field holding text when %s", async (_, why, lose) => {
  const s = await shown();
  s.asks(true);
  const field = holding(s.prompt, "half");
  lose(s);
  expect([field.text, s.prompt.open.value, s.prompt.note.value]).toEqual(["", "checked", why]);
  expect(s.pane.holding).toBe(true);
  expect(s.focuses()).toBe(0);
  field.text = "the rest";
  await s.prompt.submit("the rest");
  expect([s.prompt.open.value, s.pane.holding, s.focuses()]).toEqual([undefined, false, 1]);
  expect([s.secrets(), s.inputs()]).toEqual([[], []]);
});

it("closes a kept field on Esc, and on Ctrl-C, which reaches only a live pane", async () => {
  const s = await shown();
  const released = vi.fn();
  s.pane.released = released;
  for (const dismiss of [() => s.prompt.cancel(), () => s.prompt.interrupt("\x03")]) {
    s.asks(true);
    holding(s.prompt, "half");
    s.asks(false);
    dismiss();
    expect(s.prompt.open.value).toBeUndefined();
  }
  // Its prompt is over: they only close it.
  expect(s.inputs()).toEqual([]);
  expect(released).toHaveBeenCalledTimes(2);
  s.asks(true);
  holding(s.prompt, "half");
  s.pane.offline();
  s.prompt.interrupt("\x04");
  expect([s.prompt.open.value, s.inputs()]).toEqual([undefined, []]);
});

it("starts a kept field afresh when the program asks again, sending none of the old text", async () => {
  const s = await shown();
  s.asks(true);
  const field = holding(s.prompt, "half");
  s.asks(false);
  field.text = "more of the first";
  s.asks(true);
  expect([field.text, s.prompt.note.value, s.prompt.open.value, s.pane.holding]).toEqual(["", AGAIN, "checked", false]);
  void s.prompt.submit("second");
  expect(s.secrets()).toEqual(["second"]);
});

it("keeps a lost send's field until it is dismissed, also back on screen", async () => {
  const s = await shown();
  s.asks(true);
  holding(s.prompt);
  const sending = s.prompt.submit("pw");
  s.server.client.close();
  s.pane.offline();
  await sending;
  s.asks(false);
  await s.connect();
  expect(s.prompt.note.value).toBe("The connection was lost, so the password may not have been sent.");
  await s.prompt.submit("");
  expect(s.prompt.open.value).toBeUndefined();
});

it("closes on Return after secret_ended, without sending again", async () => {
  const s = await shown();
  s.asks(true);
  holding(s.prompt);
  void s.prompt.submit("pw");
  s.fail("secret_ended");
  await vi.waitFor(() => expect(s.prompt.note.value).toBe(STOPPED));
  await s.prompt.submit("again");
  expect([s.prompt.open.value, s.secrets()]).toEqual([undefined, ["pw"]]);
});

it("says the session ended when that follows the prompt's end", async () => {
  const s = await shown();
  s.asks(true);
  holding(s.prompt, "half");
  s.asks(false);
  s.pane.ended();
  expect(s.prompt.note.value).toBe(GONE);
});

type Shown = Awaited<ReturnType<typeof shown>>;

const AGAIN = "Start again: what you had typed was cleared.";
const SENT = "The password was sent. What you typed after it was not.";

it.each([
  ["the prompt ends", STOPPED, (s: Shown) => s.asks(false)],
  ["the pane ends", GONE, (s: Shown) => s.pane.ended()],
  ["the connection is lost", LOST, (s: Shown) => s.pane.offline()],
])("keeps an empty field that has the keyboard when %s", async (_, why, lose) => {
  const s = await shown();
  s.asks(true);
  holding(s.prompt).focused = () => true;
  lose(s);
  expect([s.prompt.open.value, s.prompt.note.value, s.focuses()]).toEqual(["checked", why, 0]);
  s.prompt.cancel();
  expect([s.prompt.open.value, s.focuses()]).toEqual([undefined, 1]);
});

it("turns a field opened by hand into a checked one when a prompt arrives", async () => {
  const s = await shown();
  s.prompt.openByHand();
  const field = holding(s.prompt, "half");
  field.focused = () => true;
  s.asks(true);
  expect([s.prompt.open.value, field.text, s.prompt.note.value]).toEqual(["checked", "", AGAIN]);
  void s.prompt.submit("pw");
  expect([s.secrets(), s.inputs()]).toEqual([["pw"], []]);
});

it("ends a field opened by hand with the prompt that arrived under it, as any checked one", async () => {
  const s = await shown();
  s.prompt.openByHand();
  const field = holding(s.prompt);
  s.asks(true);
  expect([s.prompt.open.value, s.prompt.note.value]).toEqual(["checked", ""]);
  field.text = "half";
  s.asks(false);
  expect([field.text, s.prompt.note.value, s.pane.holding]).toEqual(["", STOPPED, true]);
  await s.prompt.submit("more");
  expect([s.prompt.open.value, s.secrets(), s.inputs()]).toEqual([undefined, [], []]);
});

it("keeps a field typed into after the send, and gives it to the next prompt", async () => {
  const s = await shown();
  s.asks(true);
  const field = holding(s.prompt);
  void s.prompt.submit("one");
  field.text = "typed ahead";
  s.done();
  await vi.waitFor(() => expect(s.prompt.note.value).toBe(SENT));
  expect([field.text, s.prompt.open.value, s.focuses()]).toEqual(["", "checked", 0]);
  // A second prompt that no event announces.
  field.text = "more";
  vi.useFakeTimers();
  s.prompt.printed();
  await vi.advanceTimersByTimeAsync(300);
  expect([field.text, s.prompt.note.value]).toEqual(["", AGAIN]);
  void s.prompt.submit("two");
  expect(s.secrets()).toEqual(["one", "two"]);
});

it("says the password was sent when Done follows the session's end", async () => {
  const s = await shown();
  s.asks(true);
  holding(s.prompt).focused = () => true;
  void s.prompt.submit("pw");
  s.pane.ended();
  s.done();
  await vi.waitFor(() => expect(s.prompt.note.value).toBe(SENT));
  expect(s.prompt.open.value).toBe("checked");
});

it.each([
  ["ends", [false], STOPPED, ""],
  ["is replaced", [false, true], AGAIN, ""],
])("clears the old text when the prompt %s while attaching", async (_, events, note, text) => {
  const s = await shown();
  s.asks(true);
  const field = holding(s.prompt, "half");
  s.pane.attach(s.server.client);
  expect([s.pane.state.value, field.text]).toEqual(["attaching", "half"]);
  for (const asked of events) s.asks(asked);
  expect([field.text, s.prompt.note.value]).toEqual([text, note]);
});

/** A send answered with Done, and output after it: the quiet timer runs. */
async function armed() {
  const s = await shown();
  s.asks(true);
  const field = holding(s.prompt);
  void s.prompt.submit("one");
  s.done();
  await vi.waitFor(() => expect(s.prompt.open.value).toBeUndefined());
  vi.useFakeTimers();
  s.prompt.printed();
  return { ...s, field };
}

it.each([
  ["a prompt is announced", (s: Shown) => (s.asks(false), s.asks(true))],
  ["the field is opened by hand", (s: Shown) => s.prompt.openByHand()],
])("leaves the typed text alone when %s before output was quiet", async (_, reopen) => {
  const s = await armed();
  reopen(s);
  s.field.text = "typed";
  await vi.advanceTimersByTimeAsync(1000);
  expect([s.field.text, s.prompt.note.value]).toEqual(["typed", ""]);
});

it("hears the answer to a send made before output was quiet", async () => {
  const s = await armed();
  s.asks(false);
  s.asks(true);
  s.prompt.printed();
  void s.prompt.submit("two");
  await vi.advanceTimersByTimeAsync(1000);
  s.done();
  await vi.advanceTimersByTimeAsync(0);
  expect([s.prompt.open.value, s.prompt.note.value]).toEqual([undefined, ""]);
});

it("disarms the timer on a send and on closing", async () => {
  const s = await armed();
  s.prompt.openByHand();
  void s.prompt.submit("two");
  expect(vi.getTimerCount()).toBe(0);
  s.prompt.printed();
  s.prompt.cancel();
  s.prompt.printed();
  s.prompt.openByHand();
  s.prompt.cancel();
  expect(vi.getTimerCount()).toBe(0);
});

it.each([
  ["secret_invalid", "Nothing was sent: it's empty, too long or has control characters."],
  ["not_attached", "Nothing was sent: the pane isn't attached."],
])("only waits to be dismissed after %s once the prompt has ended", async (code, why) => {
  const s = await shown();
  s.asks(true);
  void s.prompt.submit("pw");
  s.asks(false);
  s.fail(code);
  await vi.waitFor(() => expect(s.prompt.note.value).toBe(why));
  expect(s.pane.holding).toBe(true);
  await s.prompt.submit("again");
  expect([s.prompt.open.value, s.secrets()]).toEqual([undefined, ["pw"]]);
});

it.each([
  ["the session ends", "The session ended, so the password may not have been sent.", (s: Shown) => s.pane.ended()],
  ["the connection is lost", "The connection was lost, so the password may not have been sent.", (s: Shown) => s.pane.offline()],
])("does not claim nothing was sent when %s with a send unanswered", async (_, why, lose) => {
  const s = await shown();
  s.asks(true);
  const field = holding(s.prompt);
  void s.prompt.submit("pw");
  field.text = "more";
  lose(s);
  expect([s.prompt.note.value, field.text]).toEqual([why, ""]);
});

it("marks its pane while the field is open", async () => {
  const { pane, prompt, asks } = await shown();
  expect(pane.field.value).toBe(false);
  asks(true);
  expect(pane.field.value).toBe(true);
  prompt.cancel();
  expect(pane.field.value).toBe(false);
  prompt.openByHand();
  expect(pane.field.value).toBe(true);
  prompt.dispose();
  expect(pane.field.value).toBe(false);
});
