// Git y GitHub: every project with its branch, sync state, local changes, last commit,
// last push, pull requests and CI. Reading is read-only; "Fetch" is an explicit action.
import { div, svg } from "gpui-kit";
import { v_flex, h_flex, Scrollbar } from "gpui-base";
import { theme, layout, exec, checking } from "herdr";
import { sessions, folderOf, cachedProject, ensureProject, hasProject, ago, lower, norm, hash } from "./adapter.js";
import { homeRepos, repoFacts, githubFacts, ghInstalled } from "./repos.js";
import { identityColor } from "./map.js";
import { find } from "./bar.js";

const GH_TTL = 10 * 60 * 1000, LOCAL_TTL = 60 * 1000;
const stop = (_e, cx) => cx.stop_propagation();
const trackWords = (t) => !t ? "al día" : t === "gone" ? "remota eliminada" : t.replace(/ahead (\d+)/, "↑$1").replace(/behind (\d+)/, "↓$1").replace(", ", " ");

export class GitView {
  init(_props, cx) {
    this.repos = new Map(); this.gh = new Map(); this.open = new Set(); this.notes = new Map(); this.busy = new Set();
    this.loading = false; this.at = 0;
    if (checking()) return;
    this.refresh(cx, false);
    // Local facts every minute, only while this view is the one shown.
    cx.timer.every(LOCAL_TTL, (cx) => { if (find(layout(), "center-body")?.active === "gitview") this.refresh(cx, false); });
  }

  roots(list) {
    const out = new Map();
    for (const r of this.homeRoots ?? []) out.set(lower(r), r);
    for (const s of list) { const p = cachedProject(folderOf(s), s.machine); if (p.state === "repo" && !p.machine) out.set(lower(p.root), p.root); }
    return [...out.values()];
  }

  refresh(cx, forceGithub) {
    if (this.loading) return;
    this.loading = true;
    cx.spawn(async (cx) => {
      try {
        this.homeRoots = await homeRepos();
        const roots = this.roots(sessions());
        for (const k of [...this.repos.keys()]) if (!roots.some((r) => lower(r) === k)) this.repos.delete(k);
        // A few at a time: each repository is several small git reads.
        for (let i = 0; i < roots.length; i += 3) {
          const batch = await Promise.all(roots.slice(i, i + 3).map((r) => repoFacts(r)));
          for (const f of batch) this.repos.set(lower(f.root), f);
          cx.notify();
        }
        this.at = Date.now();
        for (const f of this.repos.values()) {
          if (!f.github) continue;
          const key = `${f.github.owner}/${f.github.repo}`.toLowerCase(), old = this.gh.get(key);
          if (!forceGithub && old && Date.now() - old.at < GH_TTL) continue;
          this.gh.set(key, await githubFacts(f.github));
          cx.notify();
        }
      } finally { this.loading = false; cx.notify(); }
    });
  }

  fetchRepo(f, cx) {
    const k = lower(f.root);
    if (this.busy.has(k)) return;
    this.busy.add(k); this.notes.delete(k);
    cx.spawn(async (cx) => {
      try {
        const r = await exec("git", ["fetch", "--prune", "origin"], { cwd: f.root, timeout: 90000 });
        this.notes.set(k, r.code === 0 ? { ok: true, text: "Fetch completado" } : { ok: false, text: (r.stderr || "Fetch falló").trim().split("\n").pop() });
        this.repos.set(k, await repoFacts(f.root));
      } catch (e) { this.notes.set(k, { ok: false, text: String(e) }); }
      finally { this.busy.delete(k); cx.notify(); }
    });
    cx.notify();
  }

  openUrl(url) {
    if (url) exec("explorer.exe", [url]).catch(() => {});
  }

  render(cx) {
    this.fid = 0; // field ids: unique per render, in a stable order
    const t = theme(), list = sessions();
    for (const s of list) ensureProject(cx, folderOf(s), s.machine);
    // Sessions working in each repository (by repo root or its main checkout).
    const bySessions = new Map();
    for (const s of list) {
      const p = cachedProject(folderOf(s), s.machine);
      if (!hasProject(p) || p.state !== "repo") continue;
      for (const r of new Set([lower(p.root), lower(p.planet)])) { if (!bySessions.has(r)) bySessions.set(r, []); bySessions.get(r).push(s); }
    }
    const repos = [...this.repos.values()].sort((a, b) =>
      Number(bySessions.has(lower(b.root))) - Number(bySessions.has(lower(a.root))) || (b.last?.at ?? 0) - (a.last?.at ?? 0));
    const gh = ghInstalled();
    const counts = { unpushed: repos.filter((r) => r.ahead > 0).length, behind: repos.filter((r) => r.behind > 0).length, dirty: repos.filter((r) => r.staged + r.unstaged + r.untracked > 0).length };
    return v_flex().id("mc-git").size_full().min_h(0).bg(t.background).text_color(t.foreground).text_size(12.5)
      .child(h_flex().flex_none().px(16).py(12).gap(10).items_center().border_b(1).border_color(t.border)
        .child(svg("mods/mission-control/git.svg").size(16).text_color(t.accent))
        .child(div().text_size(14).font_semibold().child("Git y GitHub"))
        .child(div().text_size(11).text_color(t.dim).child(`${repos.length} proyectos`))
        .when(counts.unpushed > 0, (e) => e.child(this.chip(t, `${counts.unpushed} con commits sin subir`, t.blocked)))
        .when(counts.behind > 0, (e) => e.child(this.chip(t, `${counts.behind} por detrás del remoto`, t.ansi4)))
        .when(counts.dirty > 0, (e) => e.child(this.chip(t, `${counts.dirty} con cambios locales`, t.muted)))
        .child(div().flex_1())
        .child(div().text_size(10.5).text_color(t.dim).child(gh === undefined ? "" : gh ? "GitHub vía gh" : "GitHub: API pública (los privados requieren gh)"))
        .child(h_flex().id("mc-git-refresh").h(28).px(11).gap(6).items_center().rounded(14).cursor_pointer().text_size(11.5)
          .bg(t.raised).border_1().border_color(t.border).hover((s) => s.bg(t.hover)).on_mouse_down("left", stop)
          .on_click((_e, cx) => this.refresh(cx, true))
          .child(this.loading ? "Actualizando…" : "Actualizar")))
      .child(div().flex_1().min_h(0).relative()
        .child(v_flex().id("mc-git-list").absolute().inset_0().overflow_y_scroll().p(12).gap(10)
          .children(repos.map((f) => this.card(f, t, bySessions.get(lower(f.root)) ?? [])))
          .when(!repos.length, (e) => e.child(div().p(8).text_color(t.dim).child(this.loading ? "Buscando repositorios…" : "No se encontraron repositorios en tu carpeta personal ni en las sesiones."))))
        .child(Scrollbar.vertical("mc-git-list").absolute().inset_0()));
  }

  chip(t, text, color) {
    return div().flex_none().px(8).h(22).flex().items_center().rounded(11).bg(t.raised).border_1().border_color(t.border).text_size(11).text_color(color ?? t.muted).child(text);
  }

  field(t, label, value, color) {
    return v_flex().min_w(0).flex_1().gap(2)
      .child(div().text_size(10).font_semibold().text_color(t.dim).child(label))
      .child(div().id(`mc-f-${this.fid++}`).truncate().text_size(12).text_color(color ?? t.foreground).tooltip(value).child(value));
  }

  card(f, t, here) {
    const k = lower(f.root), open = this.open.has(k), note = this.notes.get(k);
    const g = f.github ? this.gh.get(`${f.github.owner}/${f.github.repo}`.toLowerCase()) : null;
    if (f.error) return h_flex().p(12).rounded(12).bg(t.surface).border_1().border_color(t.border).gap(8)
      .child(div().font_semibold().child(f.name)).child(div().text_color(t.ansi1).text_size(11.5).child(f.error));
    const visibility = !f.github ? ["Sin GitHub", t.dim] : !g ? ["GitHub…", t.dim] : g.access === "ok" ? [g.private ? "Privado" : "Público", g.private ? t.ansi5 : t.ansi2]
      : g.access === "none" ? ["Privado o sin acceso", t.dim] : g.access === "limited" ? ["Límite de la API", t.blocked] : ["GitHub no disponible", t.dim];
    const sync = !f.branch && f.detached ? [`commit ${f.detached} (sin rama)`, t.blocked]
      : !f.upstream ? [`${f.branch ?? "?"} · sin rama remota`, t.blocked]
      : [`${f.branch} → ${f.upstream}${f.ahead || f.behind ? `  ↑${f.ahead} ↓${f.behind}` : " · al día"}`, f.ahead ? t.blocked : f.behind ? t.ansi4 : t.done];
    const local = [f.conflicts && `${f.conflicts} en conflicto`, f.staged && `${f.staged} preparados`, f.unstaged && `${f.unstaged} sin preparar`, f.untracked && `${f.untracked} nuevos`].filter(Boolean).join(" · ") || "Limpio";
    const pushGh = g?.access === "ok" && g.pushedAt ? `GitHub ${ago(g.pushedAt)}` : null;
    const pushLocal = f.lastPush ? `desde este equipo ${ago(f.lastPush)}` : null;
    const ci = g?.run ? (g.run.status !== "completed" ? ["En curso", t.working] : g.run.conclusion === "success" ? ["Correcto", t.done] : g.run.conclusion === "failure" ? ["Falló", t.ansi1] : [g.run.conclusion ?? "—", t.muted]) : null;
    const btn = (id, label, action, tip) => h_flex().id(id).h(26).px(10).items_center().rounded(13).cursor_pointer().text_size(11)
      .bg(t.raised).border_1().border_color(t.border).hover((s) => s.bg(t.hover)).tooltip(tip).on_mouse_down("left", stop)
      .on_click((_e, cx) => { cx.stop_propagation(); action(cx); }).child(label);
    return v_flex().id(`mc-repo-${k}`).p(12).gap(10).rounded(12).bg(t.surface).border_1().border_color(here.length ? t.input : t.border)
      .child(h_flex().gap(8).items_center()
        .child(div().id(`mc-repo-x-${k}`).w(14).cursor_pointer().text_color(t.dim).on_click((_e, cx) => { open ? this.open.delete(k) : this.open.add(k); cx.notify(); }).child(open ? "▾" : "▸"))
        .child(div().text_size(14).font_semibold().child(f.name))
        .child(this.chip(t, visibility[0], visibility[1]))
        .children(here.slice(0, 4).map((s) => h_flex().flex_none().gap(5).items_center().px(7).h(22).rounded(11).bg(t.raised).text_size(11)
          .child(div().size(7).rounded_full().bg(identityColor(s, t))).child(s.name)))
        .child(div().flex_1().min_w(0).truncate().text_size(10.5).text_color(t.dim).child(norm(f.root)))
        .when(Boolean(note), (e) => e.child(div().text_size(10.5).text_color(note.ok ? t.done : t.ansi1).max_w(220).truncate().child(note.text)))
        .when(Boolean(f.upstream), (e) => e.child(btn(`mc-fetch-${k}`, this.busy.has(k) ? "Fetch…" : "Fetch", (cx) => this.fetchRepo(f, cx), "Traer el estado del remoto (git fetch). No cambia tus archivos.")))
        .when(g?.access === "ok" && Boolean(g.url), (e) => e.child(btn(`mc-gh-${k}`, "GitHub ↗", () => this.openUrl(g.url), "Abrir el repositorio en el navegador"))))
      .child(h_flex().gap(16)
        .child(this.field(t, "RAMA", sync[0], sync[1]))
        .child(this.field(t, "CAMBIOS LOCALES", local + (f.stashes ? ` · ${f.stashes} en stash` : ""), local === "Limpio" ? t.dim : t.foreground))
        .child(this.field(t, "ÚLTIMO COMMIT", f.noCommits ? "Sin commits" : `${f.last.hash} · ${f.last.subject} · ${ago(f.last.at)}`))
        .child(this.field(t, "ÚLTIMO PUSH", [pushGh, pushLocal].filter(Boolean).join(" · ") || (f.upstream ? "Sin registro en este equipo" : "—"), pushGh || pushLocal ? t.foreground : t.dim))
        .when(Boolean(f.github), (e) => e.child(this.field(t, "GITHUB",
          g?.access === "ok" ? [`${g.prs ?? "?"} PR abiertos`, ci ? `CI: ${ci[0]}${g.run.branch ? ` (${g.run.branch})` : ""}` : "Sin Actions"].join(" · ") : visibility[0],
          ci ? ci[1] : t.muted))))
      .when(Boolean(f.upstream) && (f.ahead || f.behind), (e) => e.child(div().text_size(10.5).text_color(t.dim)
        .child(`↑ commits sin subir · ↓ commits del remoto que no tienes. Según el último fetch${f.lastFetch ? ` (${ago(f.lastFetch)})` : ""}.`)))
      .when(open, (e) => e.child(v_flex().gap(2).pt(6).border_t(1).border_color(t.border)
        .child(div().text_size(10).font_semibold().text_color(t.dim).pb(2).child(`RAMAS LOCALES (${f.branches.length})`))
        .children(f.branches.map((b) => h_flex().h(22).gap(10).items_center().text_size(11.5)
          .child(div().w(200).truncate().text_color(b.name === f.branch ? t.accent : t.foreground).child(b.name === f.branch ? `● ${b.name}` : b.name))
          .child(div().w(180).truncate().text_color(t.dim).child(b.upstream ?? "sin rama remota"))
          .child(div().w(150).text_color(b.track === "gone" ? t.ansi1 : /ahead/.test(b.track) ? t.blocked : t.muted).child(b.upstream ? trackWords(b.track) : ""))
          .child(div().text_color(t.dim).child(ago(b.at)))))));
  }
}
