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

/** A prompt for a pane that is on screen. */
async function shown(more: { canCheckSecret?: boolean; asksSecret?: boolean } = {}) {
  const view = new FakeView();
  const pane = new PaneStream(3, view);
  const events: ClientEvents = { attached: (a) => pane.attached(a), output: (_, b) => pane.output(b), snapshot: (_, b) => pane.snapshot(b) };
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
  prompt.held = () => true;
  void prompt.submit("x");
  done();
  await vi.waitFor(() => expect(prompt.open.value).toBeUndefined());
  expect(focuses()).toBe(2);
});

it("leaves the keyboard where it is when it is elsewhere", async () => {
  const { prompt, asks, focuses } = await shown();
  asks(true);
  prompt.held = () => false;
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
