// Adapter: turns Herdr's live data (agents, terminals, panes, spaces) into
// "sessions", and resolves each session's project (repo root, branch, worktree).
// No drawing here. Every git call is read-only and writes nothing under .git.
import { agents, terminals, panes, spaces, exec, home, shared, setShared, checking } from "herdr";
import { exists } from "fs/promises";

export const norm = (p) => (p ?? "").replace(/\\/g, "/").replace(/^\/\/\?\//, "").replace(/\/+$/, "");
export const lower = (p) => norm(p).toLowerCase();
export const same = (a, b) => Boolean(a && b) && lower(a) === lower(b);
export const inside = (p, root) => Boolean(p && root) && (same(p, root) || lower(p).startsWith(lower(root) + "/"));
export const base = (p) => norm(p).split("/").pop() || norm(p);

export function hash(s) {
  let h = 2166136261;
  for (const c of String(s)) { h ^= c.codePointAt(0); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

// Read-only git: no optional locks, no fsmonitor cookie, no index refresh, raw UTF-8 paths.
export const GIT = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false", "-c", "core.quotepath=false", "-c", "color.ui=false"];
export const git = (args, cwd, on) => exec("git", [...GIT, ...args], { cwd, on: on ?? null, timeout: 20000 });

const HOME_LIKE = /^(~|\/root|\/home\/[^/]+|\/Users\/[^/]+|[a-z]:\/users\/[^/]+)$/i;

// One entry per agent terminal, newest facts merged from agents() (status, place)
// and terminals() (the agent's own report: message, title, turn, reason).
export function sessions() {
  const term = new Map(terminals().map((t) => [t.address, t]));
  const spaceById = new Map(spaces().map((s) => [s.id, s]));
  const paneByTerminal = new Map(panes().filter((p) => p.terminal).map((p) => [p.terminal, p]));
  const overrides = shared("mission.projects") ?? {};
  const names = shared("mission.names") ?? {};
  return agents().map((a) => {
    const t = term.get(a.address) ?? {}, p = paneByTerminal.get(a.address), s = spaceById.get(a.space);
    const tab = s?.tabs.find((x) => x.id === a.tab);
    const report = t.report && typeof t.report === "object" ? t.report : (t.status && typeof t.status === "object" ? t.status : null);
    const short = a.address.split("/").pop();
    return {
      address: a.address, short, pane: a.pane, space: a.space, spaceName: a.space_name, tab: a.tab,
      tabName: a.tab_name, tabNamed: Boolean(tab?.named),
      // Each rocket's call sign: a random space name, kept in shared state (see ensureNames).
      // Until it is stored, a stable stand-in from the address.
      name: names[a.address] ?? CALLSIGNS[hash(a.address) % CALLSIGNS.length],
      named: Boolean(names[a.address]),
      status: a.status, program: a.program, app: a.app,
      title: (a.title || t.title || "").trim(),
      msg: (report?.msg ?? "").trim() || null,
      reason: t.reason ?? null,
      // What a wait is about, only when the program said so (OSC 7501 kind: permission, question, auth).
      kind: report?.kind ?? null,
      reportedError: report?.state === "error",
      turn: t.turn ?? null,
      since: t.status_ms ?? tab?.changed_at ?? null,
      workingSince: tab?.working_since ?? null,
      cwd: norm(p?.cwd ?? t.cwd ?? ""),
      machine: s?.machine ?? null,
      override: overrides[a.address] ? norm(overrides[a.address]) : null,
      focused: a.focused, pinned: a.pinned,
    };
  });
}

// Space call signs for rockets. No company or product names.
export const CALLSIGNS = ["Orión", "Kepler", "Andrómeda", "Vega", "Sirio", "Altair", "Lyra", "Hubble", "Voyager", "Pionero",
  "Cassini", "Galileo", "Magallanes", "Centauro", "Draco", "Fénix", "Polaris", "Aurora", "Quásar", "Púlsar",
  "Cometa", "Nebulosa", "Eclipse", "Perseo", "Casiopea", "Pegaso", "Rigel", "Antares", "Betelgeuse", "Deneb",
  "Capella", "Arturo", "Halley", "Selene", "Titania", "Calisto", "Europa", "Ganímedes", "Tritón", "Febe",
  "Apolo", "Géminis", "Artemisa", "Juno", "Mercurio", "Vostok", "Luna", "Copérnico", "Tycho", "Herschel",
  "Meteoro", "Zenit", "Órbita", "Eris", "Ceres", "Vesta", "Palas", "Hiperión", "Encélado"];

// Picks a random call sign no other live session uses (with a numeral once all are taken).
export function pickCallsign(taken) {
  const used = new Set(taken);
  const free = CALLSIGNS.filter((n) => !used.has(n));
  if (free.length) return free[Math.floor(Math.random() * free.length)];
  for (let i = 2; ; i++) { const n = `${CALLSIGNS[Math.floor(Math.random() * CALLSIGNS.length)]} ${i}`; if (!used.has(n)) return n; }
}

// Gives every session without one a call sign, and forgets those of terminals that are gone.
// Runs in a task no view owns; setShared redraws every view once.
let naming = false;
export function ensureNames(cx, list) {
  if (checking() || naming || !list.length) return;
  const names = shared("mission.names") ?? {};
  const alive = new Set(terminals().map((t) => t.address));
  const stale = Object.keys(names).filter((a) => alive.size && !alive.has(a));
  const missing = list.filter((s) => !names[s.address]);
  if (!missing.length && !stale.length) return;
  naming = true;
  cx.spawn(async () => {
    try {
      const next = { ...(shared("mission.names") ?? {}) };
      for (const a of stale) delete next[a];
      for (const s of missing) if (!next[s.address]) next[s.address] = pickCallsign(Object.values(next));
      setShared("mission.names", next);
    } finally { naming = false; }
  }, { owner: null });
}

// A new random call sign for one session (the detail zone's "Otro nombre").
export function renameRocket(address) {
  const next = { ...(shared("mission.names") ?? {}) };
  next[address] = pickCallsign(Object.entries(next).filter(([a]) => a !== address).map(([, n]) => n).concat(next[address] ?? []));
  setShared("mission.names", next);
}

// The folder a session works in: an explicit assignment wins over its live folder.
export const folderOf = (s) => s?.override || s?.cwd || null;

const cache = new Map(); // key -> { at, value, pending }
const TTL = 20000;
const keyOf = (folder, machine) => `${machine ?? ""}|${lower(folder)}`;

// What is known now (sync), or { state: "loading" }.
export function cachedProject(folder, machine) {
  if (!folder) return { state: "none" };
  return cache.get(keyOf(folder, machine))?.value ?? { state: "loading", folder: norm(folder) };
}

// A lookup whose task was cancelled (a hot reload, a closed copy) never settles:
// after this long it no longer blocks a fresh one.
const STUCK = 25000;
const live = (c) => c?.pending && Date.now() - c.started < STUCK;

export function needsResolve(folder, machine) {
  if (!folder) return false;
  const c = cache.get(keyOf(folder, machine));
  return !c || (!live(c) && (c.pending || Date.now() - c.at > TTL));
}

async function load(folder, on) {
  let r = null;
  try { r = await git(["rev-parse", "--show-toplevel", "--git-dir", "--git-common-dir"], folder, on); }
  catch (e) {
    // exec rejects for a folder that doesn't exist (or a machine that can't be reached).
    if (!on && !(await exists(folder).catch(() => false))) return { state: "missing", folder };
    if (on) return { state: "offline", folder, error: String(e) };
  }
  if (r?.code === 0) {
    const [top, gitDir, common] = r.stdout.trim().split(/\r?\n/).map(norm);
    const abs = (p) => (/^([a-z]:)?\//i.test(p) ? p : norm(`${top}/${p}`));
    const linked = !same(abs(gitDir), abs(common));
    const main = linked ? abs(common).replace(/\/\.git$/i, "") : top;
    let branch = null, detached = false;
    const b = await git(["symbolic-ref", "--short", "-q", "HEAD"], top, on).catch(() => null);
    if (b?.code === 0) branch = b.stdout.trim();
    else {
      const h = await git(["rev-parse", "--short", "HEAD"], top, on).catch(() => null);
      if (h?.code === 0) { branch = h.stdout.trim(); detached = true; }
    }
    return { state: "repo", folder, root: top, planet: main, name: base(main), worktree: linked ? top : null, branch, detached, machine: on };
  }
  // Not a repository: a home folder is not a project; any other folder is.
  if ((!on && same(folder, home())) || HOME_LIKE.test(folder)) return { state: "home", folder };
  return { state: "folder", folder, root: folder, planet: folder, name: base(folder), worktree: null, branch: null, machine: on };
}

export const hasProject = (p) => p?.state === "repo" || p?.state === "folder";
export const planetKey = (p) => `${p.machine ?? ""}|${lower(p.planet)}`;

// Words for a status, true to what Herdr reports (no guessing about success or causes).
const WAIT_KIND = { permission: "Espera un permiso", question: "Tiene una pregunta", auth: "Necesita autenticación" };

export function statusWords(s) {
  if (s?.reportedError) return { label: "Informó un error", tone: "blocked" };
  switch (s?.status) {
    case "working": return { label: "Trabajando", tone: "working" };
    case "blocked": return { label: WAIT_KIND[s.kind] ?? "Necesita intervención", tone: "blocked" };
    case "done": return { label: "Terminó · sin revisar", tone: "done" };
    case "idle": return { label: "Disponible", tone: "idle" };
    default: return { label: "Sin estado", tone: "idle" };
  }
}

export function ago(ms) {
  if (!ms) return "";
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return "hace un momento";
  const m = Math.round(s / 60);
  if (m < 60) return `hace ${m} min`;
  const h = Math.round(m / 60);
  return h < 24 ? `hace ${h} h` : `hace ${Math.round(h / 24)} d`;
}


// Starts a lookup in a task no view owns: a view's task can be cancelled by a re-render or
// a reload, which would leave the lookup unfinished. The entry is claimed first, so other
// renders don't start another. When the answer differs from what was known, a shared stamp
// changes so every view redraws once.
const sig = (v) => (v ? `${v.state}|${v.root ?? ""}|${v.branch ?? ""}|${v.worktree ?? ""}` : "");
export function ensureProject(cx, folder, machine) {
  if (checking() || !folder || !needsResolve(folder, machine)) return;
  const key = keyOf(folder, machine), old = cache.get(key);
  let settle;
  const pending = new Promise((r) => { settle = r; });
  cache.set(key, { at: old?.at ?? 0, value: old?.value, pending, started: Date.now() });
  cx.spawn(async () => {
    const value = await load(norm(folder), machine ?? null).catch((e) => ({ state: "error", folder: norm(folder), error: String(e) }));
    cache.set(key, { at: Date.now(), value, pending: null, started: 0 });
    settle(value);
    if (sig(value) !== sig(old?.value)) setShared("mission.projectsStamp", Date.now());
  }, { owner: null });
}
