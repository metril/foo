// @vitest-environment happy-dom
import { signal } from "@preact/signals";
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import type { Link, LinkState } from "../link/link.ts";
import { App } from "./App.tsx";
import { Login } from "./Login.tsx";

function fake() {
  return {
    state: signal<LinkState>("login"),
    host: signal<{ name: string; user: string; login?: string } | undefined>(undefined),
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
  expect(document.body.textContent).toContain("Run foo web link on the host and open the link, or use the password.");
  expect(field("username").value).toBe("Foo login");
  expect(document.querySelector("form")!.getAttribute("method")).toBe("dialog");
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
  expect(field("username").value).toBe("ann@atlas (Foo login)");
  expect(document.querySelector('[role="alert"]')!.textContent).toBe("Wrong password.");
});

it("keeps the user name it was saved under", () => {
  const link = fake();
  link.host.value = { name: "atlas", user: "ann", login: "Foo login" };
  link.passwordOffered.value = true;
  show(link);
  expect(field("username").value).toBe("Foo login");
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

it("says that storage is blocked", () => {
  const link = fake();
  link.state.value = "blocked";
  act(() => render(<App link={link as unknown as Link} workspace={{} as never} terminals={{} as never} />, document.body));
  expect(document.body.textContent).toBe("Your browser is blocking storage for this page, so Foo can't keep you logged in.");
});
