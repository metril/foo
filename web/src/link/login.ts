// The text messages of `/ws` (docs/protocol.md, "Browser").
import type { LoginKey } from "./keys.ts";

export type HostMessage =
  | { t: "challenge"; challenge: string; host_id: string; password: boolean }
  | { t: "in"; key: string; name: string; user: string; version: string }
  | { t: "out"; reason: "key" | "code" | "password" | "wait"; wait_s?: number }
  | { t: "server"; up: boolean }
  | { t: "start_failed"; message: string };

const REASONS: unknown[] = ["key", "code", "password", "wait"];

/** What each message must have. */
const SHAPES: Record<HostMessage["t"], (m: Record<string, unknown>) => boolean> = {
  challenge: (m) => strings(m.challenge, m.host_id) && typeof m.password === "boolean",
  in: (m) => strings(m.key, m.name, m.user, m.version),
  out: (m) => REASONS.includes(m.reason) && (m.wait_s === undefined || Number.isFinite(m.wait_s)),
  server: (m) => typeof m.up === "boolean",
  start_failed: (m) => strings(m.message),
};

function strings(...values: unknown[]): boolean {
  return values.every((value) => typeof value === "string");
}

/**
 * The host's text message, or undefined for a type this page does not know.
 * Throws on anything else.
 */
export function hostMessage(text: string): HostMessage | undefined {
  const message: unknown = JSON.parse(text);
  if (typeof message !== "object" || message === null || !("t" in message) || typeof message.t !== "string") {
    throw new Error("not a message");
  }
  if (!Object.hasOwn(SHAPES, message.t)) return undefined;
  if (!SHAPES[message.t as HostMessage["t"]](message as Record<string, unknown>)) throw new Error(`bad ${message.t}`);
  return message as HostMessage;
}

/** What the page has to log in with, besides a key the host knows. */
export interface Credential {
  code?: string;
  password?: string;
}

export function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

/** The one message that answers a challenge: with the key, or giving it. */
export async function answer(
  key: LoginKey, challenge: { host_id: string; challenge: string }, credential?: Credential,
): Promise<object> {
  const text = `foo-web-login-1\n${challenge.host_id}\n${location.protocol}//${location.host}\n${challenge.challenge}`;
  const sig = base64url(await key.sign(text));
  if (!credential) return { t: "key", key: key.id, sig };
  const public_key = base64url(key.publicKey);
  return credential.code !== undefined
    ? { t: "code", code: credential.code, public_key, sig }
    : { t: "password", password: credential.password, public_key, sig };
}

export function refusal(reason: "code" | "password" | "wait", seconds: number): string {
  if (reason === "code") return "That link was already used or has expired.";
  if (reason === "password") return "Wrong password.";
  return `Too many attempts. Try again in ${seconds} s.`;
}
