// What a page that is not logged in shows.
import type { Link } from "../link/link.ts";

export function ServerIcon() {
  return (
    <span class="tile">
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <path d="M3 2.5h10v4.5H3zM3 9h10v4.5H3zM5.5 4.75h.01M5.5 11.25h.01M8 4.75h3M8 11.25h3" />
      </svg>
    </span>
  );
}

export function Login({ link }: { link: Link }) {
  const host = link.host.value;
  const submit = (event: SubmitEvent) => {
    event.preventDefault();
    const password = (event.currentTarget as HTMLFormElement).querySelector<HTMLInputElement>("[type=password]")!;
    if (password.value) link.login(password.value);
  };
  return (
    <main class="card">
      <header>
        <ServerIcon />
        <div>
          <h1>{host?.name ?? "Foo"}</h1>
          <p class="muted">Foo server</p>
        </div>
      </header>
      {link.state.value === "other-host" ? (
        <>
          <p>
            This address used to be <strong>{host?.name ?? "another host"}</strong>. A different Foo host answers now.
          </p>
          <button class="primary" onClick={() => link.acceptHost()}>Log in to this host</button>
        </>
      ) : (
        <>
          <p>
            Run <code>foo web link</code> on the host and open the link
            {link.passwordOffered.value ? ", or use the password." : "."}
          </p>
          {link.passwordOffered.value && (
            <form onSubmit={submit}>
              <label>
                User name
                <input name="username" autocomplete="username" defaultValue={host ? `${host.user}@${host.name}` : "foo"} />
              </label>
              <label>
                Password
                <input name="password" type="password" autocomplete="current-password" required />
              </label>
              <button class="primary" disabled={link.busy.value}>Log in</button>
            </form>
          )}
          {link.error.value && <p class="error" role="alert">{link.error.value}</p>}
        </>
      )}
    </main>
  );
}
