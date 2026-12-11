// IT Mission Control: the spatial view. Earth = base, planet = project,
// rocket = one agent session, trajectory = base -> project while it works.
// Drawing only: sessions come from adapter.js, the selection from selection.js.
import { div, svg, image, PathBuilder } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { theme, checking } from "herdr";
import { sessions, folderOf, cachedProject, needsResolve, ensureProject, ensureNames, hasProject, planetKey, hash, statusWords } from "./adapter.js";
import { selectedSession, selectSession, focusMoved, settleFocus, reducedMotion } from "./selection.js";

// Planet places, as fractions of the planet region. Kept per project in localStorage,
// so activity never reshuffles the map.
// A staggered grid: neighbours are at least a quarter of the region apart in both axes,
// leaving room for the rockets above each planet and its label below.
const SLOTS = [[.25, .36], [.75, .36], [.5, .06], [.5, .66], [0, .06], [1, .06], [.25, .96], [.75, .96], [0, .66], [1, .66], [1, .36], [0, .36]];
const RW = 108; // rocket block width (icon + label)
const stop = (_e, cx) => cx.stop_propagation();

export function palette(t) { return [t.ansi4, t.ansi5, t.ansi6, t.ansi2, t.ansi3, t.ansi12, t.ansi13, t.ansi14, t.ansi1]; }
export const identityColor = (s, t) => { const p = palette(t); return p[hash(s.address) % p.length]; };

export function avatar(p, size, t) {
  const inner = Math.round(size * 0.62);
  const logo = !p?.icon ? div().text_size(size * 0.5).font_bold().text_color(t.foreground).child([...(p?.name ?? "?")][0].toUpperCase())
    : p.tint ? svg(p.icon).size(inner).text_color(p.color ?? (p.tile ? "#ffffff" : t.foreground))
    : image(p.icon).w(inner).h(inner);
  return h_flex().size(size).flex_none().rounded(size / 2).items_center().justify_center()
    .bg(p?.tile ?? t.raised).border_1().border_color(t.border).child(logo);
}

export class MapView {
  init(_props, cx) {
    this.size = { width: 900, height: 540 };
    this.chooser = null;
    try { this.slots = JSON.parse(localStorage.getItem("slots") ?? "{}") ?? {}; } catch { this.slots = {}; }
    // Branches and folders move: re-resolve gently (cached for 20 s per folder).
    if (!checking()) cx.timer.every(15000, (cx) => { if (sessions().some((s) => needsResolve(folderOf(s), s.machine))) cx.notify(); });
  }

  ensure(list, cx) {
    if (checking()) return;
    for (const s of list) {
      const f = folderOf(s);
      ensureProject(cx, folderOf(s), s.machine);
    }
  }

  assignSlots(keys) {
    const taken = new Set(), stored = new Set(Object.values(this.slots));
    let changed = false;
    for (const k of keys) {
      const i = this.slots[k];
      if (i !== undefined && !taken.has(i)) taken.add(i);
      else if (i !== undefined) { delete this.slots[k]; changed = true; }
    }
    for (const k of keys) {
      if (this.slots[k] !== undefined) continue;
      // Prefer a place no project ever had, then one whose project is gone now.
      let i = 0;
      while (taken.has(i) || (stored.has(i) && i < SLOTS.length && [...Array(SLOTS.length).keys()].some((j) => !taken.has(j) && !stored.has(j)))) i++;
      this.slots[k] = i; taken.add(i); changed = true;
    }
    if (changed) { try { localStorage.setItem("slots", JSON.stringify(this.slots)); } catch {} }
  }

  render(cx) {
    const t = theme(), motion = !reducedMotion();
    const W = this.size.width, H = this.size.height;
    const list = sessions();
    this.ensure(list, cx);
    ensureNames(cx, list);
    if (focusMoved(list)) cx.spawn(async () => settleFocus(sessions()));
    const sel = selectedSession(list);

    // Geometry, all from the block's size.
    const earth = { x: Math.max(74, Math.min(W * 0.15, 180)), y: Math.max(130, H * 0.36), r: Math.max(28, Math.min(44, H * 0.085)) };
    const region = { x0: Math.max(earth.x + 230, W * 0.45), x1: Math.max(earth.x + 260, W - 90), y0: 92, y1: Math.max(150, H - 84) };
    const slotPos = (i) => {
      if (i < SLOTS.length) { const [u, v] = SLOTS[i]; return { x: region.x0 + u * (region.x1 - region.x0), y: region.y0 + v * (region.y1 - region.y0) }; }
      const a = i * 2.39996, d = 0.25 + 0.2 * ((i * 7) % 5) / 5;
      return { x: region.x0 + (0.5 + d * Math.cos(a)) * (region.x1 - region.x0), y: region.y0 + (0.5 + d * Math.sin(a)) * (region.y1 - region.y0) };
    };

    // Planets: one per project (a repo and its worktrees share one).
    const planets = new Map();
    for (const s of list) {
      s.ctx = cachedProject(folderOf(s), s.machine);
      if (!hasProject(s.ctx)) continue;
      const key = planetKey(s.ctx);
      if (!planets.has(key)) planets.set(key, { key, name: s.ctx.name, path: s.ctx.planet, machine: s.ctx.machine, all: [], here: [] });
      planets.get(key).all.push(s);
    }
    const pal = palette(t);
    this.assignSlots([...planets.keys()]);
    for (const p of planets.values()) {
      Object.assign(p, slotPos(this.slots[p.key]));
      p.color = pal[hash(p.key) % pal.length];
    }

    // Where each rocket is: at its planet while working or waiting, in low orbit when it
    // works without a known project, at the base when available or finished.
    const orbit = [], hangar = [], placed = [];
    for (const s of [...list].sort((a, b) => a.address.localeCompare(b.address, undefined, { numeric: true }))) {
      const active = s.status === "working" || s.status === "blocked";
      if (active && hasProject(s.ctx)) planets.get(planetKey(s.ctx)).here.push(s);
      else if (active) orbit.push(s);
      else hangar.push(s);
    }
    for (const p of planets.values()) {
      p.r = 24 + Math.min(10, p.all.length * 2);
      p.here.forEach((s, i) => {
        const perRing = 3, ring = Math.floor(i / perRing), n = Math.min(perRing, p.here.length - ring * perRing);
        // Rockets share the upper arc (195°..345°, screen y grows down): the planet label stays clear below.
        const a = (n === 1 ? 245 : 205 + (130 / (n - 1)) * (i % perRing) + ring * 20) * Math.PI / 180, d = p.r + 64 + ring * 46;
        placed.push({ s, x: p.x + d * Math.cos(a), y: p.y + d * Math.sin(a), where: p });
      });
    }
    orbit.forEach((s, i) => {
      const a = (-58 + i * 40) * Math.PI / 180, d = earth.r + 84 + Math.floor(i / 6) * 44;
      placed.push({ s, x: earth.x + d * Math.cos(a), y: earth.y + d * Math.sin(a), where: null });
    });
    // The hangar under the Earth: a grid that adds columns before it runs off the bottom.
    // Available rockets carry no second line (the base already says it), so rows stay short.
    const rowH = hangar.some((s) => s.status === "done") ? 72 : 60;
    const hx0 = 12, hy0 = earth.y + earth.r + 74;
    const rowsFit = Math.max(1, Math.floor((H - hy0 - 6) / rowH));
    const cols = Math.max(1, Math.floor((region.x0 - 40 - hx0) / RW), Math.ceil(hangar.length / rowsFit));
    hangar.forEach((s, i) => placed.push({ s, x: hx0 + RW / 2 + (i % cols) * RW, y: hy0 + 17 + Math.floor(i / cols) * rowH, where: null }));

    const counts = { working: 0, blocked: 0, done: 0, idle: 0 };
    for (const s of list) counts[s.status] = (counts[s.status] ?? 0) + 1;

    return div().id("mc-map").size_full().relative().overflow_hidden().bg(t.background).text_color(t.foreground)
      .on_size_change((size, cx) => {
        if (Math.abs(size.width - this.size.width) > 0.5 || Math.abs(size.height - this.size.height) > 0.5) { this.size = size; cx.notify(); }
      })
      .on_click((_e, cx) => { if (this.chooser) { this.chooser = null; cx.notify(); } })
      .child(this.stars(W, H, t))
      .child(this.trajectories(earth, [...planets.values()].filter((p) => p.here.length), W, H))
      .child(this.earthView(earth, t, hangar.length))
      .children([...planets.values()].map((p) => this.planetView(p, t, sel)))
      .children(placed.map((r) => this.rocketView(r, t, sel, motion)))
      .child(this.header(t, counts, list.length))
      .when(list.length === 0, (el) => el.child(v_flex().absolute().left(region.x0).top(H / 2 - 30).w(Math.max(220, region.x1 - region.x0)).gap(4)
        .child(div().text_size(14).font_semibold().child("No hay agentes en tus spaces"))
        .child(div().text_size(12).text_color(t.dim).child("Inicia uno con + en la barra de pestañas; aparecerá en la base."))))
      .when(Boolean(this.chooser && planets.has(this.chooser)), (el) => el.child(this.chooserView(planets.get(this.chooser), t, sel, W, H)));
  }

  stars(W, H, t) {
    const dots = [];
    for (let i = 0; i < 46; i++) {
      const h = hash(`star${i}`), x = (h % 1000) / 1000 * W, y = ((h >>> 10) % 1000) / 1000 * H, s = 1 + (h % 3 === 0);
      dots.push(div().absolute().left(x).top(y).size(s).rounded_full().bg(t.dim).opacity(0.25 + ((h >>> 20) % 5) / 12));
    }
    return div().absolute().inset_0().children(dots);
  }

  trajectories(earth, planets, W, H) {
    if (!planets.length || W < 10 || H < 10) return div();
    const pct = (v, total) => `${(v / total) * 100}%`;
    const t = theme();
    return div().absolute().inset_0().children(planets.map((p) => {
      const sx = earth.x + earth.r * 0.9, sy = earth.y - earth.r * 0.3, ex = p.x - p.r * 0.95, ey = p.y;
      const mx = (sx + ex) / 2, my = Math.min(sy, ey) - Math.max(40, Math.abs(ex - sx) * 0.18);
      const path = PathBuilder.stroke(1.5).dash_array([5, 7]).move_to(pct(sx, W), pct(sy, H)).curve_to(pct(ex, W), pct(ey, H), pct(mx, W), pct(my, H)).build();
      const blocked = p.here.some((s) => s.status === "blocked");
      return div().absolute().inset_0().child(globalThis.window.paint_path(path, (blocked ? t.blocked : p.color) + "88").size_full());
    }));
  }

  earthView(e, t, docked) {
    const size = e.r * 2;
    return v_flex().absolute().left(e.x - 70).top(e.y - e.r).w(140).items_center().gap(6)
      .child(div().size(size + 18).rounded_full().bg(t.ansi4 + "14").flex().items_center().justify_center()
        .child(image("mods/mission-control/earth.svg").size(size)))
      .child(div().text_size(12).font_semibold().child("Base"))
      .child(div().text_size(10.5).text_color(t.dim).child(docked ? `${docked} en base` : "Sin agentes en base"));
  }

  planetView(p, t, sel) {
    const selectedHere = sel && p.all.some((s) => s.address === sel.address);
    const waiting = p.here.filter((s) => s.status === "blocked").length, working = p.here.filter((s) => s.status === "working").length;
    const sub = [working && `${working} trabajando`, waiting && `${waiting} en espera`].filter(Boolean).join(" · ") || `${p.all.length} ${p.all.length === 1 ? "sesión" : "sesiones"}`;
    return div().id(`planet-${p.key}`).absolute().left(p.x - 80).top(p.y - p.r).w(160).cursor_pointer()
      .on_mouse_down("left", stop)
      .on_click((_e, cx) => {
        cx.stop_propagation();
        if (p.all.length === 1) selectSession(p.all[0]);
        else { this.chooser = this.chooser === p.key ? null : p.key; cx.notify(); }
      })
      .child(v_flex().w_full().items_center().gap(5)
        .child(div().relative().size(p.r * 2).rounded_full().bg(p.color + "d0").border(selectedHere ? 2 : 1).border_color(selectedHere ? t.foreground : p.color)
          .child(div().absolute().left(p.r * 0.45).top(p.r * 0.35).size(p.r * 0.55).rounded_full().bg("#ffffff26")))
        .child(div().max_w(160).px(7).py(1).rounded(6).bg(selectedHere ? t.selected : t.background + "b0").truncate().text_size(12).font_semibold().child(p.name))
        .child(div().max_w(160).truncate().text_size(10.5).text_color(waiting ? t.blocked : t.dim).child(p.machine ? `${p.machine} · ${sub}` : sub)));
  }

  rocketView({ s, x, y, where }, t, sel, motion) {
    const selected = sel?.address === s.address, color = identityColor(s, t);
    const ring = selected ? t.accent : s.status === "blocked" ? t.blocked : t.input;
    const words = statusWords(s);
    const sub = s.status === "blocked" || s.reportedError ? words.label
      : s.status === "done" ? "Terminó · sin revisar"
      : s.status === "working" ? (where ? (s.ctx.worktree ? `worktree ${s.ctx.branch ?? ""}` : "Trabajando") : "Trabajando · sin proyecto")
      : "Disponible";
    const icon = div().relative().size(34)
      .child(div().size(34).rounded_full().bg(t.raised).border(selected ? 2 : 1).border_color(ring).flex().items_center().justify_center()
        .child(svg("mods/mission-control/rocket.svg").size(19).text_color(color)))
      .child(div().absolute().left(22).top(21).child(avatar(s.program, 15, t)))
      .when(s.status === "working", (el) => el.child(div().absolute().left(14).top(35).w(6).h(7).rounded_full().bg(t.blocked)
        .when(motion, (f) => f.loop("opacity", { from: 0.25, to: 0.9, period: 1100 }))))
      .when(s.status === "blocked", (el) => el.child(div().absolute().left(-4).top(-5).size(15).rounded_full().bg(t.blocked).flex().items_center().justify_center()
        .text_size(10).font_bold().text_color(t.background).child("!")))
      .when(s.status === "done", (el) => el.child(div().absolute().left(-4).top(-5).size(15).rounded_full().bg(t.done).flex().items_center().justify_center()
        .text_size(9).font_bold().text_color(t.background).child("✓")));
    return v_flex().id(`rocket-${s.address}`).absolute().left(x - RW / 2).top(y - 17).w(RW).items_center().gap(3).cursor_pointer()
      .when(motion, (el) => el.transition("left", { duration: 1500, easing: "ease-in-out" }).transition("top", { duration: 1500, easing: "ease-in-out" }))
      .tooltip(`${s.name} (${s.program?.name ?? "agente"} ${s.short}) · ${words.label}${s.title ? ` · ${s.title}` : ""}`)
      .on_mouse_down("left", stop)
      .on_click((_e, cx) => { cx.stop_propagation(); this.chooser = null; selectSession(s); })
      .child(icon)
      .child(div().max_w(RW).px(6).py(1).rounded(6).truncate().text_size(11).font_medium()
        .bg(selected ? t.selected : t.background + "c8").border_1().border_color(selected ? t.accent : t.background + "00")
        .text_color(selected ? t.foreground : t.muted).child(s.name))
      .when(s.status !== "idle", (el) => el.child(div().max_w(RW).truncate().text_size(10).text_color(s.status === "blocked" ? t.blocked : s.status === "done" ? t.done : t.dim).child(sub)));
  }

  header(t, c, total) {
    const chip = (n, label, color) => h_flex().gap(5).items_center().px(8).h(22).rounded(11).bg(t.raised).text_size(11)
      .child(div().size(6).rounded_full().bg(color)).child(`${n} ${label}`);
    return h_flex().absolute().left(16).top(14).right(16).gap(8).items_center().flex_wrap()
      .child(svg("mods/mission-control/orbit.svg").size(16).text_color(t.accent))
      .child(div().text_size(14).font_semibold().child("IT Mission Control"))
      .child(div().text_size(11).text_color(t.dim).mr(4).child(`${total} ${total === 1 ? "sesión" : "sesiones"}`))
      .when(c.working > 0, (el) => el.child(chip(c.working, "trabajando", t.working)))
      .when(c.blocked > 0, (el) => el.child(chip(c.blocked, "necesitan intervención", t.blocked)))
      .when(c.done > 0, (el) => el.child(chip(c.done, "terminaron sin revisar", t.done)))
      .when(c.idle > 0, (el) => el.child(chip(c.idle, "disponibles", t.dim)));
  }

  chooserView(p, t, sel, W, H) {
    const w = 270, h = 52 + p.all.length * 44;
    const left = Math.min(Math.max(10, p.x + p.r + 14), W - w - 10), top = Math.min(Math.max(60, p.y - 30), Math.max(60, H - h - 10));
    return v_flex().id("mc-chooser").absolute().left(left).top(top).w(w).p(6).gap(2).rounded(12).bg(t.popover).border_1().border_color(t.input).shadow_lg()
      .on_mouse_down("left", stop).on_click(stop)
      .child(h_flex().px(8).h(30).items_center().gap(6)
        .child(div().size(8).rounded_full().bg(p.color))
        .child(div().flex_1().min_w(0).truncate().text_size(12).font_semibold().child(`${p.name}: elige una sesión`))
        .child(div().id("mc-chooser-x").px(6).rounded(6).text_color(t.dim).cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => { cx.stop_propagation(); this.chooser = null; cx.notify(); }).child("×")))
      .children(p.all.map((s) => {
        const words = statusWords(s);
        return h_flex().id(`mc-pick-${s.address}`).h(42).px(8).gap(9).items_center().rounded(8).cursor_pointer()
          .when(sel?.address === s.address, (el) => el.bg(t.selected)).hover((st) => st.bg(t.hover))
          .on_click((_e, cx) => { cx.stop_propagation(); this.chooser = null; selectSession(s); cx.notify(); })
          .child(div().size(26).rounded_full().bg(t.raised).border_1().border_color(identityColor(s, t)).flex().items_center().justify_center()
            .child(svg("mods/mission-control/rocket.svg").size(14).text_color(identityColor(s, t))))
          .child(v_flex().flex_1().min_w(0)
            .child(div().truncate().text_size(12).child(s.name))
            .child(div().truncate().text_size(10.5).text_color(t.dim).child([s.short, s.spaceName, s.ctx.worktree ? `worktree ${s.ctx.branch ?? ""}` : s.ctx.branch].filter(Boolean).join(" · "))))
          .child(div().text_size(10.5).text_color(t[words.tone] ?? t.dim).child(words.label));
      }));
  }
}
