// Recent projects: every project a session worked in, newest first, kept in shared state
// ("mission.recent"), with the Claude Code session that worked there so it can be resumed.
// Also the Claude session lookup (terminal -> foreground pid -> ~/.claude/sessions/<pid>.json)
// that the Costs view uses.
import { terminals, spaces, hc, home, shared, setShared, checking, run } from "herdr";
import { readFile } from "fs/promises";
import { folderOf, cachedProject, ensureProject, hasProject, norm, lower } from "./adapter.js";

const MAX = 12;
export const claudeRoot = () => `${norm(home())}/.claude`;

// ---------------------------------------------------------------- Claude sessions
export async function foregroundPid(address) {
  const t = terminals().find((x) => x.address === address);
  if (t?.foreground?.pid) return t.foreground.pid;
  const r = await hc(["get", address, "--json"]).catch(() => null);
  if (r?.code !== 0) return null;
  try { return JSON.parse(r.stdout)?.foreground?.pid ?? null; } catch { return null; }
}

// { sessionId, cwd, startedAt } of the Claude Code process a terminal runs now, or null.
export async function claudeSession(address) {
  const pid = await foregroundPid(address);
  if (!pid) return null;
  try {
    const meta = JSON.parse(await readFile(`${claudeRoot()}/sessions/${pid}.json`, "utf8"));
    return meta?.sessionId ? { sessionId: meta.sessionId, cwd: norm(meta.cwd ?? ""), startedAt: meta.startedAt ?? null } : null;
  } catch { return null; }
}

// ---------------------------------------------------------------- recording
export const recentList = () => (Array.isArray(shared("mission.recent")) ? shared("mission.recent") : []);
const keyOf = (machine, path) => `${machine ?? ""}|${lower(path)}`;
const ids = new Map();   // address -> { sessionId, cwd, at }
let busy = false, lastRun = 0;

// Notes the project of every session. Cheap when nothing changed; the slow part
// (which Claude session a terminal runs) happens in a task no view owns.
export function recordRecent(cx, list) {
  if (checking() || busy || Date.now() - lastRun < 5000) return;
  for (const s of list) ensureProject(cx, folderOf(s), s.machine); // cheap once known
  const seen = list.map((s) => ({ s, p: cachedProject(folderOf(s), s.machine) })).filter((x) => hasProject(x.p));
  if (!seen.length) return;
  const known = new Map(recentList().map((e) => [e.key, e]));
  const due = seen.filter(({ s, p }) => {
    const e = known.get(keyOf(p.machine, p.planet)), id = ids.get(s.address);
    return !e || e.address !== s.address || !id || Date.now() - id.at > 60000 || (s.status === "working" && Date.now() - e.at > 120000);
  });
  if (!due.length) return;
  busy = true; lastRun = Date.now();
  cx.spawn(async () => {
    try {
      for (const { s } of due) {
        const id = ids.get(s.address);
        if (s.machine || (id && Date.now() - id.at < 60000)) continue;
        const c = await claudeSession(s.address).catch(() => null);
        ids.set(s.address, { sessionId: c?.sessionId ?? null, cwd: c?.cwd ?? null, at: Date.now() });
      }
      const next = new Map(recentList().map((e) => [e.key, e]));
      for (const { s, p } of due) {
        const key = keyOf(p.machine, p.planet), old = next.get(key), id = ids.get(s.address);
        next.set(key, {
          key, name: p.name, path: norm(p.root), branch: p.branch ?? null, machine: p.machine ?? null,
          at: !old || old.address !== s.address || s.status === "working" ? Date.now() : old.at,
          address: s.address, space: s.space, agent: s.program?.name ?? null,
          // A session id is kept after the terminal closes: that is what "continue" resumes.
          sessionId: id?.sessionId ?? old?.sessionId ?? null, cwd: id?.cwd ?? old?.cwd ?? null,
        });
      }
      setShared("mission.recent", [...next.values()].sort((a, b) => b.at - a.at).slice(0, MAX));
    } finally { busy = false; }
  }, { owner: null });
}

export function forgetRecent(key) {
  setShared("mission.recent", recentList().filter((e) => e.key !== key));
}

// ---------------------------------------------------------------- continuing
const freshTab = () => "tb" + Array.from({ length: 32 }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("");
const psQuote = (s) => `'${String(s).replace(/'/g, "''")}'`;

// Opens a terminal that continues work on a recent project: resumes its last Claude
// session where it ran (and assigns the new terminal to the project), or starts Claude
// in the project folder when no session is known. Returns the new address or null.
export async function continueProject(e) {
  const space = spaces().find((x) => x.id === e.space && (x.machine ?? null) === (e.machine ?? null))
    ?? spaces().find((x) => x.active && !x.machine) ?? spaces().find((x) => !x.machine);
  const resume = Boolean(e.sessionId && e.cwd && !e.machine);
  // Another machine, or no space to put it in: let Herdr make the tab.
  if (e.machine || !space) {
    run("tab.new", { name: e.name, folder: e.path, argv: ["claude"], ...(space ? { space: space.id } : {}) });
    return null;
  }
  const tab = freshTab(), cwd = resume ? e.cwd : e.path;
  const cmd = resume ? `& 'claude' --resume ${psQuote(e.sessionId)}` : "& 'claude'";
  const r = await hc(["run", "--json", "--bg", "--keep", "--no-parent", "--no-notify", "--cwd", cwd,
    "--label", `herdr.space=${space.id}`, "--label", `herdr.tab=${tab}`, "--",
    "powershell.exe", "-NoExit", "-Command", cmd]).catch(() => null);
  let address = null;
  try { address = JSON.parse(r?.stdout ?? "")?.address ?? null; } catch { address = null; }
  if (!address) {
    run("tab.new", { space: space.id, name: e.name, folder: e.path, argv: ["claude"] });
    return null;
  }
  // Resumed from another folder (often home): the project stays this one.
  if (resume && lower(cwd) !== lower(e.path)) setShared("mission.projects", { ...(shared("mission.projects") ?? {}), [address]: e.path });
  return { address, space: space.id, tab };
}
