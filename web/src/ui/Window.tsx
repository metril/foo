// The page once logged in: the sessions, and the shown ones' panes.
import { useLayoutEffect, useMemo, useRef } from "preact/hooks";
import { bind, closeActivity, closeFilter, type Command, commands, type CommandId, giveBack, type Group, keysOf, mac, offered, shown, ui, where } from "../commands.ts";
import { install } from "../keys.ts";
import type { Link } from "../link/link.ts";
import { loadPrefs, peek, prefs } from "../list.ts";
import { needing } from "../model/rank.ts";
import { sessionView, steady } from "../model/status.ts";
import type { Workspace } from "../workspace.ts";
import { Activity } from "./Activity.tsx";
import { Icon } from "./icons.tsx";
import { Menu, type MenuItem } from "./Menu.tsx";
import type { Terminals } from "./PaneCard.tsx";
import { EndDialog } from "./EndDialog.tsx";
import { Panes } from "./Panes.tsx";
import { Picker } from "./Picker.tsx";
import { SessionBar } from "./SessionBar.tsx";
import { SessionList } from "./SessionList.tsx";

export function Window({ link, workspace, terminals }: { link: Link; workspace: Workspace; terminals: Terminals }) {
  const { arrangement, model, seen } = workspace;
  bind(workspace);
  useMemo(loadPrefs, []);
  const focused = arrangement.focused.value;
  const active = arrangement.current();
  const session = model.sessions.value.find((s) => s.session === active?.session);
  const host = link.host.value;
  const home = model.home.value;
  const view = useMemo(
    () => steady(() => session && sessionView(session, (id) => model.pane(id).value, (id) => seen.at(id), home, focused)),
    [session, home, focused],
  ).value;
  const needs = useMemo(() => needing(model, (pane) => seen.at(pane)), []).value;
  const title = (needs ? "● " : "") + (view && host ? `${view.name} · ${host.name}` : "Foo");

  useLayoutEffect(() => {
    document.title = title;
  }, [title]);

  useLayoutEffect(() => {
    const stop = install(workspace);
    return () => {
      stop();
      ui.filter.value = ui.activity.value = undefined;
      document.title = "Foo";
    };
  }, []);

  // With no session in the window, the keyboard stays where it can be seen.
  const none = !arrangement.shown.value.length;
  useLayoutEffect(() => {
    const at = document.activeElement;
    if (none && (!at || at === document.body || at.closest("[hidden]"))) (document.querySelector<HTMLElement>(".sidebar .row") ?? document.querySelector<HTMLElement>('.sidebar [aria-label="New session"]'))?.focus();
  }, [none]);

  const { side, hidden } = prefs.value;
  const renaming = ui.renaming.value;
  // An empty window always has the list: there is nothing else.
  const listed = !hidden || none;
  const over = !listed && (peek.value || (!!renaming && ("session" in renaming || !!renaming.list)));
  const onSide = side === "left" || side === "right";
  const List = onSide ? SessionList : SessionBar;
  // What is in the list goes with it: a filter to a bar, and both with a hidden list.
  const seenList = listed || over;
  useLayoutEffect(() => {
    if (!onSide || !seenList) closeFilter(false);
    if (onSide && !seenList) closeActivity(false);
  }, [onSide, seenList]);

  // A name being typed for what another client has ended goes with it, and a
  // list that was shown for it.
  const sessions = model.sessions.value;
  useLayoutEffect(() => {
    if (!renaming) return;
    const there =
      "session" in renaming
        ? sessions.some((s) => s.session === renaming.session)
        : sessions.some((s) => s.tabs.some((t) => t.tab === renaming.tab));
    if (there) return;
    ui.renaming.value = undefined;
    if (listed) return;
    peek.value = false;
    arrangement.focus(arrangement.focused.peek());
  }, [sessions, renaming]);

  // What was said of a pane goes with the focus, unless it was said of the one
  // the focus is coming to.
  useLayoutEffect(() => {
    if (ui.said.peek()?.pane !== focused) ui.said.value = undefined;
  }, [focused]);

  return (
    <div class={`window ${side}`}>
      {seenList && <List link={link} workspace={workspace} over={over} needs={needs} />}
      <main>
        <Outdated link={link} />
        <Reopen workspace={workspace} />
        <Panes workspace={workspace} host={host} terminals={terminals} />
      </main>
      {!onSide && ui.activity.value && <Activity workspace={workspace} panel={side as "top" | "bottom"} />}
      <PaneMenu />
      <EndDialog workspace={workspace} />
      <Picker workspace={workspace} />
      {ui.dialog.value?.kind === "keys" && <Keys workspace={workspace} />}
    </div>
  );
}

export function Outdated({ link }: { link: Link }) {
  if (!link.outdated.value) return null;
  return (
    <p class="card error" role="alert">
      This page and the Foo server on the host are too far apart in version. Restart the server with{" "}
      <code>foo server stop</code> and <code>foo server start</code>. The programs in your sessions keep running.
    </p>
  );
}

/** What a reload found closed is opened again by a press, without which browsers block it. */
function Reopen({ workspace }: { workspace: Workspace }) {
  const { arrangement } = workspace;
  if (!workspace.windows?.closed.value.length) return null;
  const done = (what: () => void) => () => {
    what();
    // The button may be gone with the keyboard.
    const focused = arrangement.focused.peek();
    if (focused) arrangement.focus(focused);
    else queueMicrotask(() => document.querySelector<HTMLElement>(".sidebar .row")?.focus());
  };
  return (
    <div class="reopen" onPointerDown={(event) => event.preventDefault()}>
      <button onClick={done(() => workspace.reopen())}>Reopen windows</button>
      <button class="icon" aria-label="Dismiss" title="Dismiss" onClick={done(() => workspace.windows!.dismiss())}>
        <Icon name="close" />
      </button>
    </div>
  );
}

const item = (id: CommandId, pane: number): MenuItem => ({
  label: id === "toggleList" ? `${prefs.peek().hidden ? "Show" : "Hide"} sessions` : commands[id].label,
  hint: shown(id),
  run: () => commands[id].run(pane),
});

/** The menu of a pane: every command that can work there. */
export function PaneMenu() {
  const open = ui.menu.value;
  // What had the keyboard, before the menu takes it.
  const from = useMemo(() => document.activeElement as HTMLElement | null, [open]);
  if (!open || !where(open.pane)) return null;
  const { pane, x, y } = open;
  const list = (...ids: CommandId[]) => ids.filter((id) => offered(id) && commands[id].enabled(pane)).map((id) => item(id, pane));
  const group = (label: string, ...ids: CommandId[]): MenuItem[] => {
    const items = list(...ids);
    return items.length ? [{ label, items }] : [];
  };
  const of = (group: Group) => Object.values(commands).filter((c) => c.group === group).map((c) => c.id);
  const items: MenuItem[] = [
    ...list("splitRight", "splitDown", "zoom", "undock", "copyMode", "paste", "password", "closePane"),
    ...group("Arrange", "movePane", "toTab", "toSession", "swapPrev", "swapNext"),
    ...group("Resize", ...of("Resize")),
    ...group("Go to pane", ...of("Move")),
    ...group("Tabs", ...of("Tabs")),
    ...group("Sessions", ...of("Sessions")),
    ...group("Find", ...of("Find")),
    ...list("toggleList", "reopen", "keys"),
  ];
  const close = () => {
    ui.menu.value = undefined;
    // Back where it was, unless the menu's command moves it on.
    from?.focus();
  };
  return <Menu key={`${pane}.${x}.${y}`} x={x} y={y} items={items} close={close} />;
}

/** In copy mode, as tmux's. */
const COPY_KEYS: [string, string[]][] = [
  ["Move", ["← ↑ ↓ →", "h j k l"]],
  ["By word; blanks only", ["w b e", "W B E"]],
  ["In the line", ["0 ^ $"]],
  ["Page; half; line", ["Page Up/Down", "Ctrl+U/D", "J K"]],
  ["Top; bottom; paragraph", ["g G", "{ }"]],
  ["On screen", ["H M L"]],
  ["Select; lines; other end", ["Space v", "V", "o"]],
  ["Copy and leave; to line's end", ["Return y", "D"]],
  ["Search; again", ["/ ?", "n N"]],
  ["Leave", ["q", "Esc"]],
];
const GROUPS: Group[] = ["Find", "Panes", "Move", "Resize", "Copy mode", "Tabs", "Sessions", "Other"];

/** What can be pressed, made from the commands, with this platform's keys. */
export function Keys({ workspace }: { workspace: Workspace }) {
  const ref = useRef<HTMLDialogElement>(null);
  const close = () => void (ui.dialog.value = undefined);
  useLayoutEffect(() => {
    const from = document.activeElement as HTMLElement | null;
    const dialog = ref.current!;
    dialog.showModal();
    // Not the button at its foot, which would scroll it there: the keys that
    // scroll are for the whole of it.
    dialog.focus();
    dialog.scrollTop = 0;
    return () => {
      dialog.close();
      giveBack(from);
    };
  }, []);
  const prefix = mac ? "⌃B" : "Ctrl+B";
  // A host that keeps no layout has only its sessions to go between.
  const arranges = !!workspace.model.layouts.value;
  const alone = !!workspace.own;
  const works = (c: Command) =>
    offered(c.id) && (arranges || c.group === "Find" || c.group === "Copy mode" || c.group === "Other" || (c.group === "Sessions" && c.id !== "renameSession"));
  const rows = (group: Group) => {
    const listed = Object.values(commands)
      .filter((c) => c.group === group && (c.keys.length || c.id === "movePane") && !/^(tab|session)\d/.test(c.id) && works(c))
      // It has no key: it is in the pane's menu.
      .map((c): [string, string[]] => [c.label, c.id === "movePane" ? [`${keysOf("menu")[0]}, Arrange`] : keysOf(c.id)]);
    // Its keys are its own, not commands: see `term/copy.ts`.
    if (group === "Copy mode") listed.push(...COPY_KEYS);
    if (group === "Find" && !alone) listed.push(["Filter, in the list", ["/"]]);
    // Ten rows would say no more than one.
    if (group === "Sessions" && !alone) listed.push(["Session by number", [`${shown("session1")} … ${shown("session9")}`]]);
    if (group === "Tabs" && arranges && !alone) listed.push(["Tab by number", [`${prefix} 0 … ${prefix} 9`]]);
    if (group === "Other") listed.push([`Send ${prefix} to the program`, [`${prefix} ${prefix}`]]);
    return listed;
  };
  return (
    <dialog
      class="card keys"
      ref={ref}
      onClose={() => ref.current && close()}
      aria-labelledby="keys-title"
      tabIndex={-1}
      onKeyDown={(event) => {
        const { key, repeat, target, currentTarget } = event;
        const button = currentTarget.querySelector("button")!;
        // Scrolled here, and at once: the browser's own scroll glides, and
        // Chromium drops a page asked for as one ends. Space is the button's there.
        const page = currentTarget.clientHeight * 0.875;
        const by = { ArrowUp: -40, ArrowDown: 40, PageUp: -page, PageDown: page, Home: -Infinity, End: Infinity, " ": event.shiftKey ? -page : page }[key];
        // Between itself and its one button, not out to the browser's.
        if (key === "Tab") (target === button ? currentTarget : button).focus();
        // On the button, Return presses it.
        else if (key === "Escape" || (key === "Enter" && target === currentTarget && !repeat)) close();
        else if (by && !event.ctrlKey && !event.metaKey && !event.altKey && (key !== " " || target === currentTarget))
          currentTarget.scrollTop = Math.max(0, Math.min(currentTarget.scrollTop + by, currentTarget.scrollHeight));
        else return;
        event.preventDefault();
      }}
    >
      <h1 id="keys-title">Keyboard shortcuts</h1>
      <div class="groups">
        {GROUPS.filter((group) => rows(group).length).map((group) => (
          <section key={group}>
            <h2>{group}</h2>
            <dl>
              {rows(group).map(([label, keys]) => (
                <div key={label}>
                  <dt>{label}</dt>
                  <dd>
                    {keys.map((k) => (
                      <kbd key={k}>{k}</kbd>
                    ))}
                  </dd>
                </div>
              ))}
            </dl>
          </section>
        ))}
      </div>
      <div class="actions">
        <button onClick={close}>Close</button>
      </div>
    </dialog>
  );
}
