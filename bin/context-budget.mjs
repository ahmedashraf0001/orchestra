#!/usr/bin/env node
// Context budget, read from the token-weather-usage plugin's store (per-session context tokens,
// last turn's cost, 5h/7d limits).
//   As a UserPromptSubmit hook: injects a budget line + handoff verdict into Opus's context.
//   As a CLI: `node context-budget.mjs [session-id-prefix]` prints the same for humans.
// Exports budgetFor() for the dashboard.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

export const LIMITS = { warnTokens: 200_000, handoffTokens: 250_000, handoffTurnUsd: 1.5, limit5hWarn: 80 };

function storeDir() {
  const claudeDir = process.env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), ".claude");
  return join(claudeDir, "plugins/store");
}

export function readStore(dir = storeDir()) {
  try {
    const f = readdirSync(dir).find((n) => n.startsWith("token-weather-usage_") && n.endsWith(".json"));
    return f ? JSON.parse(readFileSync(join(dir, f), "utf8")) : null;
  } catch { return null; }
}

export function budgetFor(sessionPrefix, store = readStore()) {
  if (!store || !sessionPrefix) return null;
  const key = Object.keys(store).find((k) => k.startsWith("turns:" + sessionPrefix));
  if (!key) return null;
  const t = store[key];
  const r = t.readings?.at(-1);
  if (!r) return null;
  const five = store.limits?.list?.find((l) => l.kind === "five_hour");
  const verdict = r.tokens >= LIMITS.handoffTokens || (t.lastPrompt || 0) >= LIMITS.handoffTurnUsd ? "handoff"
    : r.tokens >= LIMITS.warnTokens ? "warn" : "ok";
  return { tokens: r.tokens, window: r.window, percent: r.percent, turnUsd: t.lastPrompt ?? null,
    turn5h: t.lastPrompt5h ?? null, fiveHour: five?.percentUsed ?? null, compacted: !!t.compacted, verdict };
}

const k = (n) => `${Math.round(n / 1000)}k`;
export function describe(b) {
  const head = `CONTEXT BUDGET: ${k(b.tokens)}/${k(b.window)} (${b.percent}%), last turn ${b.turnUsd != null ? "$" + b.turnUsd.toFixed(2) : "?"}${b.turn5h != null ? ` / ${b.turn5h} pts of 5h limit` : ""}, 5h limit ${b.fiveHour ?? "?"}% used.`;
  if (b.verdict === "handoff") return `${head} Carrying context is now expensive. At the next task boundary, judge: if the new task does not depend on this conversation, hand off (handoff skill); if it does, stay and keep going. Never hand off mid-task or for a small milestone.`;
  if (b.verdict === "warn") return `${head} Getting large: prefer delegating, avoid large reads. No handoff yet.`;
  return null; // under budget: say nothing, don't hand off
}

if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, "/")}` || process.argv[1]?.endsWith("context-budget.mjs")) {
  let sid = process.argv[2];
  if (!sid) { try { sid = JSON.parse(readFileSync(0, "utf8") || "{}").session_id; } catch {} }
  const b = budgetFor(sid);
  const hookMode = !process.argv[2];
  if (!b) { if (!hookMode) console.log("no token-weather reading for that session"); process.exit(0); }
  let msg = describe(b);
  if (b.fiveHour != null && b.fiveHour >= LIMITS.limit5hWarn) msg = `${msg ? msg + " " : ""}5h usage limit is at ${b.fiveHour}%: tell the user and shift work to Codex/agy.`;
  if (hookMode) { if (msg) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: msg } })); }
  else console.log(msg || `${describe({ ...b, verdict: "warn" }).split(" Approaching")[0]} Under budget.`);
}
