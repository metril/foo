// @vitest-environment happy-dom
import { signal } from "@preact/signals";
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import type { Link, LinkState } from "../link/link.ts";
import { Login } from "./Login.tsx";

function fake() {
  return {
    state: signal<LinkState>("login"),
    host: signal<{ name: string; user: string } | undefined>(undefined),
    passwordOffered: signal(false),
    error: signal(""),
    busy: signal(false),
    login: vi.fn(),
    acceptHost: vi.fn(),
  };
}
const show = (link: ReturnType<typeof fake>) => act(() => render(<Login link={link as unknown as Link} />, document.body));
const field = (name: string) => document.querySelector<HTMLInputElement>(`input[autocomplete="${name}"]`)!;
afterEach(() => act(() => render(null, document.body)));

it("says how to get a link, and asks for a password only when the host has one", () => {
  const link = fake();
  show(link);
  expect(document.body.textContent).toContain("Run foo web link on the host and open the link.");
  expect(document.querySelector("form")).toBeNull();

  act(() => void (link.passwordOffered.value = true));
  expect(field("username").value).toBe("foo");
  field("current-password").value = "secret words";
  act(() => void document.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true })));
  expect(link.login).toHaveBeenCalledWith("secret words");
});

it("names the remembered user and shows what went wrong", () => {
  const link = fake();
  link.host.value = { name: "atlas", user: "ann" };
  link.passwordOffered.value = true;
  link.error.value = "Wrong password.";
  show(link);
  expect(field("username").value).toBe("ann@atlas");
  expect(document.querySelector('[role="alert"]')!.textContent).toBe("Wrong password.");
});

it("asks before logging in to a different host", () => {
  const link = fake();
  link.state.value = "other-host";
  link.host.value = { name: "atlas", user: "ann" };
  show(link);
  expect(document.body.textContent).toContain("This address used to be atlas. A different Foo host answers now.");
  act(() => void document.querySelector("button")!.click());
  expect(link.acceptHost).toHaveBeenCalled();
});
