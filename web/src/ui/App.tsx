// Which screen the page shows.
import { useRef } from "preact/hooks";
import type { Link } from "../link/link.ts";
import type { Sessions } from "../sessions.ts";
import { Login } from "./Login.tsx";
import type { Terminals } from "./PaneCard.tsx";
import { Window } from "./Window.tsx";

export function App({ link, sessions, terminals }: { link: Link; sessions: Sessions; terminals: Terminals }) {
  // Once logged in, a lost connection leaves the window where it is.
  const seen = useRef(false);
  const state = link.state.value;
  if (state !== "connecting" && state !== "offline") seen.current = state === "online";
  if (seen.current) return <Window link={link} sessions={sessions} terminals={terminals} />;
  switch (state) {
    case "login":
    case "other-host":
      return <Login link={link} />;
    case "blocked":
      return (
        <p class="card error" role="alert">
          Your browser is blocking storage for this page, so Foo can't keep you logged in.
        </p>
      );
    default:
      return (
        <p class="status" role="status">
          {state === "offline" ? "Reconnecting…" : "Connecting…"}
        </p>
      );
  }
}
