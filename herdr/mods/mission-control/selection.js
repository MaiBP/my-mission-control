// The one shared selection. Every view (map, detail, Code, bar) asks this module,
// so they can never disagree.
//
// shared "mission.selected" = { address, focus }: `focus` is the terminal that had
// Herdr's focus the last time the selection was settled. When Herdr's focus moves to
// another agent (sidebar, tab bar, a click in a terminal), that agent becomes the
// selection. If focus can't move (no pane), the explicit selection stands.
import { focused, shared, setShared, run } from "herdr";

const focusedTerminal = () => focused()?.terminal ?? null;

export function selectedSession(list) {
  const f = focusedTerminal(), sel = shared("mission.selected");
  const byAddress = (a) => list.find((s) => s.address === a) ?? null;
  const focusedAgent = f ? byAddress(f) : null;
  if (focusedAgent && (!sel || sel.focus !== f)) return focusedAgent;
  return (sel && byAddress(sel.address)) ?? focusedAgent ?? null;
}

// True when Herdr's focus moved to an agent since the selection was settled.
export function focusMoved(list) {
  const f = focusedTerminal(), sel = shared("mission.selected");
  return Boolean(f && list.some((s) => s.address === f) && (!sel || sel.focus !== f));
}

// Records that move (call from a task, not from render).
export function settleFocus(list) {
  const f = focusedTerminal();
  if (f && list.some((s) => s.address === f)) setShared("mission.selected", { address: f, focus: f });
}

// Selecting navigates: shows the session's space and tab and focuses its pane.
// It never runs, stops or approves anything.
export function selectSession(s) {
  if (!s) return;
  setShared("mission.selected", { address: s.address, focus: focusedTerminal() });
  run("space.select", { id: s.space });
  run("tab.select", { id: s.tab });
  if (s.pane) run("pane.focus", { pane: s.pane });
  else run("pane.focus", { terminal: s.address });
}

export const reducedMotion = () => shared("mission.reducedMotion") === true;
