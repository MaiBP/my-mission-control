// Git and GitHub data for the Git view. No drawing.
// Local facts are read-only git queries. GitHub facts come from `gh api` when the GitHub CLI
// is installed (private repos too), else from the public REST API (public repos only).
import { exec, home } from "herdr";
import { readdir, exists } from "fs/promises";
import { git, norm, base, lower } from "./adapter.js";

// Repositories directly inside the home folder (one level), found without walking trees.
export async function homeRepos() {
  const h = norm(home()), out = [];
  let names = [];
  try { names = (await readdir(h, { withFileTypes: true })).filter((e) => e.isDirectory() && !e.name.startsWith(".")).map((e) => e.name); } catch { return out; }
  for (const n of names) if (await exists(`${h}/${n}/.git`).catch(() => false)) out.push(`${h}/${n}`);
  return out;
}

const n = (s) => Number(s) || 0;

// Everything local about one repository. Never throws: errors land in `error`.
export async function repoFacts(root) {
  const g = (args) => git(args, root, null).catch((e) => ({ code: -1, stdout: "", stderr: String(e) }));
  const facts = { root: norm(root), name: base(root), at: Date.now() };
  const [branch, up, last, status, remote, stash, heads] = await Promise.all([
    g(["symbolic-ref", "--short", "-q", "HEAD"]),
    g(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]),
    g(["log", "-1", "--format=%h%x1f%s%x1f%an%x1f%ct"]),
    g(["status", "--porcelain=v1", "-z", "--untracked-files=normal"]),
    g(["remote", "get-url", "origin"]),
    g(["stash", "list", "--format=%gd"]),
    g(["for-each-ref", "refs/heads", "--sort=-committerdate", "--format=%(refname:short)%1f%(upstream:short)%1f%(upstream:track,nobracket)%1f%(committerdate:unix)"]),
  ]);
  if (last.code !== 0 && branch.code !== 0 && status.code !== 0) { facts.error = (status.stderr || "No es un repositorio accesible").trim(); return facts; }
  facts.branch = branch.code === 0 ? branch.stdout.trim() : null;
  if (!facts.branch) { const h = await g(["rev-parse", "--short", "HEAD"]); facts.detached = h.code === 0 ? h.stdout.trim() : null; }
  facts.upstream = up.code === 0 ? up.stdout.trim() : null;
  if (facts.upstream) {
    const ab = await g(["rev-list", "--left-right", "--count", "HEAD...@{u}"]);
    const [a, b] = ab.stdout.trim().split(/\s+/);
    facts.ahead = n(a); facts.behind = n(b);
    // The remote-tracking ref's reflog says when this machine last pushed or fetched it.
    const log = await g(["log", "-g", "--date=unix", "--format=%gd%x1f%gs", `refs/remotes/${facts.upstream}`, "-n", "60"]);
    for (const line of log.stdout.split("\n")) {
      const [gd, gs] = line.split("\x1f"), t = /@\{(\d+)\}/.exec(gd ?? "")?.[1];
      if (!t || !gs) continue;
      if (!facts.lastPush && /push/i.test(gs)) facts.lastPush = n(t) * 1000;
      if (!facts.lastFetch && /fetch|pull/i.test(gs)) facts.lastFetch = n(t) * 1000;
      if (facts.lastPush && facts.lastFetch) break;
    }
  }
  if (last.code === 0 && last.stdout.trim()) {
    const [hash, subject, author, ct] = last.stdout.trim().split("\x1f");
    facts.last = { hash, subject, author, at: n(ct) * 1000 };
  } else facts.noCommits = true;
  let staged = 0, unstaged = 0, untracked = 0, conflicts = 0;
  const entries = status.stdout.split("\0");
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (!e) continue;
    const x = e[0], y = e[1];
    if (e.startsWith("??")) { untracked++; continue; }
    if (x === "U" || y === "U" || e.startsWith("AA") || e.startsWith("DD")) { conflicts++; continue; }
    if (x !== " ") staged++;
    if (y !== " ") unstaged++;
    if (x === "R" || x === "C") i++;
  }
  Object.assign(facts, { staged, unstaged, untracked, conflicts });
  facts.stashes = stash.stdout.split("\n").filter(Boolean).length;
  facts.branches = heads.stdout.split("\n").filter(Boolean).slice(0, 30).map((l) => {
    const [name, upstream, track, ct] = l.split("\x1f");
    return { name, upstream: upstream || null, track: track || "", at: n(ct) * 1000 };
  });
  const url = remote.code === 0 ? remote.stdout.trim().replace(/\/\/[^@/]*@/, "//") : null; // never keep credentials
  facts.remote = url;
  const m = url && /github\.com[:/]+([^/]+)\/([^/]+?)(\.git)?$/i.exec(url);
  facts.github = m ? { owner: m[1], repo: m[2] } : null;
  return facts;
}

let ghCli; // undefined: not checked yet; true/false after
async function hasGh() {
  if (ghCli !== undefined) return ghCli;
  try { const r = await exec("gh", ["auth", "status"], { timeout: 8000 }); ghCli = r.code === 0; }
  catch { ghCli = false; }
  return ghCli;
}

async function api(path) {
  if (await hasGh()) {
    const r = await exec("gh", ["api", path], { timeout: 15000 }).catch(() => null);
    if (!r) return { status: 0 };
    if (r.code !== 0) return { status: /404|Not Found/i.test(r.stderr) ? 404 : 0, error: r.stderr.trim() };
    try { return { status: 200, json: JSON.parse(r.stdout) }; } catch { return { status: 0 }; }
  }
  try {
    const res = await fetch(`https://api.github.com/${path}`, { headers: { "User-Agent": "herdr-mission-control", Accept: "application/vnd.github+json" } });
    const status = res.status;
    return { status, json: status === 200 ? await res.json() : null, limited: status === 403 || status === 429 };
  } catch (e) { return { status: 0, error: String(e) }; }
}

// GitHub facts for owner/repo: visibility, last push, open PRs, latest Actions run.
export async function githubFacts({ owner, repo }) {
  const via = (await hasGh()) ? "gh" : "public";
  const info = await api(`repos/${owner}/${repo}`);
  if (info.status === 404) return { via, access: "none", at: Date.now() };
  if (info.limited) return { via, access: "limited", at: Date.now() };
  if (info.status !== 200) return { via, access: "error", error: info.error, at: Date.now() };
  const j = info.json;
  const [pulls, runs] = await Promise.all([
    api(`repos/${owner}/${repo}/pulls?state=open&per_page=100`),
    api(`repos/${owner}/${repo}/actions/runs?per_page=1`),
  ]);
  const run = runs.status === 200 ? runs.json?.workflow_runs?.[0] : null;
  return {
    via, access: "ok", at: Date.now(),
    private: Boolean(j.private), defaultBranch: j.default_branch, pushedAt: j.pushed_at ? Date.parse(j.pushed_at) : null,
    url: j.html_url, openIssues: j.open_issues_count,
    prs: pulls.status === 200 && Array.isArray(pulls.json) ? pulls.json.length : null,
    run: run ? { name: run.name, status: run.status, conclusion: run.conclusion, branch: run.head_branch, at: Date.parse(run.updated_at), url: run.html_url } : null,
  };
}

export const ghInstalled = () => ghCli;
export const sameRoot = (a, b) => lower(a) === lower(b);
