#!/usr/bin/env node
// Claude Code PreToolUse hook (Edit|Write|NotebookEdit). Opus is a dispatcher: when it edits a
// project file itself, remind it to delegate and log the edit to the dashboard. Never blocks —
// the user may have asked for the edit explicitly.
import { appendFileSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { homedir } from "node:os";

const ROOT = resolve(import.meta.dirname, "..");
const ROOT_NORM = ROOT.replace(/\\/g, "/").toLowerCase().replace(/\/?$/, "/");
const HOME = homedir().replace(/\\/g, "/").toLowerCase().replace(/\/$/, "");
// Fleet meta-work Opus is allowed to do inline.
const ALLOWED = [
  ROOT_NORM,
  ...[".claude/", ".agents/", ".gemini/", ".codex/"].map((p) => `${HOME}/${p}`),
  "/appdata/local/temp/",
  "/scratch-workspaces/",
];

let input = {};
try { input = JSON.parse(readFileSync(0, "utf8") || "{}"); } catch {}
try {
  // Subagent tool calls carry agent_id: those edits are delegated work, not Opus inline edits.
  if (input.agent_id) process.exit(0);
  const file = String(input.tool_input?.file_path || input.tool_input?.notebook_path || "");
  const norm = file.replace(/\\/g, "/").toLowerCase();
  if (!file || ALLOWED.some((p) => norm.startsWith(p) || norm.includes(p))) process.exit(0);

  const sid = String(input.session_id || "unknown").replace(/[^\w-]/g, "").slice(0, 36);
  const dir = join(ROOT, "state/opus");
  mkdirSync(dir, { recursive: true });
  const counter = join(dir, `${sid}.inline`);
  let n = 0;
  try { n = Number(readFileSync(counter, "utf8")) || 0; } catch {}
  writeFileSync(counter, String(++n));
  appendFileSync(join(ROOT, "state/events.jsonl"), JSON.stringify({
    ts: new Date().toISOString(), type: "incident", agent: "opus", task: "opus inline edit",
    summary: `${input.tool_name} ${file} (#${n} this session)`,
  }) + "\n");

  const msg = n >= 3
    ? `DISPATCHER RULE: this is inline project edit #${n} this session. Stop implementing. Unless the user explicitly told you to do this change yourself, put the remaining work in a brief and dispatch it (orch.mjs → agy flash / argon / codex, or Sonnet).`
    : `Dispatcher reminder: ${file} is project code. If this change has ACCEPTANCE you could state in 3 bullets, it belongs in a brief for agy/codex, not an Opus edit (edit #${n}, logged to dashboard).`;
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: msg } }));
} catch {}
