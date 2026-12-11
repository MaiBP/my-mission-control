import { View, div, svg, image } from "gpui-kit";
import { h_flex, ScrollHandle } from "gpui-base";
import { spaces, panes, run, openOverlay, theme, window, shared, layout, settings, nextCommand } from "herdr";

// An LLM logo in a round "profile picture" (same look as the sidebar).
function avatar(p, size, t) {
  const inner = Math.round(size * 0.58);
  const logo = !p?.icon ? div().text_size(size * 0.45).font_bold().text_color(t.foreground).child([...(p?.name ?? "?")][0].toUpperCase())
    : p.tint ? svg(p.icon).size(inner).text_color(p.color ?? (p.tile ? "#ffffff" : t.foreground))
    : image(p.icon).w(inner).h(inner);
  return h_flex().size(size).flex_none().rounded(size / 2).items_center().justify_center()
    .bg(p?.tile ?? t.background).border_1().border_color(t.border).child(logo);
}

// Shows a side panel (files, changes, code), or hides it if it's already the one shown.
function togglePanel(id) {
  const root = layout(), panel = find(root, "panel"), body = find(root, "panel-body");
  if (panel && !panel.hidden && body?.active === id) run("layout.hide", { id: "panel" });
  else { run("layout.select", { stack: "panel-body", child: id }); run("layout.show", { id: "panel" }); }
}

// Mission Control's right panel ("code-panel") shows Code or Files (stack "side-body").
// A click shows that one; clicking the one already shown hides the panel.
export function sideShown(root, id) {
  const panel = find(root, "code-panel");
  return Boolean(panel && !panel.hidden && (find(root, "side-body")?.active ?? "code") === id);
}
export function toggleSide(id) {
  if (sideShown(layout(), id)) run("layout.hide", { id: "code-panel" });
  else { if (find(layout(), "side-body")) run("layout.select", { stack: "side-body", child: id }); run("layout.show", { id: "code-panel" }); }
}

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

export default class Tabs extends View {
  init(_props, cx) {
    this.pressed = null;
    this.scroll = ScrollHandle.new();
    this.panels = JSON.parse(localStorage.getItem("panels") ?? "{}");
    // keys.json: "my-tabs.code" (or .files / .changes) toggles that panel.
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        const name = typeof c === "string" ? c : c?.name;
        if (name === "code" || name === "files") toggleSide(name);
        cx.notify();
      }
    });
  }

  // The side panel is remembered per space: switching shows that space's choice
  // (closed if it never had one), and opening or closing it records it.
  syncPanel(space, panel, body, enabled) {
    if (!space || !panel) return;
    const now = panel.hidden ? null : body?.active ?? null;
    if (space.id !== this.space) {
      const first = this.space === undefined;
      this.space = space.id; this.pending = null;
      if (!(first && !(space.id in this.panels))) {
        const stored = this.panels[space.id] ?? null, want = enabled.includes(stored) ? stored : null;
        if (want !== now) {
          this.pending = { want, until: Date.now() + 1000 };
          if (want) { run("layout.select", { stack: "panel-body", child: want }); run("layout.show", { id: "panel" }); }
          else run("layout.hide", { id: "panel" });
          return;
        }
      }
    }
    // Until the restore lands (or something else won), the old state isn't a choice.
    if (this.pending) {
      if (this.pending.want !== now && Date.now() < this.pending.until) return;
      this.pending = null;
    }
    if (this.panels[space.id] === now) return;
    this.panels[space.id] = now;
    localStorage.setItem("panels", JSON.stringify(this.panels));
  }

  render() {
    const t = theme();
    const stop = (_e, cx) => cx.stop_propagation();
    const button = (id, label, action) => div().id(id).size(26).flex_none().flex().items_center().justify_center().rounded(6).text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", stop).on_click(action).child(label);
    const root = layout(), sidebar = find(root, "sidebar"), w = window();
    // Old saved rails and a dragged-narrow sidebar can be smaller than the window buttons.
    const lightsPadding = w?.platform === "macos" && w.titlebar === "none" && !w.fullscreen && root?.traffic_lights
      ? Math.max(10, (root.traffic_lights[0] + 64) / settings().zoom - (sidebar?.hidden ? 0 : sidebar?.size?.px ?? 0))
      : 10;
    // Mission Control: one right panel (layout node "code-panel") with Code or Files.
    const codePanel = find(root, "code-panel");
    const sideButton = (id, label, icon) => {
      const on = sideShown(root, id);
      return h_flex().id(`panel-${id}`).h(30).px(11).gap(6).flex_none().items_center().rounded(15)
        .text_size(12).bg(on ? t.selected : t.chrome).text_color(on ? t.foreground : t.muted)
        .border(1).border_color(on ? t.input : t.chrome)
        .hover(s => s.bg(t.hover)).on_mouse_down("left", stop)
        .tooltip(on ? `Ocultar el panel ${label}` : `Mostrar el panel ${label}`)
        .on_click(() => toggleSide(id))
        .child(svg(icon).size(14)).child(label);
    };
    // Git y GitHub: shows that view in the center, or goes back to the map.
    const gitButton = () => {
      const on = find(root, "center-body")?.active === "gitview";
      return h_flex().id("panel-git").h(30).px(11).gap(6).flex_none().items_center().rounded(15)
        .text_size(12).bg(on ? t.selected : t.chrome).text_color(on ? t.foreground : t.muted)
        .border(1).border_color(on ? t.input : t.chrome)
        .hover(s => s.bg(t.hover)).on_mouse_down("left", stop)
        .tooltip(on ? "Volver al mapa" : "Ver Git y GitHub de tus proyectos")
        .on_click(() => run("layout.select", { stack: "center-body", child: on ? "map" : "gitview" }))
        .child(svg("mods/mission-control/git.svg").size(14)).child("Git");
    };
    // Mission Control: no tab pills here (the Spaces sidebar lists every session).
    // The bar is a toolbar: its buttons sit on the right, the rest drags the window.
    const newButton = h_flex().id("tab-new").size(30).flex_none().items_center().justify_center().rounded(15)
      .text_size(16).text_color(t.muted).bg(t.chrome).border(1).border_color(t.border)
      .hover(s => s.bg(t.hover).text_color(t.foreground)).on_mouse_down("left", stop)
      .tooltip("Nueva terminal o agente")
      .on_click(() => openOverlay({ mod: "new-menu", kind: "popup", width: 250, height: 512 }))
      .child("+");
    return h_flex().size_full().min_w(0).px(10).pl(lightsPadding).gap(6).items_center().bg(t.chrome).border_b(1).border_color(t.border)
      .child(div().flex_1().min_w(0).h_full())
      .child(h_flex().id("toolbar").flex_none().gap(6).items_center()
        .child(newButton)
        .when(Boolean(find(root, "center-body")), el => el.child(gitButton()))
        .when(Boolean(codePanel), el => el.child(sideButton("code", "Code", "mods/mission-control/code.svg")))
        .when(Boolean(find(root, "side-body")), el => el.child(sideButton("files", "Files", "mods/mc-files/folder.svg"))))
      .when(w?.buttons, el => el.child(div().w(1).h(20).mx(4).bg(t.border)))
      .when(w?.buttons, el => el.child(button("minimize", w.platform === "windows" ? svg("mods/mc-tabs/win-min.svg").size(16) : "−", () => run("window.minimize")))
        .child(button("maximize", w.platform === "windows" ? svg(`mods/mc-tabs/${w.maximized ? "win-restore" : "win-max"}.svg`).size(16) : "□", () => run("window.maximize")))
        .child(button("close-window", w.platform === "windows" ? svg("mods/mc-tabs/win-close.svg").size(16) : svg("mods/pane/close.svg").size(13), () => run("window.close"))));
  }
}
