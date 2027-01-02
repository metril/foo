// The panes of the sessions shown, as one flat list placed by rectangles, so
// that no change of layout ever remounts a terminal; and above them the tabs.
import { useMemo } from "preact/hooks";
import type { Session, Tab } from "../gen/foo_pb.ts";
import { steady, tabView } from "../model/status.ts";
import { layout, type Rect } from "../model/tree.ts";
import type { Workspace } from "../workspace.ts";
import { PaneCard, type Terminals } from "./PaneCard.tsx";

interface Props {
  workspace: Workspace;
  host: { name: string; user: string } | undefined;
  terminals: Terminals;
}

export function Panes({ workspace, host, terminals }: Props) {
  const { arrangement, model } = workspace;
  const shown = arrangement.shown.value;
  const rects = new Map<number, Rect>();
  // Two sessions beside each other have half of the width each.
  shown.forEach(({ root }, i) => {
    for (const [pane, r] of layout(root).panes) rects.set(pane, { ...r, x: (i + r.x) / shown.length, w: r.w / shown.length });
  });
  const sessions = model.sessions.value;
  const bars = shown.map((entry) => ({ entry, session: sessions.find((s) => s.session === entry.session) }));
  return (
    <>
      {bars.some(({ session }) => session && session.tabs.length > 1) && (
        <div class="bars">
          {bars.map(({ entry, session }) => (
            <nav key={entry.session} class="tabs" aria-label="Tabs">
              {session &&
                session.tabs.length > 1 &&
                session.tabs.map((tab) => (
                  <TabName key={tab.tab} workspace={workspace} user={host?.user ?? ""} session={session} tab={tab} chosen={tab.tab === entry.tab} />
                ))}
            </nav>
          ))}
        </div>
      )}
      {/* The key has the server's instance: one that numbers anew gets cards of its own. */}
      <div class="panes">
        {arrangement.mounted.value.map((pane) => (
          <PaneCard key={`${model.key.value}.${pane}`} pane={pane} rect={rects.get(pane)} workspace={workspace} host={host} terminals={terminals} />
        ))}
      </div>
    </>
  );
}

function TabName({ workspace, user, session, tab, chosen }: {
  workspace: Workspace;
  user: string;
  session: Session;
  tab: Tab;
  chosen: boolean;
}) {
  const { arrangement, model, seen } = workspace;
  const view = useMemo(
    () => steady(() => tabView(tab, (id) => model.pane(id).value, (id) => seen.at(id), user)),
    [tab, user],
  ).value;
  if (!view) return null;
  return (
    <button aria-current={chosen ? "true" : undefined} onClick={() => arrangement.show({ session: session.session, tab: tab.tab })}>
      {view.name}
    </button>
  );
}
