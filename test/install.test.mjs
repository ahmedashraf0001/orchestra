import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync, rmSync, symlinkSync, lstatSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { install, uninstall, doctor } from "../bin/install.mjs";

const ROOT = resolve(import.meta.dirname, "..");
const RF = ROOT.replace(/\\/g, "/");
const UNRELATED = { type: "command", command: 'node "/opt/agy-relay/bin/claude-hook.mjs"', timeout: 10 };

function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), "orch-install-"));
  const claudeDir = join(dir, "claude");
  const dataDir = join(dir, "data");
  mkdirSync(claudeDir);
  mkdirSync(dataDir);
  return { dir, claudeDir, dataDir, opts: { claudeDir, dataDir, quiet: true, which: () => null } };
}
const readSettings = (c) => JSON.parse(readFileSync(join(c, "settings.json"), "utf8"));
const allHooks = (s) => Object.values(s.hooks).flat().flatMap((g) => g.hooks);
const seed = (claudeDir) => writeFileSync(join(claudeDir, "settings.json"), JSON.stringify({
  theme: "dark",
  hooks: {
    UserPromptSubmit: [{ hooks: [UNRELATED] }],
    PreToolUse: [{ matcher: "Edit|Write|NotebookEdit", hooks: [{ type: "command", command: 'node "/old/place/bin/inline-guard.mjs"', timeout: 5 }] }],
  },
}, null, 2));
const cleanup = (sb) => rmSync(sb.dir, { recursive: true, force: true });

test("skills render with ROOT and no token left", () => {
  const sb = sandbox();
  try {
    assert.ok(install(sb.opts).ok);
    let sawRoot = false;
    const walk = (d) => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]));
    const files = walk(join(sb.claudeDir, "skills"));
    assert.ok(files.length > 5);
    for (const f of files) {
      const t = readFileSync(f, "utf8");
      assert.ok(!t.includes("{{ORCHESTRA_HOME}}"), f);
      if (t.includes(RF)) sawRoot = true;
    }
    assert.ok(sawRoot);
    assert.ok(existsSync(join(sb.dataDir, "HANDOFF.md")));
    assert.ok(existsSync(join(sb.dataDir, "state")));
  } finally { cleanup(sb); }
});

test("hooks merge: unrelated kept, stale re-pointed, idempotent", () => {
  const sb = sandbox();
  try {
    seed(sb.claudeDir);
    install(sb.opts);
    install(sb.opts);
    const s = readSettings(sb.claudeDir);
    assert.equal(s.theme, "dark");
    const hooks = allHooks(s);
    assert.equal(hooks.filter((h) => h.command === UNRELATED.command).length, 1);
    assert.deepEqual(hooks.find((h) => h.command === UNRELATED.command), UNRELATED);
    const want = [
      `node "${RF}/bin/opus-hook.mjs" start`,
      `node "${RF}/bin/context-budget.mjs"`,
      `node "${RF}/bin/opus-hook.mjs" end`,
      `node "${RF}/bin/inline-guard.mjs"`,
    ];
    for (const w of want) assert.equal(hooks.filter((h) => h.command === w).length, 1, w);
    assert.ok(hooks.every((h) => !h.command.includes("/old/place/")));
    assert.equal(hooks.filter((h) => /\/bin\/(opus-hook|context-budget|inline-guard)\.mjs/.test(h.command)).length, 4);
    for (const h of hooks.filter((x) => x.command !== UNRELATED.command)) assert.equal(h.timeout, 5);
  } finally { cleanup(sb); }
});

test("claude-md section is upserted, not duplicated", () => {
  const sb = sandbox();
  try {
    writeFileSync(join(sb.claudeDir, "CLAUDE.md"), "# mine\n\nkeep me\n");
    install({ ...sb.opts, claudeMd: true });
    install({ ...sb.opts, claudeMd: true });
    const t = readFileSync(join(sb.claudeDir, "CLAUDE.md"), "utf8");
    assert.equal(t.split("<!-- orchestra:start -->").length - 1, 1);
    assert.equal(t.split("<!-- orchestra:end -->").length - 1, 1);
    assert.ok(t.includes("keep me"));
    assert.ok(t.includes(`${RF}/HANDOFF.md`));
    uninstall(sb.opts);
    const after = readFileSync(join(sb.claudeDir, "CLAUDE.md"), "utf8");
    assert.ok(!after.includes("orchestra:start"));
    assert.ok(after.includes("keep me"));
  } finally { cleanup(sb); }
});

test("uninstall keeps unrelated hook, removes ours and untouched skills", () => {
  const sb = sandbox();
  try {
    seed(sb.claudeDir);
    install(sb.opts);
    uninstall(sb.opts);
    assert.deepEqual(allHooks(readSettings(sb.claudeDir)), [UNRELATED]);
    assert.ok(!existsSync(join(sb.claudeDir, "skills/orchestrator/SKILL.md")));
    assert.ok(existsSync(join(sb.dataDir, "HANDOFF.md")));
  } finally { cleanup(sb); }
});

test("uninstall keeps a hand-edited skill", () => {
  const sb = sandbox();
  try {
    install(sb.opts);
    const f = join(sb.claudeDir, "skills/handoff/SKILL.md");
    writeFileSync(f, readFileSync(f, "utf8") + "\nmy edit\n");
    uninstall(sb.opts);
    assert.ok(existsSync(f));
    assert.ok(!existsSync(join(sb.claudeDir, "skills/slop-review/SKILL.md")));
  } finally { cleanup(sb); }
});

test("changed skill file is backed up before overwrite", () => {
  const sb = sandbox();
  try {
    install(sb.opts);
    const f = join(sb.claudeDir, "skills/handoff/SKILL.md");
    writeFileSync(f, "local edit");
    install(sb.opts);
    assert.ok(readdirSync(join(sb.claudeDir, "skills/handoff")).some((n) => /^SKILL\.md\.bak-\d{14}$/.test(n)));
    assert.notEqual(readFileSync(f, "utf8"), "local edit");
  } finally { cleanup(sb); }
});

test("dry run writes nothing", () => {
  const sb = sandbox();
  try {
    seed(sb.claudeDir);
    const before = readFileSync(join(sb.claudeDir, "settings.json"), "utf8");
    const r = install({ ...sb.opts, dryRun: true, claudeMd: true });
    assert.ok(r.ok);
    assert.ok(r.items.some((i) => i.status === "would"));
    assert.deepEqual(readdirSync(sb.claudeDir).sort(), ["settings.json"]);
    assert.equal(readFileSync(join(sb.claudeDir, "settings.json"), "utf8"), before);
    assert.deepEqual(readdirSync(sb.dataDir), []);
    uninstall({ ...sb.opts, dryRun: true });
    assert.deepEqual(readdirSync(sb.claudeDir), ["settings.json"]);
  } finally { cleanup(sb); }
});

test("existing HANDOFF.md is never overwritten", () => {
  const sb = sandbox();
  try {
    writeFileSync(join(sb.dataDir, "HANDOFF.md"), "mine");
    install(sb.opts);
    assert.equal(readFileSync(join(sb.dataDir, "HANDOFF.md"), "utf8"), "mine");
  } finally { cleanup(sb); }
});

test("invalid settings.json is left untouched", () => {
  const sb = sandbox();
  try {
    writeFileSync(join(sb.claudeDir, "settings.json"), "{ nope");
    const r = install(sb.opts);
    assert.equal(r.ok, false);
    assert.equal(readFileSync(join(sb.claudeDir, "settings.json"), "utf8"), "{ nope");
  } finally { cleanup(sb); }
});

test("doctor reports ok after install, flags stale hooks, never throws", async () => {
  const sb = sandbox();
  try {
    const o = { ...sb.opts, probePort: async () => false };
    install(sb.opts);
    const good = await doctor(o);
    assert.ok(good.ok, JSON.stringify(good.checks.filter((c) => c.status === "fail")));
    seed(sb.claudeDir);
    const bad = await doctor(o);
    assert.equal(bad.ok, false);
    assert.ok(bad.checks.some((c) => /inline-guard/.test(c.name) && /elsewhere/.test(c.detail)));
    const weird = await doctor({ ...sb.opts, which: () => { throw new Error("boom"); }, probePort: async () => { throw new Error("boom"); } });
    assert.ok(Array.isArray(weird.checks));
  } finally { cleanup(sb); }
});

test("CLI dry-run creates nothing and doctor exits 0", () => {
  const sb = sandbox();
  try {
    const cli = join(ROOT, "bin/install.mjs");
    execFileSync(process.execPath, [cli, "install", "--dry-run", "--claude-dir", sb.claudeDir, "--data-dir", sb.dataDir], { stdio: "pipe" });
    assert.deepEqual(readdirSync(sb.claudeDir), []);
    assert.deepEqual(readdirSync(sb.dataDir), []);
    execFileSync(process.execPath, [cli, "doctor", "--claude-dir", sb.claudeDir], { stdio: "pipe" });
  } finally { cleanup(sb); }
});

// ---------- installer-fix regressions (briefs/FT-installer-fixes.md) ----------
const SKILL = (sb, name = "handoff") => join(sb.claudeDir, "skills", name, "SKILL.md");
const baks = (dir, base) => readdirSync(dir).filter((n) => n.startsWith(`${base}.bak-`));

test("M1 uninstall keeps user .bak-* files and extras, removes our unmodified file", () => {
  const sb = sandbox();
  try {
    install(sb.opts);
    const dir = join(sb.claudeDir, "skills/orchestrator");
    writeFileSync(join(dir, "SKILL.md.bak-20200101000000"), "users own skill");
    writeFileSync(join(dir, "mine.txt"), "extra");
    uninstall(sb.opts);
    assert.equal(readFileSync(join(dir, "SKILL.md.bak-20200101000000"), "utf8"), "users own skill");
    assert.ok(existsSync(join(dir, "mine.txt")));
    assert.ok(!existsSync(join(dir, "SKILL.md")));
  } finally { cleanup(sb); }
});

test("M1 per-file: a modified file is kept while unmodified siblings are removed", () => {
  const sb = sandbox();
  try {
    install(sb.opts);
    const dir = join(sb.claudeDir, "skills/orchestrator");
    const files = [];
    const walkAll = (d) => { for (const e of readdirSync(d, { withFileTypes: true })) { const p = join(d, e.name); if (e.isDirectory()) walkAll(p); else files.push(p); } };
    walkAll(dir);
    assert.ok(files.length >= 1);
    const edited = files[0];
    writeFileSync(edited, readFileSync(edited, "utf8") + "\nedit");
    uninstall(sb.opts);
    assert.ok(readFileSync(edited, "utf8").endsWith("edit"));
    for (const f of files.slice(1)) assert.ok(!existsSync(f), f);
  } finally { cleanup(sb); }
});

test("M2/M3 scripts do not cd and run no npm install; install.sh is LF", () => {
  const sh = readFileSync(join(ROOT, "install.sh"), "utf8");
  const ps = readFileSync(join(ROOT, "install.ps1"), "utf8");
  for (const t of [sh, ps]) assert.ok(!/npm\s+install/.test(t));
  assert.ok(!/^\s*cd\s/m.test(sh));
  assert.ok(!/Set-Location|Push-Location|^\s*cd\s/m.test(ps.replace(/^\s*#.*$/gm, "")));
  assert.ok(!sh.includes("\r"));
});

test("M2 install.sh resolves relative --claude-dir against the caller cwd", (t) => {
  const sb = sandbox();
  try {
    try {
      execFileSync("sh", [join(ROOT, "install.sh").replace(/\\/g, "/"), "--claude-dir", "cdir", "--data-dir", "ddir", "--no-hooks"], { cwd: sb.dir, stdio: "pipe" });
    } catch (e) { if (e.code === "ENOENT") return t.skip("no sh"); throw e; }
    assert.ok(existsSync(join(sb.dir, "cdir/skills/orchestrator/SKILL.md")));
    assert.ok(existsSync(join(sb.dir, "ddir/state")));
    assert.ok(!existsSync(join(ROOT, "cdir")));
  } finally { cleanup(sb); }
});

test("M4 backups never overwrite each other within the same second", () => {
  const sb = sandbox();
  try {
    const now = new Date(2030, 0, 2, 3, 4, 5);
    const f = SKILL(sb);
    install({ ...sb.opts, now });
    writeFileSync(f, "first local");
    install({ ...sb.opts, now });
    writeFileSync(f, "second local");
    install({ ...sb.opts, now });
    const dir = join(sb.claudeDir, "skills/handoff");
    const contents = baks(dir, "SKILL.md").map((n) => readFileSync(join(dir, n), "utf8")).sort();
    assert.deepEqual(contents, ["first local", "second local"]);
  } finally { cleanup(sb); }
});

test("M5 same-named hook from another tool survives; stale orchestra copy is replaced", () => {
  const sb = sandbox();
  try {
    const mk = (name, pkg, script) => {
      const d = join(sb.dir, name);
      mkdirSync(join(d, "bin"), { recursive: true });
      writeFileSync(join(d, "package.json"), JSON.stringify({ name: pkg }));
      writeFileSync(join(d, "bin", script), "");
      return d.replace(/\\/g, "/");
    };
    const other = mk("other", "someone-else", "inline-guard.mjs");
    const stale = mk("oldorch", "orchestra", "context-budget.mjs");
    const otherCmd = `node "${other}/bin/inline-guard.mjs"`;
    const staleCmd = `node "${stale}/bin/context-budget.mjs"`;
    const wrongShape = 'node "/gone/bin/opus-hook.mjs" --verbose';
    writeFileSync(join(sb.claudeDir, "settings.json"), JSON.stringify({
      hooks: {
        PreToolUse: [{ matcher: "Edit", hooks: [{ type: "command", command: otherCmd }] }],
        UserPromptSubmit: [{ hooks: [{ type: "command", command: staleCmd }, { type: "command", command: wrongShape }] }],
      },
    }));
    install(sb.opts);
    const cmds = allHooks(readSettings(sb.claudeDir)).map((h) => h.command);
    assert.ok(cmds.includes(otherCmd));
    assert.ok(cmds.includes(wrongShape));
    assert.ok(!cmds.includes(staleCmd));
    assert.equal(cmds.filter((c) => c === `node "${RF}/bin/context-budget.mjs"`).length, 1);
    uninstall(sb.opts);
    const left = allHooks(readSettings(sb.claudeDir)).map((h) => h.command);
    assert.deepEqual(left.sort(), [otherCmd, wrongShape].sort());
  } finally { cleanup(sb); }
});

test("M5 win32: backslash and mixed-case paths into this checkout are ours", (t) => {
  if (process.platform !== "win32") return t.skip("win32 only");
  const sb = sandbox();
  try {
    const cmd = `node "${ROOT.replace(/\//g, "\\").toUpperCase()}\\bin\\inline-guard.mjs"`;
    writeFileSync(join(sb.claudeDir, "settings.json"), JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Edit|Write|NotebookEdit", hooks: [{ type: "command", command: cmd }] }] } }));
    install(sb.opts);
    const cmds = allHooks(readSettings(sb.claudeDir)).map((h) => h.command);
    assert.ok(!cmds.includes(cmd));
    assert.equal(cmds.filter((c) => /inline-guard/.test(c)).length, 1);
  } finally { cleanup(sb); }
});

test("M6 atomic write follows a symlink and keeps the file mode", (t) => {
  const sb = sandbox();
  try {
    const real = join(sb.dir, "real-settings.json");
    writeFileSync(real, JSON.stringify({ theme: "dark" }), { mode: 0o640 });
    const link = join(sb.claudeDir, "settings.json");
    try { symlinkSync(real, link); } catch { return t.skip("cannot create symlink"); }
    install(sb.opts);
    assert.ok(lstatSync(link).isSymbolicLink());
    assert.ok(JSON.parse(readFileSync(real, "utf8")).hooks);
    if (process.platform !== "win32") assert.equal(statSync(real).mode & 0o777, 0o640);
  } finally { cleanup(sb); }
});

test("L1 uninstall backs up settings, CLAUDE.md and removed skill files", () => {
  const sb = sandbox();
  try {
    seed(sb.claudeDir);
    install({ ...sb.opts, claudeMd: true });
    uninstall(sb.opts);
    assert.ok(baks(sb.claudeDir, "settings.json").length >= 1);
    assert.ok(baks(sb.claudeDir, "CLAUDE.md").length >= 1);
    assert.ok(baks(join(sb.claudeDir, "skills/handoff"), "SKILL.md").length >= 1);
  } finally { cleanup(sb); }
});

test("L2 malformed settings.json aborts before any write, dry-run included", () => {
  const sb = sandbox();
  try {
    writeFileSync(join(sb.claudeDir, "settings.json"), "{ nope");
    for (const dryRun of [false, true]) {
      assert.equal(install({ ...sb.opts, dryRun, claudeMd: true }).ok, false);
      assert.equal(uninstall({ ...sb.opts, dryRun }).ok, false);
    }
    assert.deepEqual(readdirSync(sb.claudeDir), ["settings.json"]);
    assert.deepEqual(readdirSync(sb.dataDir), []);
  } finally { cleanup(sb); }
});

test("L3 wrong-typed hooks values are an error and nothing is written", () => {
  for (const bad of [{ hooks: [] }, { hooks: "x" }, { hooks: { Stop: "x" } }, { hooks: { PreToolUse: {} } }, []]) {
    const sb = sandbox();
    try {
      const text = JSON.stringify(bad);
      writeFileSync(join(sb.claudeDir, "settings.json"), text);
      assert.equal(install(sb.opts).ok, false, text);
      assert.equal(uninstall(sb.opts).ok, false, text);
      assert.equal(readFileSync(join(sb.claudeDir, "settings.json"), "utf8"), text);
      assert.deepEqual(readdirSync(sb.claudeDir), ["settings.json"]);
      assert.deepEqual(readdirSync(sb.dataDir), []);
    } finally { cleanup(sb); }
  }
});

test("L4 no-op re-run neither rewrites nor backs up", () => {
  const sb = sandbox();
  try {
    seed(sb.claudeDir);
    install({ ...sb.opts, claudeMd: true });
    const snap = () => {
      const out = {};
      const walkAll = (d) => { for (const e of readdirSync(d, { withFileTypes: true })) { const p = join(d, e.name); if (e.isDirectory()) walkAll(p); else out[p] = statSync(p).mtimeMs; } };
      walkAll(sb.claudeDir);
      return out;
    };
    const before = snap();
    install({ ...sb.opts, claudeMd: true, now: new Date(Date.now() + 5000) });
    assert.deepEqual(snap(), before);
  } finally { cleanup(sb); }
});

test("L5 doctor exits 0 on bad args; install with a missing flag value fails", () => {
  const cli = join(ROOT, "bin/install.mjs");
  execFileSync(process.execPath, [cli, "doctor", "--claude-dir"], { stdio: "pipe" });
  execFileSync(process.execPath, [cli, "doctor", "--data-dir", "--bogus"], { stdio: "pipe" });
  assert.throws(() => execFileSync(process.execPath, [cli, "install", "--dry-run", "--claude-dir"], { stdio: "pipe" }));
});

test("L5 doctor resolves even when options are unusable", async () => {
  const r = await doctor({ claudeDir: 5, quiet: true });
  assert.ok(Array.isArray(r.checks));
});

test("L6 CRLF CLAUDE.md keeps CRLF through install, re-run and uninstall", () => {
  const sb = sandbox();
  try {
    const f = join(sb.claudeDir, "CLAUDE.md");
    writeFileSync(f, "# mine\r\n\r\nkeep me\r\n");
    install({ ...sb.opts, claudeMd: true });
    const t = readFileSync(f, "utf8");
    assert.ok(t.includes("orchestra:start"));
    assert.ok(!/(?<!\r)\n/.test(t), "bare LF found");
    install({ ...sb.opts, claudeMd: true });
    assert.equal(readFileSync(f, "utf8"), t);
    uninstall(sb.opts);
    assert.equal(readFileSync(f, "utf8"), "# mine\r\n\r\nkeep me\r\n");
  } finally { cleanup(sb); }
});

test("L8 doctor hints repeat the override flags", async () => {
  const sb = sandbox();
  try {
    const r = await doctor({ ...sb.opts, probePort: async () => false });
    const hints = r.checks.filter((c) => /^run:/.test(c.hint || ""));
    assert.ok(hints.length > 0);
    for (const c of hints) {
      assert.ok(c.hint.includes("--claude-dir"), c.hint);
      assert.ok(c.hint.includes("--data-dir"), c.hint);
    }
  } finally { cleanup(sb); }
});

test("L10 .gitattributes pins sh to LF and README documents the ps1 invocation", () => {
  assert.ok(/^\*\.sh\s+text\s+eol=lf\s*$/m.test(readFileSync(join(ROOT, ".gitattributes"), "utf8")));
  assert.ok(readFileSync(join(ROOT, "README.md"), "utf8").includes("powershell -ExecutionPolicy Bypass -File .\\install.ps1"));
});
