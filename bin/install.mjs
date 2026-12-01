#!/usr/bin/env node
// Installer for the orchestra hub: wires vendored skills, Claude Code hooks and an optional
// CLAUDE.md section into a Claude config dir. No dependencies; Node >= 20.
//   node bin/install.mjs <install|uninstall|doctor> [--claude-dir <d>] [--data-dir <d>] [--no-hooks]
//                        [--no-skills] [--claude-md] [--dry-run]
// Every path is injectable through opts so tests never touch the real home dir.
import {
  existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, rmdirSync, statSync, writeFileSync,
  copyFileSync, realpathSync, chmodSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { connect } from "node:net";
import { pathToFileURL } from "node:url";

const DEFAULT_ROOT = resolve(import.meta.dirname, "..");
const TOKEN = "{{ORCHESTRA_HOME}}";
const MD_START = "<!-- orchestra:start -->";
const MD_END = "<!-- orchestra:end -->";
const DASHBOARD_PORT = 4777;
const SKILLS = ["orchestrator", "handoff", "slop-review", "agy-delegate", "codex-delegate"];
const RUNTIME_DIRS = ["state", "runs", "briefs", "handoffs"];

const fwd = (p) => String(p).replace(/\\/g, "/");
const defaultClaudeDir = () => process.env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), ".claude");

// Hook wiring: [event, matcher|null, script, arg|null]
const HOOK_SPECS = [
  ["UserPromptSubmit", null, "opus-hook.mjs", "start"],
  ["UserPromptSubmit", null, "context-budget.mjs", null],
  ["Stop", null, "opus-hook.mjs", "end"],
  ["PreToolUse", "Edit|Write|NotebookEdit", "inline-guard.mjs", null],
];
const OUR_SCRIPTS = new Set(HOOK_SPECS.map((s) => s[2]));

function hookCommand(root, script, arg) {
  return `node "${fwd(root)}/bin/${script}"${arg ? " " + arg : ""}`;
}

// Parse `node "<path>" <args>` (double, single or un-quoted path). Anything else is not ours.
function parseHookCommand(cmd) {
  if (typeof cmd !== "string") return null;
  const m = /^\s*node\s+(?:"([^"]+)"|'([^']+)'|(\S+))(?:\s+([\s\S]*?))?\s*$/.exec(cmd);
  return m ? { path: m[1] ?? m[2] ?? m[3], args: (m[4] || "").trim() } : null;
}
const normPath = (p) => { const r = fwd(resolve(p)); return process.platform === "win32" ? r.toLowerCase() : r; };
const pkgName = (dir) => { try { return JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).name; } catch { return null; } };

// M5 rule. A hook command is ours (returns its script name) only when it runs bin/<our script> and
//  1. the path is inside THIS checkout's bin dir (slashes normalized, case-folded on win32), or
//  2. it is a stale copy that still exists: the parent of its bin dir holds a package.json named "orchestra", or
//  3. it is a stale copy that is gone: the last 2 path segments are bin/<script> AND the command has our
//     exact arg shape (the same arg as the matching HOOK_SPECS entry).
// A same-named hook from another tool (a real file whose package.json is not "orchestra") never matches.
function ourHookScript(cmd, root) {
  const p = parseHookCommand(cmd);
  if (!p) return null;
  const segs = fwd(p.path).split("/");
  const script = segs.pop();
  if (!OUR_SCRIPTS.has(script) || segs.pop() !== "bin") return null;
  if (normPath(dirname(p.path)) === normPath(join(root, "bin"))) return script;
  if (existsSync(p.path)) return pkgName(dirname(dirname(resolve(p.path)))) === "orchestra" ? script : null;
  return HOOK_SPECS.some(([, , s, arg]) => s === script && (arg || "") === p.args) ? script : null;
}
const isOurs = (cmd, root) => ourHookScript(cmd, root) !== null;

function resolveOpts(opts = {}) {
  const root = resolve(opts.root || DEFAULT_ROOT);
  return {
    root,
    dataDir: resolve(opts.dataDir || root),
    claudeDir: resolve(opts.claudeDir || defaultClaudeDir()),
    hooks: opts.hooks !== false,
    skills: opts.skills !== false,
    claudeMd: !!opts.claudeMd,
    dryRun: !!opts.dryRun,
    nodeVersion: opts.nodeVersion || process.versions.node,
    which: opts.which || whichBin,
    port: opts.port || DASHBOARD_PORT,
    probePort: opts.probePort || probePort,
    now: opts.now || new Date(),
    print: opts.print || ((line) => console.log(line)),
    quiet: !!opts.quiet,
    explicit: { claudeDir: !!opts.claudeDir, dataDir: !!opts.dataDir },
  };
}

// L8: fix hints re-state the override flags so they act on the same dirs.
function installHint(o) {
  let h = "node bin/install.mjs install";
  if (o.explicit.claudeDir) h += ` --claude-dir "${fwd(o.claudeDir)}"`;
  if (o.explicit.dataDir) h += ` --data-dir "${fwd(o.dataDir)}"`;
  if (!o.hooks) h += " --no-hooks";
  if (!o.skills) h += " --no-skills";
  return "run: " + h;
}

// ---------- helpers ----------
export function whichBin(name) {
  try {
    const out = execFileSync(process.platform === "win32" ? "where" : "which", [name], {
      timeout: 3000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"], encoding: "utf8",
    });
    return out.split(/\r?\n/).map((s) => s.trim()).find(Boolean) || null;
  } catch { return null; }
}

export function probePort(port, timeoutMs = 1000) {
  return new Promise((done) => {
    let settled = false;
    const finish = (v) => { if (!settled) { settled = true; try { sock.destroy(); } catch {} done(v); } };
    const sock = connect({ port, host: "127.0.0.1" });
    sock.setTimeout(timeoutMs, () => finish(false));
    sock.on("connect", () => finish(true));
    sock.on("error", () => finish(false));
  });
}

const stamp = (d) => {
  const p = (n, w = 2) => String(n).padStart(w, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
};

function walk(dir, base = dir) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walk(full, base));
    else out.push(fwd(relative(base, full)));
  }
  return out.sort();
}

const isBak = (f) => /\.bak-/.test(basename(f));

function readText(file) {
  try { return readFileSync(file, "utf8"); } catch { return null; }
}

// M6: write tmp then rename onto the REAL file (a symlink is followed, not replaced) and keep the
// POSIX mode. The installer writes no secret-bearing files, so new files get the default mode.
function atomicWrite(file, content) {
  let target = file;
  let mode = null;
  if (existsSync(file)) {
    target = realpathSync(file);
    if (process.platform !== "win32") mode = statSync(target).mode & 0o7777;
  }
  mkdirSync(dirname(target), { recursive: true });
  const tmp = `${target}.tmp-${process.pid}`;
  try {
    writeFileSync(tmp, content);
    if (mode !== null) chmodSync(tmp, mode);
    renameSync(tmp, target);
  } catch (e) { rmSync(tmp, { force: true }); throw e; }
}

// M4: never overwrite a backup. First name is <file>.bak-<ts>; collisions get -1, -2, ...
function uniqueBackupPath(file, ts) {
  let p = `${file}.bak-${ts}`;
  for (let n = 1; existsSync(p); n++) p = `${file}.bak-${ts}-${n}`;
  return p;
}

function render(text, root) {
  return text.split(TOKEN).join(fwd(root));
}

function skillBundle(o) {
  const out = {};
  for (const name of SKILLS) {
    const src = join(o.root, "claude/skills", name);
    const files = walk(src).filter((f) => !isBak(f));
    out[name] = files.map((f) => ({ rel: f, content: render(readFileSync(join(src, f), "utf8"), o.root) }));
  }
  return out;
}

// Context for one run: collects the summary and funnels every write through dry-run checks.
function makeCtx(o) {
  const items = [];
  const backedUp = new Set();
  const ts = stamp(o.now);
  const add = (status, msg) => items.push({ status, msg });
  // L1: one backup per file per run, taken before any write or delete (real file if a symlink).
  const backup = (file) => {
    if (!existsSync(file)) return;
    const real = realpathSync(file);
    if (backedUp.has(real)) return;
    copyFileSync(real, uniqueBackupPath(real, ts));
    backedUp.add(real);
  };
  // L4: identical content => no write and no backup. Returns "same" | "would" | "wrote".
  const write = (file, content, label, { quiet = false } = {}) => {
    if (readText(file) === content) return "same";
    if (o.dryRun) { add("would", `write ${label || file}`); return "would"; }
    backup(file);
    atomicWrite(file, content);
    if (!quiet) add("done", `wrote ${label || file}`);
    return "wrote";
  };
  const mkdir = (dir) => {
    if (existsSync(dir)) return;
    if (o.dryRun) { add("would", `mkdir ${dir}`); return; }
    mkdirSync(dir, { recursive: true });
    add("done", `mkdir ${dir}`);
  };
  return { items, add, write, mkdir, backup, ts, backedUp };
}

function finish(o, ctx, extra = {}) {
  const ok = !ctx.items.some((i) => i.status === "error") && extra.ok !== false;
  if (!o.quiet) {
    for (const i of ctx.items) o.print(`[${i.status}] ${i.msg}`);
    const n = (s) => ctx.items.filter((i) => i.status === s).length;
    o.print(`summary: ${n("done")} done, ${n("skipped")} skipped, ${n("would")} would-do, ${n("warn")} warn, ${n("error")} error`);
  }
  return { ok, items: ctx.items, ...extra };
}

// ---------- settings.json hooks ----------
function readJson(file) {
  if (existsSync(file) && !statSync(file).isFile()) throw new Error("not a regular file");
  const text = readText(file);
  if (text === null) return { data: {}, existed: false };
  if (!text.trim()) return { data: {}, existed: true };
  return { data: JSON.parse(text), existed: true };
}

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

// L3: wrong-typed values are an error, never silently replaced.
function settingsShapeError(s) {
  if (!isObj(s)) return "top level is not a JSON object";
  if (s.hooks === undefined) return null;
  if (!isObj(s.hooks)) return '"hooks" is not an object';
  for (const ev of new Set(HOOK_SPECS.map((h) => h[0])))
    if (s.hooks[ev] !== undefined && !Array.isArray(s.hooks[ev])) return `"hooks.${ev}" is not an array`;
  return null;
}

// L2: read and validate everything we will touch before the first write (dry-run too).
function preflight(o, needSettings) {
  const out = { settings: null, errors: [] };
  if (!needSettings) return out;
  try {
    const data = readJson(join(o.claudeDir, "settings.json")).data;
    const bad = settingsShapeError(data);
    if (bad) out.errors.push(`settings.json: ${bad}; nothing written`);
    else out.settings = data;
  } catch (e) { out.errors.push(`settings.json is not valid JSON (${e.message}); nothing written`); }
  return out;
}

// Remove our hook commands everywhere; drop groups/keys that we emptied. Returns the new object.
function stripOurHooks(settings, root) {
  const next = structuredClone(settings);
  if (!next.hooks || typeof next.hooks !== "object") return next;
  for (const [event, groups] of Object.entries(next.hooks)) {
    if (!Array.isArray(groups)) continue;
    const kept = [];
    for (const g of groups) {
      if (!g || !Array.isArray(g.hooks)) { kept.push(g); continue; }
      const hs = g.hooks.filter((h) => !isOurs(h?.command, root));
      if (hs.length === g.hooks.length) kept.push(g);
      else if (hs.length) kept.push({ ...g, hooks: hs });
    }
    if (kept.length) next.hooks[event] = kept;
    else delete next.hooks[event];
  }
  if (!Object.keys(next.hooks).length) delete next.hooks;
  return next;
}

function addOurHooks(settings, root) {
  const next = structuredClone(settings);
  next.hooks ||= {};
  const groups = new Map();
  for (const [event, matcher, script, arg] of HOOK_SPECS) {
    const key = `${event}\0${matcher || ""}`;
    if (!groups.has(key)) groups.set(key, { event, matcher, hooks: [] });
    groups.get(key).hooks.push({ type: "command", command: hookCommand(root, script, arg), timeout: 5 });
  }
  for (const { event, matcher, hooks } of groups.values()) {
    if (!Array.isArray(next.hooks[event])) next.hooks[event] = [];
    next.hooks[event].push(matcher ? { matcher, hooks } : { hooks });
  }
  return next;
}

function syncSettings(o, ctx, current, mutate, what) {
  const file = join(o.claudeDir, "settings.json");
  const next = mutate(current);
  if (JSON.stringify(next) === JSON.stringify(current)) {
    ctx.add("skipped", `${what}: settings.json already up to date`);
    return;
  }
  ctx.write(file, JSON.stringify(next, null, 2) + "\n", `settings.json (${what})`);
}

// ---------- CLAUDE.md ----------
// L6: the section uses the EOL the file already uses (CRLF when it dominates, else LF).
function detectEol(text) {
  const crlf = (text.match(/\r\n/g) || []).length;
  const lf = (text.match(/\n/g) || []).length - crlf;
  return crlf > 0 && crlf >= lf ? "\r\n" : "\n";
}

function claudeMdSection(root, eol = "\n") {
  const r = fwd(root);
  return [
    MD_START,
    "## Orchestra",
    "- For build/implement work, load the `orchestrator` skill first.",
    `- Read \`${r}/HANDOFF.md\` at the start of a session for current state.`,
    `- Delegate implementation via \`node ${r}/bin/orch.mjs\`; review the diff before landing it.`,
    "- agy tiers: hydrogen (quick), neon (default), carbon (strongest). Never Argon.",
    "- Scale effort with task complexity; do not spend max effort on small edits.",
    MD_END,
  ].join(eol);
}

const MD_RE = new RegExp(`${MD_START}[\\s\\S]*?${MD_END}`);

function upsertClaudeMd(o, ctx) {
  const file = join(o.claudeDir, "CLAUDE.md");
  const cur = readText(file);
  const eol = cur === null ? "\n" : detectEol(cur);
  const section = claudeMdSection(o.root, eol);
  let next;
  if (cur === null || !cur.trim()) next = section + eol;
  else if (MD_RE.test(cur)) next = cur.replace(MD_RE, () => section);
  else next = cur.replace(/\s*$/, "") + eol + eol + section + eol;
  if (next === cur) { ctx.add("skipped", "CLAUDE.md section already up to date"); return; }
  ctx.write(file, next, "CLAUDE.md (orchestra section)");
}

function removeClaudeMd(o, ctx) {
  const file = join(o.claudeDir, "CLAUDE.md");
  const cur = readText(file);
  const m = cur === null ? null : MD_RE.exec(cur);
  if (!m) { ctx.add("skipped", "CLAUDE.md has no orchestra section"); return; }
  const eol = detectEol(cur);
  const before = cur.slice(0, m.index).replace(/\s+$/, "");
  const after = cur.slice(m.index + m[0].length).replace(/^\s+/, "");
  const next = before && after ? before + eol + eol + after : before || after;
  ctx.write(file, next.trim() ? next.replace(/\s*$/, "") + eol : "", "CLAUDE.md (section removed)");
}

// ---------- install / uninstall / doctor ----------
export function install(opts = {}) {
  const o = resolveOpts(opts);
  const ctx = makeCtx(o);
  const major = Number(String(o.nodeVersion).split(".")[0]);
  if (!(major >= 20)) {
    ctx.add("error", `node >= 20 required (found ${o.nodeVersion})`);
    return finish(o, ctx);
  }
  // L2: validate every input before the first write.
  const pre = preflight(o, o.hooks);
  let bundle = null;
  if (o.skills) {
    try { bundle = skillBundle(o); } catch (e) { pre.errors.push(`cannot read bundled skills (${e.message}); nothing written`); }
  }
  if (pre.errors.length) {
    for (const e of pre.errors) ctx.add("error", e);
    return finish(o, ctx);
  }
  ctx.add("info", `node ${o.nodeVersion} ok`);
  const agy = o.which("agy");
  ctx.add(agy ? "info" : "warn", agy ? `agy found: ${agy}` : "agy not on PATH; install and sign in to the Antigravity CLI before dispatching to agy");

  if (o.skills) {
    for (const [name, files] of Object.entries(bundle)) {
      let changed = 0;
      for (const f of files) {
        const target = join(o.claudeDir, "skills", name, f.rel);
        const cur = readText(target);
        const label = `skills/${name}/${f.rel}${cur === null ? "" : " (overwrite, backup first)"}`;
        const r = ctx.write(target, f.content, label, { quiet: true });
        if (r !== "same") changed++;
      }
      if (changed && !o.dryRun) ctx.add("done", `skill ${name}: ${changed} file(s) written`);
      else if (!changed) ctx.add("skipped", `skill ${name} already up to date`);
    }
  } else ctx.add("skipped", "skills (--no-skills)");

  if (o.hooks) syncSettings(o, ctx, pre.settings, (s) => addOurHooks(stripOurHooks(s, o.root), o.root), "hooks");
  else ctx.add("skipped", "hooks (--no-hooks)");

  if (o.claudeMd) upsertClaudeMd(o, ctx);
  else ctx.add("skipped", "CLAUDE.md (pass --claude-md to add a section)");

  for (const d of RUNTIME_DIRS) ctx.mkdir(join(o.dataDir, d));
  const handoff = join(o.dataDir, "HANDOFF.md");
  if (existsSync(handoff)) ctx.add("skipped", "HANDOFF.md exists; kept");
  else {
    const tpl = readText(join(o.root, "HANDOFF.template.md"));
    if (tpl === null) ctx.add("warn", "HANDOFF.template.md missing; HANDOFF.md not created");
    else ctx.write(handoff, render(tpl, o.root), "HANDOFF.md (from template)");
  }
  return finish(o, ctx);
}

export function uninstall(opts = {}) {
  const o = resolveOpts(opts);
  const ctx = makeCtx(o);
  const pre = preflight(o, true);
  let bundle = null;
  try { bundle = skillBundle(o); } catch (e) { pre.errors.push(`cannot read bundled skills (${e.message}); nothing written`); }
  if (pre.errors.length) {
    for (const e of pre.errors) ctx.add("error", e);
    return finish(o, ctx);
  }
  syncSettings(o, ctx, pre.settings, (s) => stripOurHooks(s, o.root), "hooks removed");
  removeClaudeMd(o, ctx);

  // M1: delete only the files we installed and only while unmodified; remove a dir only if it ends up empty.
  for (const [name, files] of Object.entries(bundle)) {
    const dir = join(o.claudeDir, "skills", name);
    if (!existsSync(dir)) { ctx.add("skipped", `skill ${name} not installed`); continue; }
    let removed = 0, kept = 0;
    for (const f of files) {
      const target = join(dir, f.rel);
      const cur = readText(target);
      if (cur === null) continue;
      if (cur !== f.content) { kept++; continue; }
      removed++;
      if (o.dryRun) { ctx.add("would", `remove skills/${name}/${f.rel}`); continue; }
      ctx.backup(target); // L1
      rmSync(target, { force: true });
    }
    if (!o.dryRun) {
      for (const sub of [...new Set(files.map((f) => dirname(f.rel)))].sort((a, b) => b.length - a.length)) {
        let d = join(dir, sub);
        while (d.length >= dir.length && existsSync(d) && !readdirSync(d).length) { rmdirSync(d); d = dirname(d); }
      }
    }
    if (o.dryRun) continue;
    ctx.add(kept ? "skipped" : "done", `skill ${name}: ${removed} file(s) removed${kept ? `, ${kept} modified file(s) kept` : ""}`);
  }
  ctx.add("skipped", "runtime data (HANDOFF.md, handoffs, briefs, runs, state, backups) never touched");
  return finish(o, ctx);
}

// L5: never throws; every failure becomes a "fail" check.
export async function doctor(opts = {}) {
  const checks = [];
  const check = (name, status, detail, hint) => checks.push({ name, status, detail, hint });
  let o = { print: opts.print || ((line) => console.log(line)), quiet: !!opts.quiet };
  try {
    o = resolveOpts(opts);
    const hint = installHint(o);
    const major = Number(String(o.nodeVersion).split(".")[0]);
    check("node", major >= 20 ? "ok" : "fail", o.nodeVersion, major >= 20 ? "" : "install Node 20 or newer");
    let agy = null; try { agy = o.which("agy"); } catch {}
    check("agy", agy ? "ok" : "warn", agy || "not found", agy ? "" : "install the Antigravity CLI and sign in; orch needs it for agy dispatch");
    let claude = null; try { claude = o.which("claude"); } catch {}
    check("claude", claude ? "ok" : "warn", claude || "not found", claude ? "" : "Claude Code CLI not on PATH (informational)");
    let up = false; try { up = await o.probePort(o.port, 1000); } catch {}
    check("dashboard", up ? "ok" : "warn", `port ${o.port} ${up ? "reachable" : "not reachable"}`, up ? "" : "start it with: npm run dashboard");

    if (!o.hooks) check("hooks", "ok", "skipped (--no-hooks)", "");
    else {
      let settings = {}; let settingsErr = null;
      try {
        settings = readJson(join(o.claudeDir, "settings.json")).data;
        settingsErr = settingsShapeError(settings);
      } catch (e) { settingsErr = e.message; }
      if (settingsErr) check("hooks", "fail", `settings.json unusable: ${settingsErr}`, "fix settings.json by hand, then run install");
      else {
        const all = [];
        for (const groups of Object.values(settings.hooks || {}))
          for (const g of Array.isArray(groups) ? groups : [])
            for (const h of Array.isArray(g?.hooks) ? g.hooks : []) if (isOurs(h?.command, o.root)) all.push(h.command);
        for (const [event, , script, arg] of HOOK_SPECS) {
          const want = hookCommand(o.root, script, arg);
          const label = `hook ${event} ${script}${arg ? " " + arg : ""}`;
          if (all.includes(want)) check(label, "ok", "present, points at this checkout", "");
          else {
            const stale = all.filter((c) => ourHookScript(c, o.root) === script && parseHookCommand(c).args === (arg || ""));
            check(label, "fail", stale.length ? `points elsewhere: ${stale[0]}` : "missing", hint);
          }
        }
      }
    }

    if (!o.skills) check("skills", "ok", "skipped (--no-skills)", "");
    else {
      const bundle = skillBundle(o);
      for (const [name, files] of Object.entries(bundle)) {
        const dir = join(o.claudeDir, "skills", name);
        if (!existsSync(dir)) { check(`skill ${name}`, "fail", "not installed", hint); continue; }
        const stale = files.filter((f) => readText(join(dir, f.rel)) !== f.content);
        check(`skill ${name}`, stale.length ? "fail" : "ok", stale.length ? `${stale.length} file(s) out of date` : "installed, up to date", stale.length ? hint : "");
      }
    }
  } catch (e) {
    check("doctor", "fail", `unexpected: ${e?.message || e}`, "");
  }
  if (!o.quiet) {
    for (const c of checks) o.print(`[${c.status}] ${c.name}: ${c.detail}${c.hint ? `  -> ${c.hint}` : ""}`);
  }
  return { ok: !checks.some((c) => c.status === "fail"), checks };
}

// ---------- CLI ----------
export function parseArgs(argv) {
  const out = { cmd: null, opts: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith("--")) throw new Error(`${a} needs a value`);
      i++;
      return v;
    };
    if (a === "--claude-dir") out.opts.claudeDir = value();
    else if (a === "--data-dir") out.opts.dataDir = value();
    else if (a === "--hooks") out.opts.hooks = true;
    else if (a === "--no-hooks") out.opts.hooks = false;
    else if (a === "--no-skills") out.opts.skills = false;
    else if (a === "--claude-md") out.opts.claudeMd = true;
    else if (a === "--dry-run") out.opts.dryRun = true;
    else if (!a.startsWith("-") && !out.cmd) out.cmd = a;
  }
  return out;
}

async function main() {
  const argv = process.argv.slice(2);
  let parsed;
  try { parsed = parseArgs(argv); } catch (e) {
    console.error(e.message);
    process.exit(argv.includes("doctor") ? 0 : 2); // doctor always exits 0
  }
  const { cmd, opts } = parsed;
  if (cmd === "install") process.exit(install(opts).ok ? 0 : 1);
  else if (cmd === "uninstall") process.exit(uninstall(opts).ok ? 0 : 1);
  else if (cmd === "doctor") {
    try { await doctor(opts); } catch (e) { console.error(`doctor: ${e?.message || e}`); }
    process.exit(0);
  } else {
    console.error("usage: node bin/install.mjs <install|uninstall|doctor> [--claude-dir <d>] [--data-dir <d>] [--no-hooks] [--no-skills] [--claude-md] [--dry-run]");
    process.exit(2);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((e) => {
    console.error(e?.message || e);
    process.exit(process.argv.includes("doctor") ? 0 : 1);
  });
}
