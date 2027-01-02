// @vitest-environment happy-dom
import { create } from "@bufbuild/protobuf";
import { signal } from "@preact/signals";
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import { PaneInfoSchema } from "../gen/foo_pb.ts";
import { PaneStream } from "../pane.ts";
import { SecretPrompt } from "../secret.ts";
import { FakeView } from "../testing.ts";
import { PasswordField } from "./PasswordField.tsx";

afterEach(() => act(() => render(null, document.body)));

function draw() {
  const view = new FakeView();
  const pane = new PaneStream(1, view);
  pane.state.value = "live";
  const info = signal(create(PaneInfoSchema, { pane: 1, canCheckSecret: true }));
  const prompt = new SecretPrompt(pane, info);
  const submit = vi.spyOn(prompt, "submit").mockResolvedValue();
  const interrupt = vi.spyOn(prompt, "interrupt");
  act(() => render(<PasswordField prompt={prompt} pane={pane} who="ann@atlas" moves={signal(0)} anchor={{ current: document.body }} />, document.body));
  act(() => void (info.value = { ...info.value, asksSecret: true }));
  const input = document.querySelector<HTMLInputElement>("input[type=password]")!;
  const key = (init: KeyboardEventInit) => act(() => void input.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init })));
  return { view, info, prompt, submit, interrupt, input, key };
}

it("is a form a password manager knows, focused when it appears", () => {
  const { input } = draw();
  const user = document.querySelector<HTMLInputElement>("input[autocomplete=username]")!;
  expect([user.value, user.readOnly, user.name, user.id]).toEqual(["ann@atlas", true, "username", "secret-username-1"]);
  expect([input.autocomplete, input.name, input.id]).toEqual(["current-password", "password", "secret-password-1"]);
  expect(input.getAttribute("aria-label")).toBe("Password for ann@atlas");
  expect(user.form).toBe(input.form);
  expect(document.activeElement).toBe(input);
});

it("sends on Return and clears the value", () => {
  const { input, submit } = draw();
  input.value = "pw";
  act(() => input.form!.requestSubmit());
  expect(submit).toHaveBeenCalledWith("pw");
  expect(input.value).toBe("");
});

it.each([
  [{ key: "Escape" }, undefined],
  [{ key: "c", ctrlKey: true }, "\x03"],
  [{ key: "d", ctrlKey: true }, "\x04"],
  // With Caps Lock on.
  [{ key: "C", ctrlKey: true }, "\x03"],
  [{ key: "D", ctrlKey: true }, "\x04"],
])("closes and clears on %o", (init, byte) => {
  const { input, key, prompt, interrupt, view } = draw();
  input.value = "pw";
  key(init);
  expect(prompt.open.value).toBeUndefined();
  expect(input.value).toBe("");
  expect(document.querySelector("form")).toBeNull();
  expect(view.log).toContain("focus");
  expect(interrupt.mock.calls).toEqual(byte ? [[byte]] : []);
});

it("warns when opened by hand", () => {
  const { prompt } = draw();
  act(() => (prompt.cancel(), void (prompt.open.value = "unchecked")));
  expect(document.querySelector("form")!.textContent).toContain(
    "Foo can't check this prompt. What you enter goes to the program in front.",
  );
});

it("keeps the keyboard when the prompt ends mid-typing, until Return", async () => {
  const { input, submit, prompt, info, view } = draw();
  submit.mockRestore();
  input.value = "half";
  act(() => void (info.value = { ...info.value, asksSecret: false }));
  expect([input.value, document.activeElement === input]).toEqual(["", true]);
  expect(document.querySelector("[role=status]")!.textContent).toBe("The program stopped asking. Nothing was sent.");
  expect(view.log).not.toContain("focus");
  input.value = "the rest";
  act(() => input.form!.requestSubmit());
  await vi.waitFor(() => expect(prompt.open.value).toBeUndefined());
  expect(view.log).toContain("focus");
});

it("never navigates: the form is a dialog's", () => {
  const { input } = draw();
  expect(input.form!.getAttribute("method")).toBe("dialog");
});

it("takes a held Return for nothing", () => {
  const { input } = draw();
  const press = (repeat: boolean) => {
    const event = new KeyboardEvent("keydown", { key: "Enter", repeat, bubbles: true, cancelable: true });
    act(() => void input.dispatchEvent(event));
    return event.defaultPrevented;
  };
  expect([press(true), press(false)]).toEqual([true, false]);
});
