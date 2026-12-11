// Code: the selected session's project as a lazy tree with a read-only viewer,
// and its real git changes with diffs. Read-only throughout.
import { div, svg } from "gpui-kit";
import { v_flex, h_flex, Editor, EditorState, Scrollbar, v_virtual_list } from "gpui-base";
import { theme, settings, readTextFile, watchFolder, checking, shared, setShared, pickFolder, nextCommand, run } from "herdr";
import { sessions, folderOf, cachedProject, needsResolve, ensureProject, hasProject, statusWords, norm, same, base, ago, lower } from "./adapter.js";
import { selectedSession, selectSession, focusMoved, settleFocus } from "./selection.js";
import { recentList, forgetRecent, continueProject } from "./recent.js";
import { listFolder, loadChanges, countUntracked, loadDiff, HEAVY, NOISE, relTo } from "./git.js";
import { identityColor } from "./map.js";

const LANG = { ts: "js", tsx: "js", mts: "js", cts: "js", jsx: "js", mjs: "js", cjs: "js", toml: "yaml", yml: "yaml", jsonc: "json", svelte: "html", vue: "html", htm: "html", ps1: "bash", sh: "bash", zsh: "bash", md: "markdown" };
const MARK = { M: ["M", "blocked", "modificado"], A: ["A", "ansi2", "nuevo (preparado)"], "?": ["N", "ansi2", "nuevo sin seguimiento"], D: ["D", "ansi1", "eliminado"], R: ["R", "ansi4", "renombrado"], U: ["U", "ansi1", "en conflicto"] };
const RANK = { U: 5, D: 4, R: 3, A: 2, "?": 2, M: 1 };
const SECTIONS = [
  ["staged", "Preparados para commit"],
  ["unstaged", "Sin preparar"],
  ["untracked", "Sin seguimiento"],
];
const stop = (_e, cx) => cx.stop_propagation();
const parentOf = (rel) => (rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "");

export class CodeView {
  init(_props, cx) {
    this.size = { width: 460, height: 700 };
    this.follow = false;
    this.saved = new Map();
    this.gen = 0;
    this.p = null;
    if (checking()) return;
    cx.timer.every(10000, (cx) => this.tick(cx));
    // keys.json can bind these: "mission-control.project", ".changes", ".follow", ".next".
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        const name = typeof c === "string" ? c : c?.name;
        const p = this.p;
        if (p && (name === "project" || name === "changes")) p.tab = name;
        else if (name === "follow") this.follow = !this.follow;
        else if (p && name === "next") this.nextChange(cx);
        else if (typeof name === "string" && name.startsWith("assign")) {
          // "assign:<folder>" gives the selected session that project folder; "assign:" clears it.
          // "assign:@t1w <folder>" (or "assign:@t1w") names the session instead.
          let arg = name.slice(name.indexOf(":") + 1).trim(), list = sessions(), s = selectedSession(list);
          if (arg.startsWith("@")) {
            const sp = arg.indexOf(" "), addr = sp < 0 ? arg.slice(1) : arg.slice(1, sp);
            s = list.find((x) => x.address === addr) ?? null;
            arg = sp < 0 ? "" : arg.slice(sp + 1).trim();
          }
          const folder = arg;
          if (s && name.includes(":")) {
            const next = { ...(shared("mission.projects") ?? {}) };
            if (folder) next[s.address] = norm(folder); else delete next[s.address];
            setShared("mission.projects", next);
          }
        }
        cx.notify();
      }
    });
  }

  // Selects the next change in the Changes list (wrapping).
  nextChange(cx) {
    const p = this.p, c = p.changes;
    if (!c) return;
    const all = SECTIONS.flatMap(([id]) => c[id].map((f) => [id, f]));
    if (!all.length) return;
    const i = all.findIndex(([id, f]) => p.pick?.section === id && p.pick?.path === f.path);
    const [id, f] = all[(i + 1) % all.length];
    p.tab = "changes";
    if (p.pick) p.pick = null;
    this.pickChange(id, f, cx);
  }

  close() { this.teardown(); }

  teardown() {
    this.watch?.cancel(); this.watch = null;
    this.editor?.release(); this.editor = null; this.editorFile = null;
    this.gen++;
  }

  // A new project: drop everything of the previous one (no stale files), keep its UI choices.
  switchProject(ctx, cx) {
    if (this.p) this.saved.set(this.p.key, { open: this.p.open, file: this.p.file, tab: this.p.tab, pick: this.p.pick });
    this.teardown();
    if (!ctx) { this.p = null; return; }
    const saved = this.saved.get(ctx.key);
    this.p = {
      key: ctx.key, root: ctx.root, on: ctx.machine ?? null, repo: ctx.state === "repo",
      entries: new Map(), limited: new Set(), dirErrors: new Map(), open: new Set(saved?.open ?? []), pendingDirs: new Set(),
      file: saved?.file ?? null, fileNote: null, fileText: null, tab: saved?.tab ?? "project",
      changes: null, changesError: null, pick: saved?.pick ?? null, diff: null, diffWidth: 300,
      marks: new Map(), dirMarks: new Set(), deleted: new Map(), lastChange: null, loading: true,
    };
    if (!checking()) this.loadAll(cx);
  }

  tick(cx) {
    // Other machines can't be watched, and a watch can be refused: poll those gently.
    if (this.p && (this.p.on || this.p.watchFailed)) this.loadAll(cx);
    // A lookup still pending or due again (branch changes) gets a new render to retry.
    const s = selectedSession(sessions());
    if (s && needsResolve(folderOf(s), s.machine)) cx.notify();
  }

  loadAll(cx, change) {
    const p = this.p, gen = this.gen;
    if (!p) return;
    if (p.busy) { p.again = true; return; }
    p.busy = true;
    const cur = () => this.gen === gen;
    cx.spawn(async (cx) => {
      try {
        const dirs = change && !change.all ? ["", ...change.dirs].filter((d, i, a) => a.indexOf(d) === i && (d === "" || p.open.has(d))) : ["", ...p.open];
        for (const d of dirs) { if (!cur()) return; await this.loadDir(d, gen); }
        if (p.repo && (!change || change.all || change.git || change.files.size)) {
          try {
            const c = await loadChanges(p.root, p.on);
            if (!cur()) return;
            p.changes = c; p.changesError = null; this.computeMarks();
            const all = c.untracked;
            cx.spawn(async (cx) => { await countUntracked(p.root, p.on, all, cur); if (cur()) cx.notify(); });
          } catch (e) { if (cur()) p.changesError = String(e.message ?? e); }
        }
        if (!cur()) return;
        p.loading = false;
        if (!p.watching) this.startWatch(cx, gen);
        if (p.file && (!change || change.all || change.files.has(p.file))) await this.readFile(p.file, gen, true);
        if (p.pick && (!change || change.all || change.git || change.files.has(p.pick.path))) await this.refreshDiff(gen);
      } finally {
        if (cur()) {
          p.busy = false;
          if (p.again) { p.again = false; this.loadAll(cx); }
          cx.notify();
        }
      }
    });
  }

  async loadDir(rel, gen) {
    const p = this.p;
    try {
      const { entries, limited } = await listFolder(rel ? `${p.root}/${rel}` : p.root, p.on);
      if (this.gen !== gen) return;
      p.entries.set(rel, entries); p.dirErrors.delete(rel);
      if (limited) p.limited.add(rel); else p.limited.delete(rel);
    } catch (e) {
      if (this.gen !== gen) return;
      p.entries.set(rel, []);
      p.dirErrors.set(rel, "No se puede leer esta carpeta (no existe o no hay acceso).");
    }
  }

  computeMarks() {
    const p = this.p, c = p.changes, marks = new Map(), deleted = new Map(), dirs = new Set();
    for (const list of [c.staged, c.unstaged, c.untracked]) for (const f of list) {
      const old = marks.get(f.path);
      if (!old || RANK[f.code] > RANK[old]) marks.set(f.path, f.code);
    }
    for (const [path, code] of marks) {
      if (code === "D") { const d = parentOf(path); if (!deleted.has(d)) deleted.set(d, []); deleted.get(d).push(path.split("/").pop()); }
      for (let d = parentOf(path); d; d = parentOf(d)) dirs.add(d);
    }
    p.marks = marks; p.deleted = deleted; p.dirMarks = dirs;
  }

  startWatch(cx, gen) {
    const p = this.p;
    p.watching = true;
    if (p.on) return;
    cx.spawn(async (cx) => {
      while (this.gen === gen) {
        const w = watchFolder(p.root);
        this.watch = w;
        let paths;
        try { paths = await w; } catch { if (this.gen === gen) p.watchFailed = true; return; }
        if (this.gen !== gen) return;
        this.onPaths(paths, cx, gen);
      }
    });
  }

  // Coalesces a burst of file events into one refresh of only what changed.
  onPaths(paths, cx, gen) {
    const p = this.p;
    const ch = (this.pending ??= { all: false, git: false, dirs: new Set(), files: new Set(), latest: null });
    for (const raw of paths) {
      const path = norm(raw);
      if (same(path, p.root)) { ch.all = true; continue; }
      const rel = relTo(path, p.root);
      if (rel === null) continue;
      if (/^\.git(\/|$)/i.test(rel)) { if (!NOISE.test(`/${rel}`)) ch.git = true; continue; }
      if (NOISE.test(`/${rel}`)) continue;
      ch.files.add(rel); ch.dirs.add(parentOf(rel)); ch.latest = rel;
    }
    if (!ch.all && !ch.git && !ch.files.size) { this.pending = null; return; }
    if (this.debounce) return;
    this.debounce = true;
    cx.timer.after(400, (cx) => {
      this.debounce = false;
      const c = this.pending; this.pending = null;
      if (this.gen !== gen || !c) return;
      if (c.latest) {
        p.lastChange = { rel: c.latest, at: Date.now() };
        if (this.follow) this.followFile(c.latest, gen, cx);
      }
      this.loadAll(cx, c);
    });
  }

  // Follow mode: open the newest changed file, only if it reads as text.
  followFile(rel, gen, cx) {
    const p = this.p;
    cx.spawn(async (cx) => {
      const text = await readTextFile(`${p.root}/${rel}`, { on: p.on }).catch(() => undefined);
      if (this.gen !== gen || !this.follow || typeof text !== "string" || text.includes("\0")) return;
      for (let d = parentOf(rel); d; d = parentOf(d)) if (!p.open.has(d)) { p.open.add(d); await this.loadDir(d, gen); }
      p.file = rel; p.tab = "project";
      await this.readFile(rel, gen, true);
      cx.notify();
    });
  }

  toggleDir(rel, cx) {
    const p = this.p, gen = this.gen;
    if (p.open.has(rel)) {
      for (const d of [...p.open]) if (d === rel || d.startsWith(rel + "/")) { p.open.delete(d); p.entries.delete(d); }
    } else {
      p.open.add(rel);
      if (!p.entries.has(rel) && !p.pendingDirs.has(rel)) {
        p.pendingDirs.add(rel);
        cx.spawn(async (cx) => { await this.loadDir(rel, gen); if (this.gen === gen) p.pendingDirs.delete(rel); cx.notify(); });
      }
    }
    cx.notify();
  }

  openFile(rel, cx) {
    const p = this.p, gen = this.gen;
    p.file = rel; p.fileNote = null;
    if (this.editorFile !== rel) { this.editor?.release(); this.editor = null; this.editorFile = null; }
    cx.spawn(async (cx) => { await this.readFile(rel, gen, false); cx.notify(); });
    cx.notify();
  }

  async readFile(rel, gen, keep) {
    const p = this.p;
    let text, failed = false;
    try { text = await readTextFile(`${p.root}/${rel}`, { on: p.on }); } catch { failed = true; }
    if (this.gen !== gen || p.file !== rel) return;
    const drop = () => { this.editor?.release(); this.editor = null; this.editorFile = null; p.fileText = null; };
    if (failed) { drop(); p.fileNote = "No se puede mostrar: el archivo supera 1 MiB, es una carpeta o no hay acceso."; return; }
    if (text === null) { drop(); p.fileNote = p.marks.get(rel) === "D" ? "Este archivo fue eliminado. Su diferencia está en Cambios." : "El archivo ya no existe."; return; }
    if (text.includes("\0")) { drop(); p.fileNote = "Archivo binario: no hay vista de texto."; return; }
    const value = text.length > 400000 ? text.slice(0, 400000) + "\n… (vista recortada a 400.000 caracteres)" : text;
    p.fileNote = null;
    if (keep && this.editor && this.editorFile === rel) { if (p.fileText !== value) this.editor.set_value(value); }
    else {
      this.editor?.release();
      const t = theme(), ext = rel.includes(".") ? rel.split(".").pop().toLowerCase() : "txt";
      this.editor = EditorState.new({ language: LANG[ext] ?? ext, readonly: true, value,
        font_family: settings().font_family, font_size: 12,
        syntax: { keyword: t.ansi5, string: t.ansi2, comment: t.dim, function: t.ansi4, type: t.ansi3, number: t.ansi1, constant: t.ansi6 } });
      this.editorFile = rel;
    }
    p.fileText = value;
  }

  pickChange(section, f, cx) {
    const p = this.p, gen = this.gen;
    const again = p.pick && p.pick.section === section && p.pick.path === f.path;
    p.pick = again ? null : { section, path: f.path, from: f.from ?? null };
    p.diff = null;
    if (p.pick) cx.spawn(async (cx) => { await this.refreshDiff(gen); cx.notify(); });
    cx.notify();
  }

  async refreshDiff(gen) {
    const p = this.p, pick = p.pick;
    if (!pick || !p.changes) return;
    const f = p.changes[pick.section]?.find((x) => x.path === pick.path);
    if (!f) { p.diff = { note: "Este cambio ya no está pendiente en esta sección (se preparó, se descartó o se confirmó)." }; return; }
    let d;
    try { d = await loadDiff(p.root, p.on, pick.section, f); }
    catch (e) { d = { note: `No se puede mostrar la diferencia: ${String(e.message ?? e)}` }; }
    if (this.gen !== gen || p.pick !== pick) return;
    p.diff = d;
    p.diffWidth = Math.max(300, ...(d.rows ?? []).map((r) => (r.text.length + 1) * 7 + 80));
  }

  assignFolder(s, cx) {
    cx.spawn(async (cx) => {
      const folder = await pickFolder({ prompt: "Usar como proyecto" });
      if (!folder) return;
      setShared("mission.projects", { ...(shared("mission.projects") ?? {}), [s.address]: norm(folder) });
      cx.notify();
    });
  }

  clearFolder(s) {
    const next = { ...(shared("mission.projects") ?? {}) };
    delete next[s.address];
    setShared("mission.projects", next);
  }

  render(cx) {
    const t = theme();
    const list = sessions();
    if (focusMoved(list) && !checking()) cx.spawn(async () => settleFocus(sessions()));
    const sel = selectedSession(list);
    const folder = folderOf(sel);
    if (sel) ensureProject(cx, folder, sel.machine);
    const ctx = sel ? cachedProject(folder, sel.machine) : { state: "none" };
    const key = hasProject(ctx) ? `${ctx.machine ?? ""}|${norm(ctx.root).toLowerCase()}` : null;
    if (key !== (this.p?.key ?? null)) this.switchProject(key ? { ...ctx, key } : null, cx);

    return v_flex().id("mc-code").size_full().min_h(0).overflow_hidden().bg(t.background).text_color(t.foreground).text_size(13)
      .on_size_change((size, cx) => { if (Math.abs(size.height - this.size.height) > 0.5 || Math.abs(size.width - this.size.width) > 0.5) { this.size = size; cx.notify(); } })
      .child(this.header(t, sel, ctx))
      .child(this.recents(t, list))
      .child(this.p ? this.body(t, sel) : this.empty(t, sel, ctx));
  }

  // ---- Recientes ----
  // The last projects sessions worked in. A click goes to the live terminal if there is one,
  // else opens a terminal that continues the project's last Claude session.
  recents(t, list) {
    const all = recentList();
    if (!all.length) return div();
    const open = this.recentOpen ?? !this.p; // open by default only when no project is shown
    const live = new Map();
    for (const s of list) {
      const p = cachedProject(folderOf(s), s.machine);
      if (!hasProject(p)) continue;
      const k = `${p.machine ?? ""}|${lower(p.planet)}`;
      const cur = live.get(k);
      if (!cur || s.focused || (s.status === "working" && cur.status !== "working")) live.set(k, s);
    }
    const shown = all.slice(0, this.p ? 6 : 10);
    const head = h_flex().id("mc-rec-head").flex_none().h(30).px(14).gap(6).items_center().cursor_pointer().hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => { this.recentOpen = !open; cx.notify(); })
      .child(svg(`mods/files/chevron-${open ? "down" : "right"}.svg`).size(11).text_color(t.dim))
      .child(div().text_size(10.5).font_semibold().text_color(t.dim).child(`PROYECTOS RECIENTES (${all.length})`))
      .child(div().flex_1())
      .when(!open, (e) => e.child(div().min_w(0).truncate().text_size(10.5).text_color(t.dim).child(all.slice(0, 3).map((x) => x.name).join(" · "))));
    const row = (e) => {
      const s = live.get(e.key), busy = this.launching === e.key;
      const words = s ? statusWords(s) : null;
      const action = s ? "Ir a la terminal" : e.sessionId ? "Continuar" : "Abrir";
      const tip = s ? `${s.name} sigue abierto: te lleva a su terminal.`
        : e.sessionId ? `Abre una terminal y retoma la última conversación de Claude Code en ${e.name}.`
        : `Abre una terminal con Claude Code en ${e.path}.`;
      return h_flex().id(`mc-rec-${e.key}`).h(30).flex_none().px(8).gap(8).items_center().rounded(7).cursor_pointer()
        .hover((x) => x.bg(t.hover)).tooltip(tip)
        .on_click((_e, cx) => this.continueRecent(e, s, cx))
        .child(div().size(7).flex_none().rounded_full().bg(s ? (t[words.tone] ?? t.done) : t.border))
        .child(v_flex().flex_1().min_w(0)
          .child(h_flex().gap(6).items_center().min_w(0)
            .child(div().min_w(0).truncate().text_size(12.5).font_medium().child(e.name))
            .when(Boolean(e.branch), (x) => x.child(div().flex_none().max_w(110).truncate().text_size(10).text_color(t.ansi4).child(e.branch))))
          .child(div().min_w(0).truncate().text_size(10).text_color(t.dim)
            .child(s ? `${s.name} · ${words.label}` : `${ago(e.at)}${e.machine ? ` · ${e.machine}` : ""}`)))
        .child(div().flex_none().px(8).h(22).flex().items_center().rounded(11).text_size(10.5)
          .bg(s ? t.raised : t.solid).text_color(s ? t.foreground : t.solid_foreground).border_1().border_color(s ? t.border : t.solid)
          .child(busy ? "Abriendo…" : action))
        .child(div().id(`mc-rec-x-${e.key}`).flex_none().w(16).text_center().text_size(12).text_color(t.dim).hover((x) => x.text_color(t.foreground))
          .tooltip("Quitar de recientes").on_mouse_down("left", stop)
          .on_click((_e, cx) => { cx.stop_propagation(); forgetRecent(e.key); cx.notify(); })
          .child("×"));
    };
    return v_flex().flex_none().border_b(1).border_color(t.border)
      .child(head)
      .when(open, (x) => x.child(v_flex().px(6).pb(6).gap(1).children(shown.map(row))));
  }

  continueRecent(e, live, cx) {
    if (live) {
      selectSession(live);
      run("layout.select", { stack: "center-body", child: "main" });
      cx.notify();
      return;
    }
    if (this.launching) return;
    this.launching = e.key;
    cx.spawn(async (cx) => {
      try {
        const r = await continueProject(e).catch(() => null);
        // Herdr adopts the new terminal a moment later: then show it.
        if (r) cx.timer.after(900, () => {
          run("space.select", { id: r.space });
          run("tab.select", { id: r.tab });
          run("tab.rename", { id: r.tab, name: e.name });
          run("pane.focus", { terminal: r.address });
          run("layout.select", { stack: "center-body", child: "main" });
        });
        else run("layout.select", { stack: "center-body", child: "main" });
      } finally { this.launching = null; cx.notify(); }
    });
    cx.notify();
  }

  header(t, sel, ctx) {
    const words = sel ? statusWords(sel) : null;
    const chip = (text, color) => div().flex_none().px(7).h(20).flex().items_center().rounded(10).bg(t.raised).border_1().border_color(t.border).text_size(10.5).text_color(color ?? t.muted).max_w(170).truncate().child(text);
    return v_flex().flex_none().px(14).pt(12).pb(10).gap(6).border_b(1).border_color(t.border)
      .child(h_flex().gap(8).items_center()
        .child(svg("mods/mission-control/code.svg").size(15).text_color(t.accent))
        .child(div().font_semibold().child("Code"))
        .child(div().flex_1())
        .when(Boolean(sel), (el) => el.child(h_flex().min_w(0).gap(6).items_center().px(8).h(24).rounded(12).bg(t.raised)
          .child(div().size(8).rounded_full().bg(identityColor(sel, t)))
          .child(div().max_w(150).truncate().text_size(11.5).child(sel.name))
          .child(div().text_size(10.5).text_color(t[words.tone] ?? t.dim).child(words.label)))))
      .when(hasProject(ctx), (el) => el
        .child(h_flex().gap(6).items_center().flex_wrap()
          .child(div().max_w(220).truncate().text_size(15).font_semibold().child(ctx.name))
          .when(Boolean(ctx.branch), (e) => e.child(chip(`${ctx.detached ? "commit" : "rama"} ${ctx.branch}`, t.ansi4)))
          .when(Boolean(ctx.worktree), (e) => e.child(chip(`worktree ${base(ctx.worktree)}`, t.ansi5)))
          .when(ctx.state === "folder", (e) => e.child(chip("carpeta sin Git", t.dim)))
          .when(Boolean(ctx.machine), (e) => e.child(chip(`máquina ${ctx.machine}`, t.ansi6)))
          .when(Boolean(sel?.override), (e) => e.child(chip("asignada a mano", t.blocked))))
        .child(h_flex().gap(6).items_center()
          .child(div().flex_1().min_w(0).text_size(11).text_color(t.dim).truncate().text_ellipsis_start().child(ctx.root))
          .when(Boolean(sel?.override), (e) => e.child(div().id("mc-unassign").flex_none().text_size(10.5).text_color(t.dim).cursor_pointer().hover((s) => s.text_color(t.foreground))
            .on_click((_e, cx) => { this.clearFolder(sel); cx.notify(); }).child("Quitar asignación")))));
  }

  empty(t, sel, ctx) {
    const box = (title, text, extra) => v_flex().flex_1().p(18).gap(8).child(div().text_size(13).font_semibold().child(title)).child(div().text_size(12).text_color(t.muted).child(text)).when(Boolean(extra), (e) => e.child(h_flex().child(extra)));
    const assign = sel && h_flex().id("mc-assign").mt(4).h(30).px(12).gap(6).items_center().rounded(8).bg(t.solid).text_color(t.solid_foreground).text_size(12).cursor_pointer()
      .on_mouse_down("left", stop).on_click((_e, cx) => this.assignFolder(sel, cx)).child("Asignar carpeta de proyecto…");
    if (!sel) return box("Ninguna sesión seleccionada", "Selecciona un cohete en el mapa, un agente en la barra lateral o una pestaña: Code mostrará su proyecto.");
    switch (ctx.state) {
      case "loading": return box("Buscando el proyecto…", `Resolviendo la carpeta de ${sel.name}.`);
      case "none": return box("Sin carpeta conocida", "Herdr no informa la carpeta de esta sesión.", assign);
      case "home": return box("Sin proyecto asociado",
        `${sel.name} trabaja en tu carpeta personal (${ctx.folder}), que no es un proyecto. Para no mostrar toda tu carpeta personal, Code no lista sus archivos. Si esta sesión trabaja en un proyecto concreto, asígnalo:`, assign);
      case "missing": return box("Carpeta no disponible", `La carpeta ${ctx.folder} ya no existe o no es accesible.`, assign);
      case "offline": return box("Máquina no disponible", `No se puede consultar ${ctx.folder} en ${sel.machine}. Se reintentará en unos segundos.`);
      default: return box("No se puede leer el proyecto", ctx.error ?? "Error desconocido.");
    }
  }

  body(t, sel) {
    const p = this.p, c = p.changes;
    const totals = c ? [...c.staged, ...c.unstaged, ...c.untracked].reduce((a, f) => ({ add: a.add + (f.add ?? 0), del: a.del + (f.del ?? 0) }), { add: 0, del: 0 }) : null;
    const nChanged = c ? c.staged.length + c.unstaged.length + c.untracked.length : 0;
    const tabBtn = (id, label, extra) => h_flex().id(`mc-tab-${id}`).h(28).px(11).gap(6).items_center().rounded(14).cursor_pointer().text_size(12)
      .bg(p.tab === id ? t.selected : t.background).border_1().border_color(p.tab === id ? t.input : t.background).text_color(p.tab === id ? t.foreground : t.muted)
      .hover((s) => s.bg(t.hover)).on_click((_e, cx) => { p.tab = id; cx.notify(); }).child(label).when(Boolean(extra), (e) => e.child(h_flex().child(extra)));
    return v_flex().flex_1().min_h(0)
      .child(h_flex().flex_none().px(10).py(7).gap(6).items_center().border_b(1).border_color(t.border)
        .child(tabBtn("project", "Proyecto"))
        .child(tabBtn("changes", "Cambios", !p.repo ? null : h_flex().gap(5).text_size(10.5)
          .child(div().text_color(t.dim).child(c ? String(nChanged) : "…"))
          .when(Boolean(totals?.add), (e) => e.child(div().text_color(t.ansi2).child(`+${totals.add}`)))
          .when(Boolean(totals?.del), (e) => e.child(div().text_color(t.ansi1).child(`−${totals.del}`)))))
        .child(div().flex_1())
        .child(h_flex().id("mc-follow").h(26).px(9).gap(6).items_center().rounded(13).cursor_pointer().text_size(11)
          .bg(this.follow ? t.selected : t.background).border_1().border_color(this.follow ? t.accent : t.border).text_color(this.follow ? t.foreground : t.dim)
          .tooltip(this.follow ? "Pausar: el archivo abierto deja de cambiar solo" : "Abrir automáticamente el último archivo que cambie en el proyecto")
          .on_click((_e, cx) => { this.follow = !this.follow; cx.notify(); })
          .child(div().size(7).rounded_full().bg(this.follow ? t.done : t.dim))
          .child(this.follow ? "Siguiendo cambios" : "Seguir cambios")))
      .child(p.tab === "project" ? this.projectTab(t, sel) : this.changesTab(t, totals));
  }

  // ---- Proyecto ----
  rows(prefix, depth, out, t) {
    const p = this.p;
    if (out.length >= 4000 || depth > 40) return out;
    for (const e of p.entries.get(prefix) ?? []) {
      if (out.length >= 4000) break;
      const rel = prefix ? `${prefix}/${e.name}` : e.name, open = p.open.has(rel);
      const mark = e.dir ? null : p.marks.get(rel), m = mark ? MARK[mark] : null, dirty = e.dir && p.dirMarks.has(rel);
      const heavy = e.dir && HEAVY.has(e.name);
      out.push(h_flex().id(`mc-f-${rel}`).h(26).flex_none().pl(8 + depth * 16).pr(8).gap(6).items_center().rounded(6).cursor_pointer()
        .when(!e.dir && p.file === rel, (el) => el.bg(t.selected)).hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => (e.dir ? this.toggleDir(rel, cx) : this.openFile(rel, cx)))
        .child(e.dir ? svg(`mods/files/chevron-${open ? "down" : "right"}.svg`).size(11).flex_none().text_color(t.dim) : div().w(11).flex_none())
        .child(svg(`mods/files/${e.dir ? "folder" : "file"}.svg`).size(13).flex_none().text_color(e.dir ? t.ansi4 : t.muted))
        .child(div().flex_1().min_w(0).truncate().text_size(12.5).text_color(heavy ? t.dim : m ? t[m[1]] : t.foreground).child(e.name))
        .when(open && p.pendingDirs.has(rel), (el) => el.child(div().text_size(10).text_color(t.dim).child("cargando…")))
        .when(dirty, (el) => el.child(div().size(5).rounded_full().bg(t.blocked)))
        .when(Boolean(m), (el) => el.child(div().text_size(10.5).font_semibold().text_color(t[m[1]]).tooltip(m[2]).child(m[0]))));
      if (e.dir && open) {
        this.rows(rel, depth + 1, out, t);
        if (p.dirErrors.has(rel)) out.push(div().pl(26 + depth * 16).h(22).text_size(11).text_color(t.ansi1).child(p.dirErrors.get(rel)));
        if (p.limited.has(rel)) out.push(div().pl(26 + depth * 16).h(22).text_size(11).text_color(t.dim).child("Mostrando las primeras 500 entradas"));
      }
    }
    // Deleted files still show where they were, struck through.
    for (const name of p.deleted.get(prefix) ?? []) {
      const rel = prefix ? `${prefix}/${name}` : name;
      out.push(h_flex().id(`mc-del-${rel}`).h(26).flex_none().pl(8 + depth * 16).pr(8).gap(6).items_center().rounded(6).cursor_pointer().hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => { p.tab = "changes"; const sec = p.changes?.staged.some((f) => f.path === rel) ? "staged" : "unstaged"; const f = p.changes?.[sec].find((x) => x.path === rel); if (f) this.pickChange(sec, f, cx); else cx.notify(); })
        .child(div().w(11).flex_none()).child(svg("mods/files/file.svg").size(13).flex_none().text_color(t.dim))
        .child(div().flex_1().min_w(0).truncate().text_size(12.5).line_through().text_color(t.ansi1).child(name))
        .child(div().text_size(10.5).font_semibold().text_color(t.ansi1).tooltip("eliminado").child("D")));
    }
    return out;
  }

  projectTab(t, sel) {
    const p = this.p;
    const rows = this.rows("", 0, [], t);
    const treeH = p.file ? Math.max(120, Math.round((this.size.height - 150) * 0.38)) : null;
    const tree = div().relative().when(treeH !== null, (e) => e.h(treeH).flex_none().border_b(1).border_color(t.border)).when(treeH === null, (e) => e.flex_1().min_h(0))
      .child(v_flex().id("mc-tree").absolute().inset_0().overflow_y_scroll().p(6).children(rows)
        .when(!rows.length, (e) => e.child(div().p(8).text_size(12).text_color(t.dim).child(p.dirErrors.get("") ?? (p.loading ? "Cargando archivos…" : "Carpeta vacía")))))
      .child(Scrollbar.vertical("mc-tree").absolute().inset_0());
    if (!p.file) return v_flex().flex_1().min_h(0).child(tree);
    const mark = p.marks.get(p.file), m = mark ? MARK[mark] : null;
    const fname = p.file.split("/").pop();
    // Only the agent's own report can say it is working on this file.
    const confirmed = sel?.status === "working" && sel.msg && sel.msg.toLowerCase().includes(fname.toLowerCase());
    const recent = p.lastChange && p.lastChange.rel === p.file && Date.now() - p.lastChange.at < 120000;
    return v_flex().flex_1().min_h(0).child(tree)
      .child(h_flex().flex_none().px(12).h(34).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().flex_1().min_w(0).truncate().text_ellipsis_start().text_size(12).child(p.file))
        .when(Boolean(m), (e) => e.child(div().flex_none().px(6).rounded(5).bg(t.raised).text_size(10.5).text_color(t[m[1]]).child(m[2])))
        .child(div().id("mc-file-x").flex_none().px(6).rounded(6).text_color(t.dim).cursor_pointer().hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => { p.file = null; this.editor?.release(); this.editor = null; this.editorFile = null; cx.notify(); }).child("×")))
      .when(Boolean(confirmed), (e) => e.child(div().flex_none().px(12).py(5).bg(t.working + "22").text_size(11).text_color(t.foreground).child(`El agente está modificando este archivo · «${sel.msg}»`)))
      .when(!confirmed && recent, (e) => e.child(div().flex_none().px(12).py(5).bg(t.raised).text_size(11).text_color(t.muted).child(`Cambios del proyecto en este archivo · ${ago(p.lastChange.at)}`)))
      .child(this.editor && !p.fileNote ? Editor.new(this.editor).flex_1().min_h(0)
        : div().flex_1().p(14).text_size(12).text_color(t.dim).child(p.fileNote ?? "Cargando archivo…"));
  }

  // ---- Cambios ----
  changesTab(t) {
    const p = this.p, c = p.changes;
    if (!p.repo) return div().flex_1().p(16).text_size(12).text_color(t.muted).child("Esta carpeta no es un repositorio Git: no hay cambios que comparar. Usa Proyecto para explorar sus archivos.");
    if (p.changesError) return div().flex_1().p(16).text_size(12).text_color(t.ansi1).child(`No se pueden leer los cambios: ${p.changesError}`);
    if (!c) return div().flex_1().p(16).text_size(12).text_color(t.dim).child("Leyendo cambios…");
    const baseFor = { staged: c.hasHead ? "HEAD → índice" : "sin commits (árbol vacío) → índice", unstaged: "índice → archivos", untracked: "archivos nuevos, completos" };
    const items = [];
    for (const [id, title] of SECTIONS) {
      const files = c[id];
      if (!files.length) continue;
      const add = files.reduce((n, f) => n + (f.add ?? 0), 0), del = files.reduce((n, f) => n + (f.del ?? 0), 0);
      items.push(h_flex().flex_none().h(26).px(8).mt(items.length ? 6 : 0).gap(6).items_center()
        .child(div().text_size(11).font_semibold().text_color(t.muted).child(`${title} (${files.length})`))
        .child(div().flex_1().min_w(0).truncate().text_size(10.5).text_color(t.dim).child(baseFor[id]))
        .when(add > 0, (e) => e.child(div().text_size(10.5).text_color(t.ansi2).child(`+${add}`)))
        .when(del > 0, (e) => e.child(div().text_size(10.5).text_color(t.ansi1).child(`−${del}`))));
      for (const f of files) {
        const m = MARK[f.code] ?? MARK.M, parts = f.path.split("/"), name = parts.pop();
        const on = p.pick && p.pick.section === id && p.pick.path === f.path;
        items.push(h_flex().id(`mc-ch-${id}-${f.path}`).h(26).flex_none().px(8).gap(7).items_center().rounded(6).cursor_pointer()
          .when(on, (e) => e.bg(t.selected)).hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.pickChange(id, f, cx))
          .child(div().w(12).flex_none().text_size(10.5).font_semibold().text_color(t[m[1]]).tooltip(m[2]).child(m[0]))
          .child(h_flex().flex_1().min_w(0)
            .child(div().min_w(0).truncate().text_size(12).text_color(f.code === "D" ? t.ansi1 : t.foreground).when(f.code === "D", (e) => e.line_through()).child(name))
            .child(div().ml(6).min_w(0).flex_1().truncate().text_size(10.5).text_color(t.dim).child(f.from ? `← ${f.from}` : parts.join("/"))))
          .when(Boolean(f.binary), (e) => e.child(div().text_size(10).text_color(t.dim).child("binario")))
          .when((f.add ?? 0) > 0, (e) => e.child(div().text_size(10.5).text_color(t.ansi2).child(`+${f.add}`)))
          .when(f.del > 0, (e) => e.child(div().text_size(10.5).text_color(t.ansi1).child(`−${f.del}`))));
      }
    }
    if (c.untrackedLimited) items.push(div().px(8).py(4).text_size(10.5).text_color(t.dim).child("Mostrando los primeros 2.000 archivos sin seguimiento"));
    const empty = !c.staged.length && !c.unstaged.length && !c.untracked.length;
    const listH = Math.min(items.length * 26 + 16, Math.max(110, Math.round((this.size.height - 150) * 0.42)));
    return v_flex().flex_1().min_h(0)
      .child(div().relative().h(empty ? 60 : listH).flex_none().border_b(1).border_color(t.border)
        .child(v_flex().id("mc-ch-list").absolute().inset_0().overflow_y_scroll().p(6).children(items)
          .when(empty, (e) => e.child(div().p(8).text_size(12).text_color(t.dim).child(`Sin cambios pendientes${c.hasHead ? " respecto a HEAD" : " (el repositorio aún no tiene commits)"}.`))))
        .child(Scrollbar.vertical("mc-ch-list").absolute().inset_0()))
      .child(this.diffView(t, baseFor));
  }

  diffView(t, baseFor) {
    const p = this.p, d = p.diff, rows = d?.rows ?? [];
    if (!p.pick) return div().flex_1().p(14).text_size(12).text_color(t.dim).child("Selecciona un archivo para ver sus diferencias.");
    const row = (r) => {
      if (r.kind === "@") return div().w_full().px(10).h(20).flex_none().truncate().bg(t.raised).text_color(t.dim).child(r.text);
      const sign = r.kind === "+" ? "+" : r.kind === "-" ? "−" : " ";
      return h_flex().w_full().h(20).flex_none().gap(8)
        .when(r.kind === "+", (e) => e.bg(t.ansi2 + "1c")).when(r.kind === "-", (e) => e.bg(t.ansi1 + "1c"))
        .child(div().w(34).flex_none().text_right().text_color(t.dim).child(r.a === undefined ? "" : String(r.a)))
        .child(div().w(34).flex_none().text_right().text_color(t.dim).child(r.b === undefined ? "" : String(r.b)))
        .child(div().w(10).flex_none().text_color(r.kind === "+" ? t.ansi2 : r.kind === "-" ? t.ansi1 : t.dim).child(sign))
        .child(div().flex_1().min_w(0).truncate().child(r.text));
    };
    return v_flex().flex_1().min_h(0)
      .child(h_flex().flex_none().px(12).h(30).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().flex_1().min_w(0).truncate().text_ellipsis_start().text_size(11.5).child(p.pick.from ? `${p.pick.from} → ${p.pick.path}` : p.pick.path))
        .child(div().flex_none().text_size(10.5).text_color(t.dim).child(`Base: ${baseFor[p.pick.section]}`)))
      .child(d?.note ? div().flex_1().p(14).text_size(12).text_color(t.muted).child(d.note)
        : !d ? div().flex_1().p(14).text_size(12).text_color(t.dim).child("Cargando diferencias…")
        : div().flex_1().min_h(0).relative().font_family(settings().font_family ?? "JetBrains Mono").text_size(11)
          .child(div().id("mc-diff-x").size_full().overflow_x_scrollbar()
            .child(div().w_full().min_w(p.diffWidth).h_full().child(v_virtual_list("mc-diff", rows.length, 20, (i) => String(i),
              (range) => rows.slice(range.start, range.end).map(row)).size_full())))
          .child(Scrollbar.vertical("mc-diff").viewport_from_layout().absolute().inset_0()))
      .when(Boolean(d?.truncated), (e) => e.child(div().px(12).py(4).text_size(10.5).text_color(t.dim).child("Diferencia recortada a 3.000 líneas")));
  }
}
