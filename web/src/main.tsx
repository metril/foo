import { render } from "preact";
import { Link } from "./link/link.ts";
import { createView, loadFont } from "./term/xterm.ts";
import { App } from "./ui/App.tsx";
import { Bus, type Env, type Out, outOf } from "./windows.ts";
import { Workspace } from "./workspace.ts";
import "./theme.css";
import "./window.css";

/** Not a secret: only to tell windows apart, also where `randomUUID` is not. */
const newId = () => Math.random().toString(36).slice(2, 10);

/** What the windows of this browser are made of; `own` for one opened for a pane or tab. */
function browser(own?: Out): Env {
  return {
    locks: navigator.locks,
    storage: {
      getItem: (key) => sessionStorage.getItem(key),
      setItem: (key, value) => sessionStorage.setItem(key, value),
      removeItem: (key) => sessionStorage.removeItem(key),
    },
    open: (url, name, features) => window.open(url, name, features),
    hasFocus: () => document.hasFocus(),
    close: () => {
      window.close();
      // One opened by hand stays, and becomes a main page.
      if (!window.closed) location.replace(location.pathname + location.search);
    },
    focus: () => window.focus(),
    newId,
    self: () => {
      if (!window.name.startsWith("foo-")) window.name = `foo-${newId()}`;
      return window.name.slice(4);
    },
    box: (what) => {
      if (own) return { x: screenX, y: screenY, w: innerWidth, h: innerHeight };
      const drawn = document.querySelector("pane" in what ? `.pane[data-pane="${what.pane}"]` : ".panes")?.getBoundingClientRect();
      if (!drawn?.width) return;
      return { x: screenX + drawn.left, y: screenY + outerHeight - innerHeight + drawn.top, w: drawn.width, h: drawn.height };
    },
  };
}

const workspace = new Workspace();
const link = new Link(workspace.events);
const bus = new Bus(new BroadcastChannel("foo.windows"));
const what = outOf(location.hash);
if (what) {
  const own = workspace.beOwn(what, browser(what), bus);
  addEventListener("pagehide", () => own.leaving());
  // Back from the browser's cache of pages.
  addEventListener("pageshow", (event) => event.persisted && own.tell());
  addEventListener("focus", () => own.came());
} else {
  const windows = workspace.openWindows(browser(), bus);
  addEventListener("pagehide", () => windows.unload());
}
link.tell = (t) => bus.post({ t });
bus.on(({ t }) => {
  if (t === "logout") link.loggedOut();
  else if (t === "login") link.loggedIn();
});
workspace.follow(link);
link.start();
render(<App link={link} workspace={workspace} terminals={{ createView, loadFont }} />, document.body);
