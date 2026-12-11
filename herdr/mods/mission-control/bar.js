// The bar over the center: Espacio / Terminal, the shared selection, Code and motion.
import { div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { theme, run, layout, shared, setShared, checking } from "herdr";
import { sessions, statusWords, ensureNames } from "./adapter.js";
import { selectedSession, focusMoved, settleFocus, reducedMotion } from "./selection.js";
import { identityColor } from "./map.js";
import { recordRecent } from "./recent.js";

export function find(node, id) {
  if (node?.id === id) return node;
  for (const c of node?.children ?? []) { const f = find(c, id); if (f) return f; }
  return null;
}

export class BarView {
  init() { this.width = 900; }

  render(cx) {
    const t = theme(), root = layout();
    const list = sessions();
    if (focusMoved(list) && !checking()) cx.spawn(async () => settleFocus(sessions()));
    const sel = selectedSession(list);
    ensureNames(cx, list);
    recordRecent(cx, list); // the bar is always shown: it keeps Code's recent projects current
    const mode = find(root, "center-body")?.active ?? "map";
    // The right panel shows Code or Files (stack "side-body"): Code is "on" only when it's the one shown.
    const panelOpen = !find(root, "code-panel")?.hidden, side = find(root, "side-body");
    const codeOpen = panelOpen && (side?.active ?? "code") === "code";
    const toggleCode = () => {
      if (codeOpen) run("layout.hide", { id: "code-panel" });
      else { if (side) run("layout.select", { stack: "side-body", child: "code" }); run("layout.show", { id: "code-panel" }); }
    };
    const seg = (id, label, icon) => h_flex().id(`mc-mode-${id}`).h(28).px(12).gap(6).items_center().rounded(14).flex_none().cursor_pointer().text_size(12)
      .bg(mode === id ? t.selected : t.chrome).text_color(mode === id ? t.foreground : t.muted).border_1().border_color(mode === id ? t.input : t.chrome)
      .hover((s) => s.text_color(t.foreground))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click(() => run("layout.select", { stack: "center-body", child: id }))
      .child(svg(icon).size(13)).child(label);
    const pill = (id, label, on, action, tip) => h_flex().id(id).flex_none().h(28).px(11).gap(6).items_center().rounded(14).cursor_pointer().text_size(11.5)
      .bg(on ? t.selected : t.chrome).border_1().border_color(on ? t.input : t.border).text_color(on ? t.foreground : t.muted)
      .tooltip(tip).hover((s) => s.text_color(t.foreground)).on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click(action)
      .child(label);
    const words = sel ? statusWords(sel) : null;
    // Narrow: the session summary goes first, then the motion switch; Espacio/Terminal and Code stay.
    const wide = this.width >= 640, roomy = this.width >= 760;
    return h_flex().id("mc-bar").size_full().px(8).gap(8).items_center().bg(t.chrome).text_color(t.foreground)
      .on_size_change((size, cx) => { if (Math.abs(size.width - this.width) > 1) { this.width = size.width; cx.notify(); } })
      .child(h_flex().flex_none().p(2).gap(2).rounded(16).bg(t.chrome).border_1().border_color(t.border)
        .child(seg("map", "Espacio", "mods/mission-control/orbit.svg"))
        .child(seg("main", "Terminal", "mods/mission-control/terminal.svg"))
        .child(seg("gitview", "Git", "mods/mission-control/git.svg"))
        .child(seg("costs", "Costes", "mods/mission-control/coin.svg")))
      .child(h_flex().flex_1().min_w(0).gap(8).items_center().px(6)
        .when(Boolean(sel), (e) => e
          .child(div().size(8).flex_none().rounded_full().bg(identityColor(sel, t)))
          .child(div().min_w(0).truncate().text_size(12.5).font_medium().child(sel.name))
          .child(div().flex_none().text_size(11).text_color(t[words.tone] ?? t.dim).child(words.label))
          .child(div().min_w(0).flex_1().truncate().text_size(11.5).text_color(t.dim).child(wide && sel.title ? `· ${sel.title}` : "")))
        .when(!sel, (e) => e.child(div().text_size(12).text_color(t.dim).child("Sin sesión seleccionada"))))
      .when(roomy, (e) => e.child(pill("mc-motion", reducedMotion() ? "Movimiento reducido" : "Animaciones", reducedMotion(),
        () => setShared("mission.reducedMotion", !reducedMotion()), "Activa o desactiva el movimiento de los cohetes")))
      .child(pill("mc-code-toggle", "Code", codeOpen, toggleCode, codeOpen ? "Ocultar el panel Code" : "Mostrar el panel Code"));
  }
}
