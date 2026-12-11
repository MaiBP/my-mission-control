// Detail zone: the selected session's mission (task) and recent activity, as reported.
import { div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { theme, run, checking } from "herdr";
import { sessions, statusWords, ago, folderOf, cachedProject, hasProject, ensureProject, renameRocket } from "./adapter.js";
import { selectedSession, selectSession, focusMoved, settleFocus } from "./selection.js";
import { identityColor, avatar } from "./map.js";

const clock = (ms) => { const d = new Date(ms); return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`; };

export class DetailView {
  init(_props, cx) {
    this.log = new Map(); // address -> [{ at, text, tone }], since Herdr started this view
    this.last = new Map();
    this.width = 900;
    if (!checking()) cx.timer.every(30000, (cx) => cx.notify()); // keeps "hace N min" honest
  }

  // Records each change of status or reported activity, for every session.
  record(list) {
    const alive = new Set();
    for (const s of list) {
      alive.add(s.address);
      const sig = `${s.status}|${s.msg ?? ""}`;
      if (this.last.get(s.address) === sig) continue;
      const first = !this.last.has(s.address); // first sight: its state, not a change
      this.last.set(s.address, sig);
      const words = statusWords(s);
      const entries = this.log.get(s.address) ?? [];
      const prev = entries[0];
      const text = s.msg && s.status === "working" ? s.msg : words.label;
      if (!prev || prev.text !== text) entries.unshift({ at: Date.now(), text, tone: words.tone, first });
      this.log.set(s.address, entries.slice(0, 12));
    }
    // Closed sessions take their history with them.
    for (const a of [...this.log.keys()]) if (!alive.has(a)) { this.log.delete(a); this.last.delete(a); }
  }

  render(cx) {
    const t = theme();
    const list = sessions();
    if (focusMoved(list) && !checking()) cx.spawn(async () => settleFocus(sessions()));
    this.record(list);
    const s = selectedSession(list);
    const root = h_flex().id("mc-detail").size_full().min_h(0).overflow_hidden().bg(t.background).text_color(t.foreground).text_size(12.5)
      .on_size_change((size, cx) => { if (Math.abs(size.width - this.width) > 1) { this.width = size.width; cx.notify(); } });
    const narrow = this.width < 760;
    if (!s) return root.items_center().justify_center().child(div().text_color(t.dim).child("Selecciona un cohete o un agente para ver su misión y su actividad."));
    const folder = folderOf(s);
    ensureProject(cx, folder, s.machine);
    const words = statusWords(s), ctx = cachedProject(folder, s.machine);
    const since = s.status === "working" && s.workingSince ? `desde ${clock(s.workingSince)}` : s.since ? ago(s.since) : "";
    const entries = this.log.get(s.address) ?? [];
    const btn = (id, label, icon, action, primary) => h_flex().id(id).h(28).px(11).gap(6).items_center().rounded(14).cursor_pointer().text_size(11.5)
      .bg(primary ? t.solid : t.raised).text_color(primary ? t.solid_foreground : t.foreground).border_1().border_color(primary ? t.solid : t.border)
      .hover((st) => st.opacity(0.9)).on_click((_e, cx) => { action(); cx.notify(); }).tooltip(label)
      .child(svg(icon).size(13)).when(!narrow, (e) => e.child(label));
    const waitNote = s.status === "blocked"
      ? (s.reason ? `Motivo informado: ${s.reason}` : s.kind ? `${words.label}, según informa el agente. Abre su terminal para responder.` : "Herdr indica que espera tu intervención, pero no informa si es una pregunta, un permiso o un error. Abre su terminal para verlo y responder.")
      : null;
    return root.px(16).py(12).gap(narrow ? 12 : 18).items_start()
      // Who and where
      .child(v_flex().w(narrow ? 190 : 250).flex_none().gap(8).min_w(0)
        .child(h_flex().gap(10).items_center()
          .child(div().relative().size(40).flex_none()
            .child(div().size(40).rounded_full().bg(t.raised).border_2().border_color(identityColor(s, t)).flex().items_center().justify_center()
              .child(svg("mods/mission-control/rocket.svg").size(22).text_color(identityColor(s, t))))
            .child(div().absolute().left(26).top(26).child(avatar(s.program, 17, t))))
          .child(v_flex().min_w(0).gap(2)
            .child(div().truncate().font_semibold().text_size(14).child(s.name))
            .child(div().truncate().text_size(11).text_color(t.dim).child(`${s.program?.name ?? "Agente"} ${s.short} · ${s.spaceName} · ${s.tabName}`))))
        .child(h_flex().gap(6).items_center().flex_wrap()
          .child(h_flex().gap(5).items_center().px(8).h(22).rounded(11).bg(t.raised).text_size(11).text_color(t[words.tone] ?? t.muted)
            .child(div().size(6).rounded_full().bg(t[words.tone] ?? t.dim)).child(words.label))
          .when(Boolean(since), (e) => e.child(div().text_size(10.5).text_color(t.dim).child(since)))
          .when(s.turn !== null, (e) => e.child(div().text_size(10.5).text_color(t.dim).child(`turno ${s.turn}`))))
        .child(div().truncate().text_size(11).text_color(t.dim).child(hasProject(ctx) ? `Proyecto: ${ctx.name}${ctx.branch ? ` · ${ctx.branch}` : ""}` : ctx.state === "loading" ? "Proyecto: buscando…" : "Proyecto: sin proyecto asociado")))
      // Mission and activity
      .child(v_flex().flex_1().min_w(0).gap(6)
        .child(div().text_size(10.5).font_semibold().text_color(t.dim).child("MISIÓN"))
        .child(div().text_size(13).truncate().child(s.title || "La sesión no ha informado una tarea."))
        .when(Boolean(waitNote), (e) => e.child(div().px(10).py(6).rounded(8).bg(t.blocked + "1f").border_1().border_color(t.blocked + "66").text_size(11.5).child(waitNote)))
        .child(div().mt(2).text_size(10.5).font_semibold().text_color(t.dim).child("ACTIVIDAD RECIENTE"))
        .child(v_flex().gap(3).children(entries.slice(0, 4).map((en) => h_flex().gap(8).min_w(0).text_size(11.5)
          .child(div().w(38).flex_none().text_color(t.dim).child(clock(en.at)))
          .child(div().size(6).flex_none().rounded_full().bg(t[en.tone] ?? t.dim))
          .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(en.text))))
          .when(!entries.length, (e) => e.child(div().text_size(11.5).text_color(t.dim).child("Sin actividad registrada desde que se abrió esta vista.")))))
      // Navigation only: acting on the agent happens in its terminal.
      .child(v_flex().flex_none().gap(6).items_end()
        .child(btn("mc-open-term", "Abrir terminal", "mods/mission-control/terminal.svg", () => { selectSession(s); run("layout.select", { stack: "center-body", child: "main" }); }, true))
        .child(btn("mc-show-map", "Ver en el mapa", "mods/mission-control/orbit.svg", () => { selectSession(s); run("layout.select", { stack: "center-body", child: "map" }); }, false))
        .child(btn("mc-rename", "Otro nombre", "mods/mission-control/shuffle.svg", () => renameRocket(s.address), false)));
  }
}
