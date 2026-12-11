// Costes: one card per agent with what its Claude Code session has spent, grouped by project.
// Source of truth: the session's own transcript (~/.claude/projects/<carpeta>/<sessionId>.jsonl),
// found through the terminal's foreground process (~/.claude/sessions/<pid>.json).
// Everything here only reads files; prices are API list prices, so a subscription
// (Pro/Max/Team) is not charged per token: the figure is the equivalent API cost.
import { div, svg } from "gpui-kit";
import { v_flex, h_flex, Scrollbar } from "gpui-base";
import { theme, layout, home, checking, run } from "herdr";
import { foregroundPid } from "./recent.js";
import { readFile, readdir, exists } from "fs/promises";
import { sessions, folderOf, cachedProject, ensureProject, hasProject, statusWords, ago, norm, lower } from "./adapter.js";
import { selectedSession, selectSession } from "./selection.js";
import { identityColor, avatar } from "./map.js";
import { find } from "./bar.js";

// ---------------------------------------------------------------- prices
// USD per million tokens: [input, output, cache read]. Cache writes: 5 min = 1.25× input,
// 1 h = 2× input. First match wins, so longer ids go first.
const PRICES = [
  [/(fable|mythos)-5-2/, "Fable 5.2", 8, 40, 0.20],
  [/(fable|mythos)-5-1/, "Fable 5.1", 10, 50, 0.25],
  [/(fable|mythos)-5/, "Fable 5", 10, 50, 1.00],
  [/opus-5-5/, "Opus 5.5", 4, 20, 0.20],
  [/opus-5/, "Opus 5", 5, 25, 0.50],
  [/opus-4-[5-9]/, "Opus 4.x", 5, 25, 0.50],
  [/opus-4|opus-3|3-opus/, "Opus 4", 15, 75, 1.50],
  [/sonnet-5-5/, "Sonnet 5.5", 2, 10, 0.10],
  [/sonnet-5/, "Sonnet 5", 2, 10, 0.20],
  [/sonnet-4|sonnet-3|3-[57]-sonnet/, "Sonnet 4.x", 3, 15, 0.30],
  [/haiku-5-5/, "Haiku 5.5", 0.10, 0.50, 0.01],
  [/haiku-4-5/, "Haiku 4.5", 1, 5, 0.10],
  [/haiku-3-5|3-5-haiku/, "Haiku 3.5", 0.80, 4, 0.08],
];
const priceOf = (model) => { const m = String(model ?? ""); for (const [re, name, i, o, r] of PRICES) if (re.test(m)) return { name, i, o, r }; return null; };
const prettyModel = (model) => priceOf(model)?.name ?? String(model ?? "?").replace(/^claude-/, "");

// Cost of one API response, in USD.
function costOf(model, u) {
  const p = priceOf(model);
  if (!p || !u) return null;
  const w1h = u.cache_creation?.ephemeral_1h_input_tokens ?? 0;
  const w5m = u.cache_creation ? (u.cache_creation.ephemeral_5m_input_tokens ?? 0) : (u.cache_creation_input_tokens ?? 0);
  const inp = u.input_tokens ?? 0, read = u.cache_read_input_tokens ?? 0, out = u.output_tokens ?? 0;
  let k = u.speed === "fast" ? 2 : 1;                                   // fast mode: 2× standard
  if (p.name === "Haiku 5.5" && inp + read + w1h + w5m > 100000) k *= 5; // long prompts on Haiku 5.5
  return k * (inp * p.i + out * p.o + read * p.r + w5m * p.i * 1.25 + w1h * p.i * 2) / 1e6;
}

// ---------------------------------------------------------------- transcripts
const slug = (cwd) => String(cwd ?? "").replace(/[^A-Za-z0-9]/g, "-");
const join = (...p) => p.map((x, i) => (i ? String(x).replace(/^[\\/]+/, "") : String(x)).replace(/[\\/]+$/, "")).join("/");
const IDLE_GAP = 5 * 60 * 1000; // pauses longer than this don't count as active time

function emptyStats() {
  return { cost: 0, unpriced: 0, requests: 0, prompts: 0, tools: 0, toolErrors: 0, input: 0, output: 0, read: 0, write: 0,
    byModel: new Map(), first: null, last: null, active: 0, context: 0, lastModel: null, subagents: 0 };
}

// Adds one transcript's text to `st`. Lines of one API response repeat its usage: count it once.
function parse(text, st, isSub) {
  const responses = new Map(); // message.id -> { model, usage, at }
  const toolIds = new Set();
  const stamps = [];
  for (const line of text.split("\n")) {
    if (!line || line[0] !== "{") continue;
    let e; try { e = JSON.parse(line); } catch { continue; }
    const at = e.timestamp ? Date.parse(e.timestamp) : NaN;
    if (e.type === "assistant" && e.message?.usage && e.message.model !== "<synthetic>") {
      const id = e.message.id ?? e.uuid;
      responses.set(id, { model: e.message.model, usage: e.message.usage, at });
      for (const b of e.message.content ?? []) if (b?.type === "tool_use" && b.id) toolIds.add(b.id);
      if (!isNaN(at)) stamps.push(at);
    } else if (e.type === "user" && e.message) {
      const c = e.message.content;
      const results = Array.isArray(c) ? c.filter((b) => b?.type === "tool_result") : [];
      if (results.length) { for (const r of results) if (r.is_error) st.toolErrors++; }
      else if (!isSub && !e.isMeta && !e.isCompactSummary && (typeof c === "string" ? !c.startsWith("<") : true)) st.prompts++;
      if (!isNaN(at)) stamps.push(at);
    }
  }
  st.tools += toolIds.size;
  let lastAt = -1;
  for (const r of responses.values()) {
    const u = r.usage, c = costOf(r.model, u);
    const w = u.cache_creation_input_tokens ?? 0;
    st.requests++;
    st.input += u.input_tokens ?? 0; st.output += u.output_tokens ?? 0; st.read += u.cache_read_input_tokens ?? 0; st.write += w;
    if (c === null) st.unpriced++; else st.cost += c;
    const name = prettyModel(r.model), m = st.byModel.get(name) ?? { cost: 0, requests: 0 };
    m.cost += c ?? 0; m.requests++; st.byModel.set(name, m);
    if (!isSub && !isNaN(r.at) && r.at >= lastAt) { lastAt = r.at; st.context = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + w; st.lastModel = r.model; }
  }
  stamps.sort((a, b) => a - b);
  for (let i = 1; i < stamps.length; i++) { const d = stamps[i] - stamps[i - 1]; if (d > 0 && d < IDLE_GAP) st.active += d; }
  if (stamps.length) {
    st.first = st.first === null ? stamps[0] : Math.min(st.first, stamps[0]);
    st.last = st.last === null ? stamps[stamps.length - 1] : Math.max(st.last, stamps[stamps.length - 1]);
  }
}

async function readText(path) { try { return await readFile(path, "utf8"); } catch { return null; } }

// Finds a session's transcript: by its folder first, else in any project folder.
async function transcriptOf(root, sessionId, cwd) {
  const direct = join(root, "projects", slug(cwd), `${sessionId}.jsonl`);
  if (await exists(direct).catch(() => false)) return direct;
  for (const d of await readdir(join(root, "projects")).catch(() => [])) {
    const p = join(root, "projects", d, `${sessionId}.jsonl`);
    if (await exists(p).catch(() => false)) return p;
  }
  return null;
}

// Everything known about one agent's spend, or { state } saying why there is nothing.
async function loadAgent(s, memo) {
  if (s.app && !/claude/i.test(s.app) && !/claude/i.test(s.program?.name ?? "")) return { state: "other" };
  if (s.machine) return { state: "remote" };
  const pid = await foregroundPid(s.address);
  if (!pid) return { state: "nosession" };
  const root = join(norm(home()), ".claude");
  const info = await readText(join(root, "sessions", `${pid}.json`));
  let meta = null; try { meta = info ? JSON.parse(info) : null; } catch { meta = null; }
  if (!meta?.sessionId) return { state: "nosession" };
  const path = await transcriptOf(root, meta.sessionId, meta.cwd);
  if (!path) return { state: "notranscript", sessionId: meta.sessionId };
  const text = await readText(path);
  if (text === null) return { state: "notranscript", sessionId: meta.sessionId };
  // Same file, same length: the earlier figures still hold.
  const subDir = path.replace(/\.jsonl$/, "") + "/subagents";
  const subs = (await readdir(subDir).catch(() => [])).filter((f) => f.endsWith(".jsonl"));
  const sig = `${text.length}|${subs.length}`;
  const old = memo.get(path);
  if (old && old.sig === sig) return old.value;
  const st = emptyStats();
  parse(text, st, false);
  for (const f of subs) { const t = await readText(join(subDir, f)); if (t) { parse(t, st, true); st.subagents++; } }
  const value = { state: "ok", sessionId: meta.sessionId, startedAt: meta.startedAt ?? st.first, stats: st, path };
  memo.set(path, { sig, value });
  return value;
}

// ---------------------------------------------------------------- formatting
const usd = (n) => n >= 100 ? `US$ ${Math.round(n)}` : `US$ ${n.toFixed(n >= 10 ? 1 : 2)}`.replace(".", ",");
const usdSmall = (n) => n < 0.01 ? `US$ ${n.toFixed(4)}`.replace(".", ",") : usd(n);
const tok = (n) => n >= 1e6 ? `${(n / 1e6).toFixed(1).replace(".", ",")} M` : n >= 1e3 ? `${Math.round(n / 1e3)} k` : String(n);
const dur = (ms) => { const m = Math.round(ms / 60000); return m < 1 ? "< 1 min" : m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`; };
const pct = (x) => `${Math.round(x * 100)} %`;
const stop = (_e, cx) => cx.stop_propagation();
const REFRESH = 30000;

// ---------------------------------------------------------------- view
export class CostsView {
  init(_props, cx) {
    this.data = new Map();   // address -> loadAgent result
    this.memo = new Map();   // transcript path -> { sig, value }
    this.loading = false; this.at = 0; this.width = 1000;
    if (checking()) return;
    this.refresh(cx);
    cx.timer.every(REFRESH, (cx) => { if (this.shown()) this.refresh(cx); });
  }

  shown() { return find(layout(), "center-body")?.active === "costs"; }

  refresh(cx) {
    if (this.loading) return;
    this.loading = true;
    cx.spawn(async (cx) => {
      try {
        const list = sessions(), alive = new Set(list.map((s) => s.address));
        for (const a of [...this.data.keys()]) if (!alive.has(a)) this.data.delete(a);
        for (const s of list) {
          this.data.set(s.address, await loadAgent(s, this.memo).catch((e) => ({ state: "error", error: String(e) })));
        }
        this.at = Date.now();
      } finally { this.loading = false; cx.notify(); }
    });
    cx.notify();
  }

  render(cx) {
    const t = theme(), list = sessions(), sel = selectedSession(list);
    // Coming back to this view after a while: refresh once.
    if (!checking() && !this.loading && this.shown() && Date.now() - this.at > REFRESH) cx.spawn(async (cx) => this.refresh(cx));
    for (const s of list) ensureProject(cx, folderOf(s), s.machine);

    // Group by project (repository or folder); sessions without one share a group.
    const groups = new Map();
    for (const s of list) {
      const p = cachedProject(folderOf(s), s.machine);
      const key = hasProject(p) ? `${p.machine ?? ""}|${lower(p.planet)}` : "~none";
      if (!groups.has(key)) groups.set(key, { key, name: hasProject(p) ? p.name : "Sin proyecto asignado", path: hasProject(p) ? norm(p.planet) : (folderOf(s) ?? ""), agents: [] });
      groups.get(key).agents.push(s);
    }
    const costOfS = (s) => this.data.get(s.address)?.stats?.cost ?? 0;
    const ordered = [...groups.values()].map((g) => ({ ...g, cost: g.agents.reduce((a, s) => a + costOfS(s), 0) }))
      .sort((a, b) => (a.key === "~none") - (b.key === "~none") || b.cost - a.cost);
    const total = ordered.reduce((a, g) => a + g.cost, 0);
    const priced = [...this.data.values()].filter((d) => d.state === "ok");
    const totalOut = priced.reduce((a, d) => a + d.stats.output, 0);

    return v_flex().id("mc-costs").size_full().min_h(0).bg(t.background).text_color(t.foreground).text_size(12.5)
      .on_size_change((size, cx) => { if (Math.abs(size.width - this.width) > 1) { this.width = size.width; cx.notify(); } })
      .child(h_flex().flex_none().px(16).py(12).gap(10).items_center().border_b(1).border_color(t.border)
        .child(svg("mods/mission-control/coin.svg").size(16).text_color(t.accent))
        .child(div().text_size(14).font_semibold().child("Costes por proyecto"))
        .child(this.chip(t, `Total ${usd(total)}`, t.foreground))
        .child(this.chip(t, `${priced.length} de ${list.length} agentes con datos`, t.muted))
        .when(this.width > 820, (e) => e.child(this.chip(t, `${tok(totalOut)} tokens generados`, t.muted)))
        .child(div().flex_1())
        .when(this.width > 700, (e) => e.child(div().text_size(10.5).text_color(t.dim)
          .child(this.at ? `Actualizado ${ago(this.at)}` : "")))
        .child(h_flex().id("mc-costs-refresh").h(28).px(11).gap(6).items_center().rounded(14).cursor_pointer().text_size(11.5)
          .bg(t.raised).border_1().border_color(t.border).hover((s) => s.bg(t.hover)).on_mouse_down("left", stop)
          .on_click((_e, cx) => { this.memo.clear(); this.refresh(cx); })
          .child(this.loading ? "Leyendo…" : "Actualizar")))
      .child(div().flex_1().min_h(0).relative()
        .child(v_flex().id("mc-costs-list").absolute().inset_0().overflow_y_scroll().p(12).gap(14)
          .children(ordered.map((g) => this.project(g, t, total, sel)))
          .when(!list.length, (e) => e.child(div().p(8).text_color(t.dim).child("No hay agentes abiertos. Cada agente de Claude Code que abras aparecerá aquí con su ficha de costes.")))
          .child(div().pt(4).text_size(10.5).text_color(t.dim).child(
            "Estimación a precio de lista de la API, a partir de las transcripciones locales de Claude Code. Con un plan de suscripción no se paga por token: es el coste equivalente. "
            + "Incluye subagentes. «Activo» suma el tiempo entre mensajes sin contar pausas de más de 5 min.")))
        .child(Scrollbar.vertical("mc-costs-list").absolute().inset_0()));
  }

  chip(t, text, color) {
    return div().flex_none().px(8).h(22).flex().items_center().rounded(11).bg(t.raised).border_1().border_color(t.border).text_size(11).text_color(color ?? t.muted).child(text);
  }

  project(g, t, total, sel) {
    const share = total > 0 ? g.cost / total : 0;
    const stats = g.agents.map((s) => this.data.get(s.address)).filter((d) => d?.state === "ok").map((d) => d.stats);
    const reqs = stats.reduce((a, s) => a + s.requests, 0), out = stats.reduce((a, s) => a + s.output, 0);
    const active = stats.reduce((a, s) => a + s.active, 0);
    const agents = [...g.agents].sort((a, b) => (this.data.get(b.address)?.stats?.cost ?? -1) - (this.data.get(a.address)?.stats?.cost ?? -1));
    const cardW = this.width < 560 ? Math.max(260, this.width - 40) : 300;
    return v_flex().id(`mc-cp-${g.key}`).gap(10).p(12).rounded(12).bg(t.surface).border_1().border_color(t.border)
      .child(h_flex().gap(10).items_center()
        .child(div().text_size(14).font_semibold().child(g.name))
        .child(div().text_size(14).font_semibold().text_color(t.accent).child(usd(g.cost)))
        .when(total > 0, (e) => e.child(this.chip(t, `${pct(share)} del total`, t.muted)))
        .child(this.chip(t, `${g.agents.length} ${g.agents.length === 1 ? "agente" : "agentes"}`, t.muted))
        .when(this.width > 760, (e) => e
          .child(this.chip(t, `${reqs} peticiones · ${tok(out)} generados`, t.dim))
          .child(this.chip(t, `activo ${dur(active)}`, t.dim)))
        .child(div().flex_1().min_w(0).truncate().text_size(10.5).text_color(t.dim).child(g.path)))
      .child(div().h(4).w_full().rounded(2).bg(t.raised)
        .child(div().h(4).rounded(2).bg(t.accent).w(`${Math.max(share > 0 ? 1 : 0, Math.round(share * 100))}%`)))
      .child(h_flex().flex_wrap().gap(10).items_start()
        .children(agents.map((s) => this.card(s, t, cardW, sel?.address === s.address))));
  }

  // One agent's card: who, how much, on what, and how well it used it.
  card(s, t, w, selected) {
    const d = this.data.get(s.address), words = statusWords(s), color = identityColor(s, t);
    const head = h_flex().gap(9).items_center()
      .child(div().relative().size(34).flex_none()
        .child(div().size(34).rounded_full().bg(t.raised).border_2().border_color(color).flex().items_center().justify_center()
          .child(svg("mods/mission-control/rocket.svg").size(18).text_color(color)))
        .child(div().absolute().left(21).top(21).child(avatar(s.program, 15, t))))
      .child(v_flex().flex_1().min_w(0).gap(1)
        .child(div().truncate().font_semibold().text_size(13).child(s.name))
        .child(h_flex().gap(5).items_center().text_size(10.5)
          .child(div().size(6).flex_none().rounded_full().bg(t[words.tone] ?? t.dim))
          .child(div().truncate().text_color(t[words.tone] ?? t.muted).child(words.label))))
      .child(div().flex_none().text_size(15).font_semibold().text_color(d?.state === "ok" ? t.foreground : t.dim)
        .child(d?.state === "ok" ? usd(d.stats.cost) : "—"));
    const box = v_flex().id(`mc-cc-${s.address}`).w(w).flex_none().p(11).gap(9).rounded(10).bg(t.background).cursor_pointer()
      .border_1().border_color(selected ? t.accent : t.border).hover((st) => st.border_color(selected ? t.accent : t.input))
      .on_click((_e, cx) => { selectSession(s); cx.notify(); })
      .child(head)
      .child(div().truncate().text_size(11).text_color(t.muted).child(s.title || "Sin tarea informada"));
    if (!d) return box.child(div().text_size(11).text_color(t.dim).child("Leyendo la sesión…"));
    if (d.state !== "ok") return box.child(div().text_size(11).text_color(t.dim).child(this.why(d)));
    const st = d.stats;
    const hours = st.active / 3600000;
    const cacheBase = st.input + st.read + st.write;
    const okTools = st.tools ? 1 - st.toolErrors / st.tools : null;
    const models = [...st.byModel.entries()].sort((a, b) => b[1].cost - a[1].cost);
    const stat = (label, value, tip, tone) => v_flex().id(`mc-cs-${s.address}-${label}`).min_w(0).gap(1).tooltip(tip)
      .child(div().text_size(9.5).font_semibold().text_color(t.dim).child(label))
      .child(div().truncate().text_size(12).text_color(tone ?? t.foreground).child(value));
    const row = (...cells) => h_flex().gap(8).children(cells.map((c) => div().flex_1().min_w(0).child(c)));
    return box
      .child(div().h(1).bg(t.border))
      .child(row(
        stat("POR TURNO", st.prompts ? usdSmall(st.cost / st.prompts) : "—", `${st.prompts} mensajes tuyos en esta sesión`),
        stat("POR HORA", hours > 0.02 ? usd(st.cost / hours) : "—", `Activo ${dur(st.active)}`),
        stat("ACTIVO", dur(st.active), st.first ? `Primera actividad ${ago(st.first)}, última ${ago(st.last)}` : "")))
      .child(row(
        stat("PETICIONES", String(st.requests), "Respuestas de la API (incluye subagentes)"),
        stat("HERRAMIENTAS", st.tools ? `${st.tools} · ${pct(okTools)} ok` : "0", `${st.toolErrors} llamadas devolvieron error`,
          okTools !== null && okTools < 0.85 ? t.blocked : undefined),
        stat("CACHÉ", cacheBase ? pct(st.read / cacheBase) : "—", "Parte de la entrada leída de caché (más alto = más barato)",
          cacheBase && st.read / cacheBase < 0.5 ? t.blocked : undefined)))
      .child(row(
        stat("ENTRADA", tok(st.input + st.write), `${tok(st.input)} sin caché · ${tok(st.write)} escritos en caché`),
        stat("DE CACHÉ", tok(st.read), "Tokens leídos de caché"),
        stat("GENERADOS", tok(st.output), `${st.requests ? Math.round(st.output / st.requests) : 0} por petición`)))
      .child(h_flex().gap(6).items_center().flex_wrap()
        .children(models.slice(0, 3).map(([name, m]) => this.chip(t, `${name} ${usd(m.cost)}`, t.muted)))
        .when(st.subagents > 0, (e) => e.child(this.chip(t, `${st.subagents} subagentes`, t.dim)))
        .when(st.unpriced > 0, (e) => e.child(this.chip(t, `${st.unpriced} sin precio`, t.blocked))))
      .child(h_flex().gap(6).items_center().text_size(10.5).text_color(t.dim)
        .child(div().flex_1().min_w(0).truncate().child(`Contexto actual ${tok(st.context)} · ${prettyModel(st.lastModel)}`))
        .child(h_flex().id(`mc-cc-open-${s.address}`).flex_none().h(22).px(8).items_center().rounded(11).bg(t.raised).border_1().border_color(t.border)
          .text_color(t.foreground).hover((x) => x.bg(t.hover)).on_mouse_down("left", stop)
          .on_click((_e, cx) => { cx.stop_propagation(); selectSession(s); run("layout.select", { stack: "center-body", child: "main" }); })
          .child("Abrir terminal")));
  }

  why(d) {
    switch (d.state) {
      case "other": return "Solo se leen costes de sesiones de Claude Code.";
      case "remote": return "Sesión en otra máquina: sus transcripciones no están en este equipo.";
      case "nosession": return "Claude Code no está en primer plano en este terminal (o aún no ha creado su sesión).";
      case "notranscript": return "La sesión aún no ha escrito su transcripción.";
      default: return `No se pudo leer la sesión: ${d.error ?? d.state}`;
    }
  }
}
