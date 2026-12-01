#!/usr/bin/env node
// orch.mjs — thin dispatcher over delegate-skills relays.
// Adds: tier defaults + effort scaling, guardrail preamble injection, event log for the
// dashboard, Neon->Hydrogen quota fallback with a cooldown, compact stdout for the orchestrator.
//
//   node orch.mjs dispatch --to agy|codex --task "title" --brief file --cd repo [--tid T1]
//        [--model m | --tier hydrogen|neon|carbon|sonnet|opus] [--effort e] [--read-only] [--resume-last] [--session id] [--timeout 45m]
//   node orch.mjs log --type note|start|end|review|incident --agent opus|sonnet|codex|agy --task "..." [--status s] [--summary "..."] [--tid T1]
//   node orch.mjs task add T1 "title" [--owner codex]   |   node orch.mjs task set T1 <status> [--note "..."]
//   node orch.mjs milestone "name"                       |   node orch.mjs status
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync, appendFileSync, mkdirSync, existsSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { homedir } from "node:os";

const HOME = homedir();
const ROOT = resolve(import.meta.dirname, "..");
const STATE = join(ROOT, "state");
const RUNS = join(ROOT, "runs");
const EVENTS = join(STATE, "events.jsonl");
const TASKS = join(STATE, "tasks.json");
const QUOTA = join(STATE, "quota.json");
mkdirSync(STATE, { recursive: true });
mkdirSync(RUNS, { recursive: true });

const RELAY = {
  agy: join(ROOT, "claude/skills/agy-delegate/scripts/relay.mjs"),
  codex: join(ROOT, "claude/skills/codex-delegate/scripts/relay.mjs"),
};
const PREAMBLE = {
  agy: join(ROOT, "guardrails/gemini-rules.md"),
  codex: join(ROOT, "guardrails/codex-rules.md"),
};
// agy tiers (user, 2026-12-01): hydrogen = quick, neon = Opus-class default, carbon = Fable-class strongest. NEVER argon.
// Gemini tiers + Claude models served through agy (separate quota from Gemini; verified 2026-12-01).
const GEMINI_TIERS = ["hydrogen", "neon", "carbon"];
const CLAUDE_TIERS = ["sonnet", "opus"];
const AGY_TIERS = [...GEMINI_TIERS, ...CLAUDE_TIERS];
// No effort caps (user, 2026-12-01): scale effort with task complexity. Order = weakest -> strongest.
const EFFORT_ORDER = ["low", "medium", "high", "xhigh", "max"];
// Efforts each agy tier actually ships (`agy models`, 2026-12-01). A request above a tier's top uses its top.
const AGY_TIER_EFFORTS = { hydrogen: ["low", "medium", "high", "xhigh"], neon: ["low", "medium", "high", "xhigh"], carbon: ["low", "medium", "high"], sonnet: ["low", "medium", "high"], opus: ["low", "medium", "high"] };
const tierModelId = (tier, eff) => (CLAUDE_TIERS.includes(tier) ? `claude-${tier}-5-5-${eff}` : `gemini-4-${tier}-${eff}`);
const isGemini = (model) => /^gemini-/i.test(model);
// Gemini quota is account-wide (all tiers die together), so fall back to Claude-in-agy, not a lower Gemini tier.
// carbon -> opus, hydrogen/neon -> sonnet; keep the effort (Claude tops out at high).
function claudeFallbackFor(model) {
  const eff = /-(low|medium|high|xhigh|max)$/i.exec(model)?.[1]?.toLowerCase() || "medium";
  const capped = EFFORT_ORDER.indexOf(eff) > EFFORT_ORDER.indexOf("high") ? "high" : eff;
  return tierModelId(/carbon/i.test(model) ? "opus" : "sonnet", capped);
}
const DEFAULT_AGY = "gemini-4-neon-medium";
const AGY_FALLBACK_COOLDOWN_H = 5;
const CODEX_MODEL = "gpt-6.1-sol";
const CODEX_EFFORTS = EFFORT_ORDER;
const QUOTA_RE = /quota|resource[_ ]exhausted|rate.?limit|\b429\b|exceeded your|out of credits|usage limit/i;

const readJson = (p, d) => { try { return JSON.parse(readFileSync(p, "utf8")); } catch { return d; } };
const writeJson = (p, v) => writeFileSync(p, JSON.stringify(v, null, 2));
const now = () => new Date().toISOString();
const log = (e) => appendFileSync(EVENTS, JSON.stringify({ ts: now(), ...e }) + "\n");

function parse(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) { o._.push(a); continue; }
    const k = a.slice(2);
    const flag = ["read-only", "resume-last", "force-model", "force-codex", "reset"].includes(k);
    o[k] = flag ? true : argv[++i];
  }
  return o;
}

function setTask(tid, patch) {
  if (!tid) return;
  const t = readJson(TASKS, { milestone: "", tasks: {} });
  t.tasks[tid] = { ...(t.tasks[tid] || { title: tid }), ...patch, updated: now() };
  writeJson(TASKS, t);
}

function pickAgyModel(o) {
  let model = o.model;
  if (!model && o.tier) {
    const want = o.effort || "medium";
    if (!AGY_TIERS.includes(o.tier)) throw new Error(`--tier must be one of ${AGY_TIERS.join("|")}`);
    if (!EFFORT_ORDER.includes(want)) throw new Error(`--effort must be one of ${EFFORT_ORDER.join("|")}`);
    const avail = AGY_TIER_EFFORTS[o.tier];
    const eff = avail.includes(want) ? want : avail.filter((e) => EFFORT_ORDER.indexOf(e) <= EFFORT_ORDER.indexOf(want)).pop();
    if (eff !== want) log({ type: "note", agent: "orch", task: o.task, summary: `${o.tier} has no ${want}; using its top effort ${eff}` });
    model = tierModelId(o.tier, eff);
  }
  if (model && /argon/i.test(model)) throw new Error("Argon is banned (user, 2026-12-01): use --tier hydrogen|neon|carbon|sonnet|opus");
  model = model || DEFAULT_AGY;
  const q = readJson(QUOTA, {});
  const cooling = q.agyFallbackAt && Date.now() - Date.parse(q.agyFallbackAt) < AGY_FALLBACK_COOLDOWN_H * 3600e3;
  if (cooling && isGemini(model) && !o["force-model"]) {
    const fb = claudeFallbackFor(model);
    log({ type: "note", agent: "orch", task: o.task, summary: `Gemini quota cooldown: ${model} -> ${fb}` });
    return fb;
  }
  return model;
}

function runRelay(to, args, runDir) {
  return new Promise((done) => {
    // System Node goes last: Codex's sandbox can't read the hermes Node dir, and agy's
    // permission matcher breaks on paths with spaces (upstream #614), so each finds its own.
    const prepend = [
      ...(process.platform === "win32" ? [join(HOME, "AppData/Local/agy/bin")] : []),
      join(HOME, ".local/bin"),
      join(HOME, ".agy/bin"),
    ].filter((dir) => existsSync(dir));
    const append = process.platform === "win32" && existsSync("C:\\Program Files\\nodejs")
      ? ["C:\\Program Files\\nodejs"]
      : [];
    const pathEntries = [...prepend, ...(process.env.PATH ? [process.env.PATH] : []), ...append];
    const env = { ...process.env, PATH: pathEntries.join(delimiter) };
    const child = spawn(process.execPath, [RELAY[to], ...args], { env, windowsHide: true });
    const out = join(runDir, "relay.log");
    child.stdout.on("data", (d) => appendFileSync(out, d));
    child.stderr.on("data", (d) => appendFileSync(out, d));
    child.on("close", (code) => done(code));
  });
}

async function dispatchOnce(o, to, model, effort, attempt) {
  // ms + random suffix: parallel dispatches in the same second must not share a run dir
  const id = `${new Date().toISOString().replace(/[-:T.]/g, "").slice(0, 17)}-${Math.random().toString(36).slice(2, 6)}-${to}-${attempt}`;
  const runDir = join(RUNS, id);
  mkdirSync(runDir, { recursive: true });
  const pre = existsSync(PREAMBLE[to]) ? readFileSync(PREAMBLE[to], "utf8") + "\n\n---\n\n" : "";
  const briefPath = join(runDir, "brief.txt");
  writeFileSync(briefPath, pre + readFileSync(o.brief, "utf8"));

  const args = ["--brief", briefPath, "--cd", resolve(o.cd || "."), "--out-dir", runDir, "--model", model];
  if (effort) args.push("--effort", effort);
  if (o["read-only"]) args.push("--read-only");
  // agy headless --print cannot prompt, so writes get auto-denied. User granted full access 2026-10-18.
  else if (to === "agy") args.push("--dangerously-skip-permissions");
  if (o["resume-last"]) args.push("--resume-last");
  if (o.session) args.push(to === "agy" ? "--conversation" : "--session", o.session);
  args.push("--timeout", o.timeout || "45m");
  if (to === "agy") args.push("--stall-timeout", o.stall || "10m");

  log({ type: "start", id, tid: o.tid, agent: to, model, effort, task: o.task, cd: o.cd });
  setTask(o.tid, { status: "running", owner: to, model, run: id });
  const t0 = Date.now();
  const code = await runRelay(to, args, runDir);
  const r = readJson(join(runDir, "result.json"), { status: "no_result", finalMessage: "" });
  const blob = `${r.finalMessage || ""}\n${(r.stderrTail || []).join?.("\n") || r.stderrTail || ""}\n${r.error || ""}`;
  const quotaHit = r.status !== "completed" && QUOTA_RE.test(blob + (existsSync(join(runDir, "relay.log")) ? readFileSync(join(runDir, "relay.log"), "utf8").slice(-4000) : ""));
  const ev = {
    type: "end", id, tid: o.tid, agent: to, model, effort, task: o.task, status: r.status, exitCode: code,
    durationMs: Date.now() - t0, touched: r.touchedFiles || [], session: r.threadId || r.conversationId || r.sessionId || null,
    summary: (r.finalMessage || r.error || "").slice(0, 600), quotaHit,
  };
  log(ev);
  return { ...ev, runDir, result: r };
}

async function dispatch(o) {
  // Codex is unavailable (gpt-6.1-sol not allowed on the account). User decision 2026-12-01:
  // agy Carbon takes the Codex tier. --force-codex bypasses this once Codex works again.
  if (o.to === "codex" && !o["force-codex"]) {
    const eff = o.effort || "medium"; // tier logic maps it onto Carbon's available efforts
    log({ type: "note", agent: "orch", tid: o.tid, task: o.task, summary: `codex unavailable -> agy carbon (effort ${eff})` });
    console.error(`orch: codex rerouted to agy carbon, effort ${eff} (use --force-codex to override)`);
    Object.assign(o, { to: "agy", tier: "carbon", effort: eff, model: undefined, session: undefined });
  }
  const to = o.to;
  if (!RELAY[to]) throw new Error("--to must be agy or codex");
  if (!o.brief || !o.task) throw new Error("--brief and --task are required");
  let model, effort;
  if (to === "codex") {
    model = o.model || CODEX_MODEL;
    effort = o.effort || "medium";
    if (!CODEX_EFFORTS.includes(effort)) throw new Error(`--effort must be one of ${CODEX_EFFORTS.join("|")}`);
  } else {
    model = pickAgyModel(o);
    // agy model ids carry the effort (gemini-4-<tier>-<effort>); with --tier, --effort only picks the id
    effort = o.tier ? undefined : o.effort;
  }
  let res = await dispatchOnce(o, to, model, effort, 1);
  if (to === "agy" && res.quotaHit && isGemini(model) && !o["force-model"]) {
    const at = now(), fb = claudeFallbackFor(model);
    writeJson(QUOTA, { agyFallbackAt: at, model: fb, until: new Date(Date.parse(at) + AGY_FALLBACK_COOLDOWN_H * 3600e3).toISOString() });
    log({ type: "fallback", agent: "agy", task: o.task, tid: o.tid, summary: `Gemini quota hit (${model}) -> ${fb}; Gemini skipped for ${AGY_FALLBACK_COOLDOWN_H}h` });
    res = await dispatchOnce(o, to, fb, undefined, 2);
  }
  setTask(o.tid, { status: res.status === "completed" ? "review" : "failed", run: res.id });
  // Compact report: the orchestrator reads full detail from result.json only if needed.
  const msg = res.result.finalMessage || res.result.error || "";
  console.log([
    `RUN ${res.id}  status=${res.status}  model=${res.model}  ${Math.round(res.durationMs / 1000)}s`,
    `session=${res.session || "-"}  result=${join(res.runDir, "result.json")}`,
    `touched: ${(res.touched || []).join(", ") || "(none)"}`,
    `--- report (truncated) ---`,
    msg.length > 2500 ? msg.slice(0, 2500) + `\n…[${msg.length - 2500} more chars in result.json]` : msg,
  ].join("\n"));
  process.exitCode = res.status === "completed" ? 0 : 1;
}

function status() {
  const t = readJson(TASKS, { milestone: "", tasks: {} });
  const q = readJson(QUOTA, {});
  console.log(`milestone: ${t.milestone || "-"}   agyFallbackAt: ${q.agyFallbackAt || "-"}`);
  for (const [k, v] of Object.entries(t.tasks)) console.log(`${k.padEnd(6)} ${String(v.status).padEnd(9)} ${String(v.owner || "").padEnd(7)} ${v.title}`);
}

const [cmd, ...rest] = process.argv.slice(2);
const o = parse(rest);
try {
  if (cmd === "dispatch") await dispatch(o);
  else if (cmd === "log") {
    // start/end pairs share an id so the dashboard can show non-relay work (Sonnet, Opus) as live
    const id = o.id || (o.type === "start" ? `${new Date().toISOString().replace(/[-:T.]/g, "").slice(0, 17)}-${Math.random().toString(36).slice(2, 6)}-${o.agent || "opus"}` : undefined);
    log({ type: o.type || "note", id, agent: o.agent || "opus", task: o.task, tid: o.tid, status: o.status, summary: o.summary, model: o.model });
    if (o.type === "start") { setTask(o.tid, { status: "running", owner: o.agent }); console.log(id); }
  }
  else if (cmd === "task" && o._[0] === "add") { setTask(o._[1], { title: o._[2] || o._[1], owner: o.owner || "", status: "todo" }); log({ type: "note", agent: "opus", tid: o._[1], task: o._[2], summary: "task added" }); }
  else if (cmd === "task" && o._[0] === "set") { setTask(o._[1], { status: o._[2], ...(o.note ? { note: o.note } : {}) }); log({ type: "note", agent: "opus", tid: o._[1], status: o._[2], summary: o.note || `status -> ${o._[2]}` }); }
  else if (cmd === "milestone") { const t = readJson(TASKS, { tasks: {} }); t.milestone = o._.join(" "); if (o.reset) t.tasks = {}; writeJson(TASKS, t); log({ type: "milestone", agent: "opus", summary: t.milestone }); }
  else if (cmd === "status") status();
  else { console.log(readFileSync(import.meta.filename, "utf8").split("\n").slice(1, 12).join("\n")); process.exitCode = 2; }
} catch (e) { console.error(`orch: ${e.message}`); process.exitCode = 2; }
