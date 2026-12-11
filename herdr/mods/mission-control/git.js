// Read-only project data: folder listings, git changes and diffs. No drawing.
import { exec, readTextFile, window as herdrWindow } from "herdr";
import { readdir } from "fs/promises";
import { git, norm } from "./adapter.js";

export const PER_FOLDER = 500;
// Big generated folders: listed, but never loaded until opened, and never followed.
export const HEAVY = new Set(["node_modules", ".git", "target", "dist", "build", ".next", "__pycache__", ".venv", "venv", ".cache"]);
// Watch events from these never refresh anything on their own.
export const NOISE = /\/(node_modules|target|dist|build|\.next|__pycache__|\.venv|\.cache)(\/|$)|\/\.git\/(objects|logs|lfs|fsmonitor)|\.(swp|tmp|lock)$|~$/i;

// One folder's entries: [{ name, dir }], folders first. Local folders are read directly
// (no shell, so spaces, quotes and Unicode names are safe); other machines via exec.
export async function listFolder(path, on) {
  let out;
  if (!on) {
    try {
      const ents = await readdir(path, { withFileTypes: true });
      out = ents.map((e) => ({ name: e.name, dir: e.isDirectory() }));
    } catch (e) { if (herdrWindow()?.platform !== "windows") out = await shellList(path, null); else throw e; }
  } else out = await shellList(path, on);
  out = out.filter((e) => e.name !== ".git");
  const limited = out.length > PER_FOLDER;
  out.sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));
  return { entries: out.slice(0, PER_FOLDER), limited };
}

async function shellList(path, on) {
  // The path travels as an argument ($1), never inside the script text.
  const script = 'for p in "$1"/* "$1"/.[!.]* "$1"/..?*; do [ -e "$p" ] || [ -L "$p" ] || continue; n=${p##*/}; if [ -d "$p" ]; then printf "d\\0%s\\0" "$n"; else printf "f\\0%s\\0" "$n"; fi; done; test -d "$1"';
  let r;
  try { r = await exec("sh", ["-c", script, "list", path], { on }); }
  catch (e) {
    if (!String(e).includes("not found")) throw e;
    // A Windows machine without sh: PowerShell run in that folder (cwd), so the path never enters the script.
    r = await exec("powershell", ["-NoProfile", "-Command", "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); Get-ChildItem -LiteralPath (Get-Location).Path -Force | ForEach-Object { ($(if ($_.PSIsContainer) {'d'} else {'f'})) + [char]0 + $_.Name + [char]0 } | Write-Host -NoNewline"], { on, cwd: path });
  }
  if (r.code !== 0) throw new Error((r.stderr || "No se puede leer la carpeta").trim());
  const f = r.stdout.split("\0"), out = [];
  for (let i = 0; i + 1 < f.length; i += 2) out.push({ name: f[i + 1], dir: f[i] === "d" });
  return out;
}

// `git diff --name-status -z [-M]`: [{ code, path, from? }]
export function parseNameStatus(out) {
  const f = out.split("\0"), res = [];
  for (let i = 0; i < f.length;) {
    const s = f[i++];
    if (!s) continue;
    const c = s[0];
    if (c === "R" || c === "C") { const from = f[i++], to = f[i++]; res.push({ code: c === "R" ? "R" : "A", path: to, from }); }
    else res.push({ code: c === "T" ? "M" : c, path: f[i++] });
  }
  return res;
}

// `git diff --numstat -z [-M]`: Map(path -> { add, del, binary })
export function parseNumstat(out) {
  const f = out.split("\0"), m = new Map();
  for (let i = 0; i < f.length; i++) {
    const e = f[i];
    if (!e) continue;
    const [a, d, ...rest] = e.split("\t");
    let path = rest.join("\t");
    if (path === "") { i++; path = f[++i]; } // a rename: old, then new
    if (path) m.set(path, { add: a === "-" ? 0 : Number(a) || 0, del: d === "-" ? 0 : Number(d) || 0, binary: a === "-" });
  }
  return m;
}

// Every change in the repository, by where it lives. Read-only.
export async function loadChanges(root, on) {
  const head = await git(["rev-parse", "--verify", "-q", "HEAD"], root, on);
  const [sn, sc, wn, wc, un] = await Promise.all([
    git(["diff", "--cached", "-M", "--name-status", "-z"], root, on),
    git(["diff", "--cached", "-M", "--numstat", "-z"], root, on),
    git(["diff", "-M", "--name-status", "-z"], root, on),
    git(["diff", "-M", "--numstat", "-z"], root, on),
    git(["ls-files", "--others", "--exclude-standard", "-z"], root, on),
  ]);
  for (const r of [sn, sc, wn, wc, un]) if (r.code !== 0) throw new Error(r.stderr.trim() || "git falló");
  const join = (names, nums) => { const n = parseNumstat(nums.stdout); return parseNameStatus(names.stdout).map((f) => ({ ...f, ...(n.get(f.path) ?? { add: 0, del: 0 }) })); };
  const untrackedAll = un.stdout.split("\0").filter(Boolean);
  return {
    hasHead: head.code === 0,
    staged: join(sn, sc),
    unstaged: join(wn, wc),
    untracked: untrackedAll.slice(0, 2000).map((path) => ({ code: "?", path, add: null, del: 0 })),
    untrackedLimited: untrackedAll.length > 2000,
  };
}

const countLines = (text) => (text ? text.split("\n").length - Number(text.endsWith("\n")) : 0);
const untab = (text) => text.replace(/[^\t]*\t/g, (s) => s.slice(0, -1).padEnd((s.length - 1) - (s.length - 1) % 4 + 4));

// Counts the lines of new files (they have no numstat), a bounded number of them.
export async function countUntracked(root, on, files, isCurrent) {
  for (const f of files.slice(0, 80)) {
    if (!isCurrent()) return;
    if (f.add !== null) continue;
    const text = await readTextFile(`${root}/${f.path}`, { on }).catch(() => null);
    f.add = text === null || text.includes("\0") ? 0 : countLines(text);
    f.binary = text?.includes("\0") ?? false;
  }
}

// The diff of one change as numbered rows. `section`: staged | unstaged | untracked.
export async function loadDiff(root, on, section, file) {
  let lines;
  if (section === "untracked") {
    let text = null, err = null;
    try { text = await readTextFile(`${root}/${file.path}`, { on }); } catch (e) { err = e; }
    if (err) return { note: "No se puede mostrar: el archivo es demasiado grande (más de 1 MiB) o no es accesible." };
    if (text === null) return { note: "El archivo ya no existe." };
    if (text.includes("\0")) return { note: "Archivo binario: no hay diferencias de texto." };
    file.add = countLines(text);
    lines = [`@@ -0,0 +1,${file.add} @@`, ...text.replace(/\n$/, "").split("\n").slice(0, 3000).map((l) => `+${l}`)];
  } else {
    const paths = file.from ? [file.from, file.path] : [file.path];
    const r = await git(["diff", ...(section === "staged" ? ["--cached"] : []), "-M", "--no-ext-diff", "--no-textconv", "--no-color", "--", ...paths], root, on);
    if (r.code !== 0) throw new Error(r.stderr.trim());
    const all = r.stdout.replace(/\n$/, "").split("\n"), first = all.findIndex((l) => l.startsWith("@@"));
    if (first < 0) return { note: /Binary files/.test(r.stdout) ? "Archivo binario: no hay diferencias de texto." : file.from ? "Renombrado sin cambios de contenido." : "No hay diferencias de texto." };
    lines = all.slice(first);
  }
  const rows = [];
  let old = 0, next = 0;
  for (const raw of lines.slice(0, 3000)) {
    const line = raw.length > 2000 ? raw.slice(0, 2000) + "… (línea recortada)" : raw;
    const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line);
    if (m) { old = +m[1]; next = +m[2]; rows.push({ kind: "@", text: line }); continue; }
    const k = line[0];
    if (k === "-") rows.push({ kind: "-", a: old++, text: untab(line.slice(1)) || " " });
    else if (k === "+") rows.push({ kind: "+", b: next++, text: untab(line.slice(1)) || " " });
    else if (k === " ") rows.push({ kind: " ", a: old++, b: next++, text: untab(line.slice(1)) || " " });
    else rows.push({ kind: "", text: line });
  }
  return { rows, truncated: lines.length > 3000 };
}

export const relTo = (path, root) => {
  const p = norm(path), r = norm(root);
  return p.toLowerCase().startsWith(r.toLowerCase() + "/") ? p.slice(r.length + 1) : null;
};
