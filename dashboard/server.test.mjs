import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { agentState, agyFallback, codexItems } from './server.mjs';

function dashboardView() {
  const elements = new Map();
  const document = {
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, { textContent: '', innerHTML: '', addEventListener() {} });
      return elements.get(id);
    },
    addEventListener() {}, querySelectorAll() { return []; },
  };
  const context = createContext({ document, setInterval() {}, fetch: () => new Promise(() => {}), AbortSignal });
  runInContext(readFileSync(new URL('./app.js', import.meta.url), 'utf8'), context);
  return { context, elements };
}

test('Opus card displays recorded effort and a dash for absent effort', () => {
  const { context } = dashboardView();
  for (const [effort, expected] of [['medium', 'medium'], ['unknown', '—'], [undefined, '—']]) {
    context.monitor = { model: 'opus-5.5', effort, currentRun: null, lastRun: null };
    const html = runInContext("cardMarkup('opus', monitor)", context);
    assert.ok(html.includes(`<label>EFFORT</label><span>${expected}</span>`), `effort ${effort}`);
  }
});

test('agent corridor moves only during a current run and keeps task text escaped', () => {
  const { context } = dashboardView();
  for (const agent of ['opus', 'sonnet', 'codex', 'agy']) {
    for (const status of ['running', 'idle', 'completed', 'failed']) {
      context.agentName = agent;
      context.monitor = {
        model: 'test-model', effort: 'high', fallback: { active: false },
        currentRun: status === 'running' ? { id: 'run-1', task: '<script>test</script>', startedAt: '2026-10-18T01:00:00Z' } : null,
        lastRun: ['completed', 'failed'].includes(status) ? { id: 'run-1', task: '<script>test</script>', status } : null,
      };
      const html = runInContext('cardMarkup(agentName, monitor)', context);
      assert.ok(html.includes(`data-motion="${status === 'running' ? 'running' : 'resting'}"`), `${agent}: ${status}`);
      assert.ok(html.includes('aria-hidden="true"'));
      assert.ok(html.includes('test-model'));
      assert.ok(html.includes('<label>EFFORT</label><span>high</span>'));
      assert.ok(!html.includes('<script>'));
      if (status !== 'idle') assert.ok(html.includes('&lt;script&gt;test&lt;/script&gt;'));
    }
  }
});

test('task groups put newest updates first and retain tasks without timestamps', () => {
  const { context, elements } = dashboardView();
  context.board = { tasks: {
    old: { title: 'Older task', status: 'running', updated: '2026-10-18T01:00:00Z' },
    undated: { title: 'Undated task', status: 'running' },
    latest: { title: 'Newest task', status: 'running', updated: '2026-10-18T02:00:00Z' },
  } };
  runInContext('renderBoard(board)', context);
  const html = elements.get('board').innerHTML;
  assert.ok(html.indexOf('Newest task') < html.indexOf('Older task'));
  assert.ok(html.indexOf('Older task') < html.indexOf('Undated task'));
});

const base = 'http://127.0.0.1:4799';
let server;
before(async () => {
  server = spawn(process.execPath, ['dashboard/server.mjs'], {
    env: { ...process.env, ORCH_PORT: '4799' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  await Promise.race([once(server.stdout, 'data'), once(server, 'exit').then(() => { throw new Error('Server exited'); })]);
});
after(async () => { if (server && server.exitCode === null) { server.kill(); await once(server, 'exit'); } });

test('state exposes explicit model, effort and fallback for all four agents', async () => {
  const snapshot = await (await fetch(`${base}/api/state`)).json();
  for (const name of ['opus', 'sonnet', 'codex', 'agy']) {
    assert.ok(snapshot.agents?.[name], `missing ${name}`);
    assert.equal(typeof snapshot.agents[name].model, 'string');
    assert.equal(typeof snapshot.agents[name].effort, 'string');
  }
  // Recorded codex effort only exists when local run history has a codex run (fresh clones have none).
  if (events.some(event => event.agent === 'codex' && event.effort)) assert.equal(snapshot.agents.codex.effort, 'medium');
  assert.equal(typeof snapshot.agents.agy.fallback.active, 'boolean');
  assert.equal(Object.hasOwn(snapshot, 'hand' + 'off'), false);
});

// These stream tests replay real local runs (state/ + runs/ are per-user and git-ignored).
// A fresh clone has none, so each test skips unless a completed run of that agent exists locally.
let events = [];
try {
  events = readFileSync(new URL('../state/events.jsonl', import.meta.url), 'utf8')
    .trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
} catch { /* fresh clone: no local run history */ }
for (const agent of ['codex', 'agy']) {
  const run = events.find(event => event.type === 'end' && event.agent === agent && event.status === 'completed'
    && existsSync(new URL(`../runs/${event.id}`, import.meta.url)));
  test(`${agent} stream parses completed real run and cursor does not repeat items`, { skip: run ? false : `no completed local ${agent} run` }, async () => {
    const response = await fetch(`${base}/api/stream?id=${run.id}`);
    assert.equal(response.status, 200);
    const stream = await response.json();
    assert.equal(stream.agent, agent);
    assert.equal(stream.done, true);
    assert.ok(stream.items.length > 0);
    assert.ok(stream.items.length <= 200);
    assert.ok(stream.items.every(item => item.text.length <= 1500));
    if (agent === 'codex') assert.ok(stream.items.some(item => item.kind === 'command'));
    else assert.ok(stream.items.some(item => item.kind === 'final'));
    const next = await (await fetch(`${base}/api/stream?id=${run.id}&after=${stream.next}`)).json();
    if (stream.items.length < 200) assert.deepEqual(next.items, []);
    assert.ok(next.next >= stream.next);
  });
}

test('stream rejects traversal and invalid cursors without exposing files', async () => {
  for (const query of ['id=..%2Fstate', 'id=missing-run', 'id=test&after=-1', 'id=test&after=abc']) {
    const response = await fetch(`${base}/api/stream?${query}`);
    assert.ok(response.status >= 400, query);
    assert.equal(typeof (await response.json()).error, 'string');
  }
});

test('Codex preserves reasoning, output, failed exit and file changes across a partial write', () => {
  const source = [
    { type: 'item.completed', item: { type: 'reasoning', text: 'Inspect the error path' } },
    { type: 'item.completed', item: { type: 'agent_message', text: 'x'.repeat(1600) } },
    { type: 'item.completed', item: { type: 'command_execution', command: 'node check.mjs', aggregated_output: 'Invalid input', exit_code: 1 } },
    { type: 'item.completed', item: { type: 'file_change', changes: [{ kind: 'update', path: 'src/check.mjs' }] } },
  ].map(event => JSON.stringify(event)).join('\n') + '\n{"type":"item.';
  const parsed = codexItems(source);
  assert.deepEqual(parsed.map(item => item.kind), ['thinking', 'message', 'command', 'file']);
  assert.equal(parsed[0].text, 'Inspect the error path');
  assert.equal(parsed[1].text.length, 1500);
  assert.equal(parsed[2].text, 'node check.mjs\nInvalid input');
  assert.equal(parsed[2].exit, 1);
  assert.equal(parsed[3].text, 'update: src/check.mjs');
});

test('agent model suffix supplies effort and terminal events retain start metadata', () => {
  const events = [
    { type: 'start', agent: 'agy', id: 'test-agy-1', ts: '2026-10-18T01:00:00Z', model: 'gemini-4-neon-medium', task: 'Check inputs', tid: 'T1' },
    { type: 'end', agent: 'agy', id: 'test-agy-1', ts: '2026-10-18T01:01:30Z', status: 'failed', summary: 'Invalid input' },
    { type: 'start', agent: 'agy', id: 'test-agy-2', ts: '2026-10-18T01:02:00Z', model: 'gemini-4-hydrogen-high', task: 'Retry' },
  ];
  const monitor = agentState('agy', events, { now: Date.parse('2026-10-18T01:03:00Z'), today: '2026-10-18', quota: {} });
  assert.equal(monitor.effort, 'high');
  assert.equal(monitor.status, 'running');
  assert.equal(monitor.currentRun.id, 'test-agy-2');
  assert.equal(monitor.lastRun.task, 'Check inputs');
  assert.equal(monitor.lastRun.tid, 'T1');
  assert.equal(monitor.lastRun.durationSec, 90);
  assert.equal(monitor.runsToday, 2);
  assert.equal(monitor.failedToday, 1);
  events[2].effort = 'low';
  assert.equal(agentState('agy', events, { now: Date.parse('2026-10-18T05:00:00Z'), today: '2026-10-18', quota: {} }).status, 'idle');
  assert.equal(agentState('agy', events, { now: Date.parse('2026-10-18T01:03:00Z'), today: '2026-10-18', quota: {} }).effort, 'low');
});

test('agy cooldown expires exactly at its deadline and supports explicit fallback metadata', () => {
  const now = Date.parse('2026-10-18T06:00:00Z');
  assert.equal(agyFallback({ agyFallbackAt: '2026-10-18T01:00:00Z' }, now - 1).active, true);
  assert.equal(agyFallback({ agyFallbackAt: '2026-10-18T01:00:00Z' }, now).active, false);
  assert.equal(agyFallback({}, now).active, false);
  assert.deepEqual(agyFallback({ model: 'gemini-4-hydrogen-high', until: '2026-10-18T07:00:00Z' }, now), {
    active: true, model: 'gemini-4-hydrogen-high', until: '2026-10-18T07:00:00Z',
  });
});
