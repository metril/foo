// Which screen the page shows. Once logged in, a placeholder until there are
// sessions and terminals to show.
import type { Link } from "../link/link.ts";
import { Login, ServerIcon } from "./Login.tsx";

function Connected({ link }: { link: Link }) {
  const up = link.serverUp.value;
  return (
    <main class="card">
      <header>
        <ServerIcon />
        <div>
          <h1>{link.host.value?.name}</h1>
          <p class="muted">{up ? "Connected" : "No Foo server is running."}</p>
        </div>
      </header>
      {link.error.value && <p class="error" role="alert">{link.error.value}</p>}
      {!up && <button class="primary" onClick={() => link.startServer()}>Start the server</button>}
      <button onClick={() => link.logout()}>Log out</button>
    </main>
  );
}

export function App({ link }: { link: Link }) {
  switch (link.state.value) {
    case "online":
      return <Connected link={link} />;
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
          {link.state.value === "offline" ? "Reconnecting…" : "Connecting…"}
        </p>
      );
  }
}
