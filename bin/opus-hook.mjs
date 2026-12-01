#!/usr/bin/env node
// Claude Code hook: `start` on UserPromptSubmit, `end` on Stop. Marks the Opus lane busy on the
// dashboard while a session is working. Never blocks or fails the session.
import { appendFileSync, readFileSync, writeFileSync, rmSync, mkdirSync } from "node:fs";
import { join, resolve, basename } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const phase = process.argv[2];
let input = {};
try { input = JSON.parse(readFileSync(0, "utf8") || "{}"); } catch {}
try {
  const sid = String(input.session_id || "unknown").replace(/[^\w-]/g, "").slice(0, 36);
  const dir = join(ROOT, "state/opus");
  mkdirSync(dir, { recursive: true });
  const marker = join(dir, sid);
  const ev = (e) => appendFileSync(join(ROOT, "state/events.jsonl"), JSON.stringify({ ts: new Date().toISOString(), agent: "opus", ...e }) + "\n");
  let open = null;
  try { open = readFileSync(marker, "utf8"); } catch {}
  if (phase === "start") {
    if (open) ev({ type: "end", id: open, status: "superseded" });
    const id = `opus-${sid.slice(0, 8)}-${Date.now()}`;
    const prompt = String(input.prompt || "").replace(/\s+/g, " ").trim();
    const label = /^<task-notification|^<system-reminder/.test(prompt) ? "reviewing a finished background task" : prompt.slice(0, 70) + (prompt.length > 70 ? "…" : "");
    ev({ type: "start", id, task: `${basename(input.cwd || "")}: ${label}`, model: "opus-5.5", effort: "medium" });
    writeFileSync(marker, id);
  } else if (phase === "end" && open) {
    ev({ type: "end", id: open, status: "completed" });
    rmSync(marker, { force: true });
  }
} catch {}
