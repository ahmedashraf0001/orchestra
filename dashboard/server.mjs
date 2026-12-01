#!/usr/bin/env node
// Local dashboard for ~/orchestra. No dependencies. http://localhost:4777
import { createServer } from 'node:http';
import { readFileSync, existsSync, statSync, openSync, readSync, closeSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { readStore, budgetFor } from '../bin/context-budget.mjs';

const ROOT = resolve(import.meta.dirname, '..');
const PORT = Number(process.env.ORCH_PORT || 4777);
const validId = id => /^[\w-]+$/.test(id);
function txt(path) {
  try { return readFileSync(path, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return ''; throw error; }
}
function json(path, fallback) {
  const source = txt(path);
  if (!source.trim()) return fallback;
  try { return JSON.parse(source); }
  catch (error) { if (error instanceof SyntaxError) { console.warn(`Invalid JSON: ${path}`); return fallback; } throw error; }
}
function jsonLines(source) {
  const lines = source.split('\n');
  return lines.flatMap((line, index) => {
    if (!line.trim()) return [];
    try { return [JSON.parse(line)]; }
    // Writers can be between writes; retain valid records and retry next poll.
    catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      if (index < lines.length - 1) console.warn('Ignoring malformed JSON record');
      return [];
    }
  });
}
const eventsNow = () => jsonLines(txt(join(ROOT, 'state/events.jsonl')));
const failed = status => !['completed', 'done', 'superseded'].includes(status);
const effortFor = run => run.effort || run.model?.match(/-(low|medium|high)$/)?.[1] || 'unknown';

export function agyFallback(quota, now) {
  const until = quota.until || quota.fallback?.until || (quota.agyFallbackAt
    ? new Date(Date.parse(quota.agyFallbackAt) + 5 * 3600e3).toISOString() : null);
  return { active: Date.parse(until) > now, model: quota.model || quota.fallback?.model || 'gemini-4-hydrogen-medium', until };
}
export function agentState(name, events, context) {
  const starts = events.filter(event => event.agent === name && event.type === 'start' && event.id);
  const ends = events.filter(event => event.agent === name && event.type === 'end' && event.id);
  const ended = new Map(ends.map(event => [event.id, event]));
  const current = starts.findLast(event => !ended.has(event.id) && Date.parse(event.ts) > context.now - 3 * 3600e3);
  const end = ends.at(-1);
  const previous = end && starts.findLast(event => event.id === end.id);
  const latest = starts.at(-1) || events.findLast(event => event.agent === name && event.model) || {};
  const defaults = { opus: 'opus-5.5', sonnet: 'unknown', codex: 'gpt-6.1-sol', agy: 'gemini-4-neon-medium' };
  const fallback = name === 'agy' ? agyFallback(context.quota, context.now) : undefined;
  const model = latest.model || (fallback?.active ? fallback.model : defaults[name]);
  const agent = {
    status: current ? 'running' : 'idle', model, effort: effortFor({ ...latest, model }),
    currentRun: current ? { id: current.id, tid: current.tid || '', task: current.task || '', startedAt: current.ts, cd: current.cd || '' } : null,
    lastRun: end ? { id: end.id, tid: end.tid || previous?.tid || '', task: end.task || previous?.task || '',
      status: end.status, summary: end.summary || '', endedAt: end.ts,
      durationSec: end.durationMs != null ? end.durationMs / 1000 : previous ? Math.max(0, (Date.parse(end.ts) - Date.parse(previous.ts)) / 1000) : null } : null,
    runsToday: starts.filter(event => event.ts?.slice(0, 10) === context.today).length,
    failedToday: ends.filter(event => event.ts?.slice(0, 10) === context.today && failed(event.status)).length,
  };
  if (fallback) agent.fallback = fallback;
  if (name === 'opus') agent.budget = budgetFor(String(current?.id || latest.id || '').split('-')[1], context.store);
  return agent;
}
function state() {
  const events = eventsNow();
  const now = Date.now(), today = new Date(now).toISOString().slice(0, 10);
  const quota = json(join(ROOT, 'state/quota.json'), {});
  const context = { now, today, quota, store: readStore() };
  const agents = Object.fromEntries(['opus', 'sonnet', 'codex', 'agy'].map(name => [name, agentState(name, events, context)]));
  const ends = events.filter(event => event.type === 'end');
  return {
    now: new Date(now).toISOString(), agents,
    board: json(join(ROOT, 'state/tasks.json'), { milestone: '', tasks: {} }), quota,
    events: events.slice(-150).reverse(),
    active: events.filter(event => event.type === 'start' && event.id && Date.parse(event.ts) > now - 3 * 3600e3
      && !ends.some(end => end.id === event.id)),
    stats: { runs: ends.length, completed: ends.filter(event => event.status === 'completed').length,
      inlineToday: events.filter(event => event.task === 'opus inline edit' && event.ts?.slice(0, 10) === today).length },
    incidents: txt(join(ROOT, 'guardrails/INCIDENTS.md')).split('\n').filter(line => line.startsWith('- 20')).slice(-20).reverse(),
  };
}

/** @typedef {{kind:'thinking'|'message'|'command'|'file'|'log'|'final', text:string, ts?:string, exit?:number}} StreamItem */
const clipped = text => String(text || '').slice(0, 1500);
/** @param {string} source @returns {StreamItem[]} */
export function codexItems(source) {
  return jsonLines(source).flatMap(event => {
    const item = event.item;
    if (!item || !['item.started', 'item.completed'].includes(event.type)) return [];
    const kind = { reasoning: 'thinking', agent_message: 'message', command_execution: 'command', file_change: 'file' }[item.type];
    if (!kind || (event.type === 'item.started' && kind !== 'command')) return [];
    const text = kind === 'command' ? `${item.command || ''}\n${item.aggregated_output || ''}`
      : kind === 'file' ? (item.changes || []).map(change => `${change.kind}: ${change.path}`).join('\n') : item.text;
    return [{ kind, text: clipped(text), ...(event.ts ? { ts: event.ts } : {}),
      ...(item.exit_code != null ? { exit: item.exit_code } : {}) }];
  });
}
function stream(id, after) {
  if (!validId(id)) return null;
  const dir = join(ROOT, 'runs', id);
  const events = eventsNow().filter(event => event.id === id);
  if (!existsSync(dir) && !events.length) return null;
  const result = json(join(dir, 'result.json'), null);
  const end = events.findLast(event => event.type === 'end');
  const done = Boolean(end || (result?.status && result.status !== 'running'));
  const agent = events.find(event => event.agent)?.agent || result?.tool || (existsSync(join(dir, 'events.jsonl')) ? 'codex' : 'agy');
  let items;
  if (agent === 'codex') items = codexItems(txt(join(dir, 'events.jsonl')));
  else if (agent === 'agy') {
    const source = txt(join(dir, 'agy.log'));
    const lines = source.split('\n');
    if (!done && !source.endsWith('\n')) lines.pop();
    items = lines.filter(line => line.trim() && !/^[IWEF]\d{4} /.test(line)).map(line => ({ kind: 'log', text: clipped(line) }));
  } else items = events.filter(event => event.summary || event.task).map(event => ({ kind: 'message', text: clipped(event.summary || event.task), ts: event.ts }));
  if (done) {
    const final = result?.finalMessage || txt(join(dir, 'final.txt')) || end?.summary;
    if (final) items.push({ kind: 'final', text: clipped(final) });
  }
  const page = items.slice(after, after + 200);
  return { id, agent, done, items: page, next: after + page.length };
}
function tail(path, bytes = 12000) {
  if (!existsSync(path)) return '';
  const size = statSync(path).size, start = Math.max(0, size - bytes), buffer = Buffer.alloc(size - start);
  const fd = openSync(path, 'r');
  try { readSync(fd, buffer, 0, buffer.length, start); } finally { closeSync(fd); }
  return buffer.toString('utf8');
}
function run(id) {
  if (!validId(id)) return null;
  const dir = join(ROOT, 'runs', id);
  if (!existsSync(dir)) return null;
  return { id, result: json(join(dir, 'result.json'), null), log: tail(join(dir, 'relay.log')), brief: txt(join(dir, 'brief.txt')).split('\n---\n').pop() };
}

function dashboardServer() {
  return createServer((req, res) => {
  const send = (code, body, type = 'application/json') => {
    res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store' });
    res.end(type === 'application/json' ? JSON.stringify(body) : body);
  };
  try {
    const url = new URL(req.url, 'http://localhost');
    if (req.method !== 'GET') return send(405, { error: 'GET required' });
    if (url.pathname === '/api/ping') return send(200, { ok: true });
    if (url.pathname === '/api/state') return send(200, state());
    if (url.pathname === '/api/stream') {
      const cursor = url.searchParams.get('after') || '0';
      if (!/^\d+$/.test(cursor) || !Number.isSafeInteger(Number(cursor))) return send(400, { error: 'Invalid cursor' });
      const output = stream(url.searchParams.get('id') || '', Number(cursor));
      return output ? send(200, output) : send(404, { error: 'Run not found' });
    }
    if (url.pathname === '/api/run') {
      const output = run(url.searchParams.get('id') || '');
      return output ? send(200, output) : send(404, { error: 'Run not found' });
    }
    const asset = { '/': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'] }[url.pathname];
    if (asset) return send(200, readFileSync(join(import.meta.dirname, asset[0])), `${asset[1]}; charset=utf-8`);
    send(404, { error: 'Not found' });
  } catch (error) { console.error(error); send(500, { error: 'Dashboard read failed' }); }
  });
}
if (resolve(process.argv[1] || '') === import.meta.filename) {
  dashboardServer().listen(PORT, '127.0.0.1', () => console.log(`orchestra dashboard: http://localhost:${PORT}`));
}
