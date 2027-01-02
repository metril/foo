// Dragging a pane by its header: to a side of another pane, or to a session in
// the list, where it lands as a new tab.
import { type Over, ui, type Way } from "../commands.ts";
import type { Workspace } from "../workspace.ts";

/** Moved less than this, it was a click. */
const SLACK = 5;

/** What a pane dropped at the point would do. */
function under(pane: number, x: number, y: number): Over | undefined {
  const at = document.elementFromPoint(x, y);
  const row = at?.closest<HTMLElement>(".row[data-session]");
  if (row) return { session: Number(row.dataset.session) };
  const other = at?.closest<HTMLElement>(".pane[data-pane]");
  if (!other || Number(other.dataset.pane) === pane) return;
  const box = other.getBoundingClientRect();
  // The nearer edge, by the pane's own proportions.
  const across = (x - box.left) / box.width - 0.5;
  const down = (y - box.top) / box.height - 0.5;
  const edge: Way = Math.abs(across) > Math.abs(down) ? (across < 0 ? "left" : "right") : down < 0 ? "up" : "down";
  return { pane: Number(other.dataset.pane), edge };
}

export function dragHeader(workspace: Workspace, pane: number, from: PointerEvent): void {
  if (!workspace.online.peek() || !workspace.model.layouts.peek()) return;
  const { clientX, clientY } = from;
  // So that a release outside the window is heard.
  (from.currentTarget as Element).setPointerCapture(from.pointerId);
  let started = false;
  const move = (event: PointerEvent) => {
    // Let go where nothing said so.
    if (!event.buttons) return stop();
    if (!started && Math.hypot(event.clientX - clientX, event.clientY - clientY) < SLACK) return;
    // Cancelled by Escape.
    if (started && !ui.drag.peek()) return stop();
    started = true;
    const over = under(pane, event.clientX, event.clientY);
    // Only a change is drawn.
    if (JSON.stringify(ui.drag.peek()?.over) !== JSON.stringify(over) || !ui.drag.peek()) ui.drag.value = { pane, over };
  };
  const up = (event: PointerEvent) => {
    const over = ui.drag.peek() && under(pane, event.clientX, event.clientY);
    stop();
    if (!over) return;
    if ("session" in over) return void workspace.place(pane, { case: "session", value: over.session });
    const down = over.edge === "up" || over.edge === "down";
    const before = over.edge === "up" || over.edge === "left";
    void workspace.place(pane, { case: "beside", value: { pane: over.pane, down, before } });
  };
  const stop = () => {
    removeEventListener("pointermove", move);
    removeEventListener("pointerup", up);
    removeEventListener("pointercancel", stop);
    ui.drag.value = undefined;
  };
  addEventListener("pointermove", move);
  addEventListener("pointerup", up);
  addEventListener("pointercancel", stop);
}
