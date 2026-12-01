'use strict';
const $ = id => document.getElementById(id);
const names = { opus: 'Opus', sonnet: 'Sonnet', codex: 'Codex', agy: 'agy' };
const caches = new Map();
const runs = new Map();
const signatures = new WeakMap();
let snapshot, selected, stateBusy = false, streamBusy = false;
const escapeHtml = text => String(text ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
const timeOf = stamp => stamp ? new Date(stamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : 'Unknown time';
const secondsSince = stamp => Math.max(0, Math.floor((Date.now() - Date.parse(stamp)) / 1000));
function duration(seconds) {
  if (!Number.isFinite(seconds)) return 'Unknown';
  return seconds < 60 ? `${seconds}s` : seconds < 3600 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s` : `${Math.floor(seconds / 3600)}h ${Math.floor(seconds % 3600 / 60)}m`;
}
function patch(element, html) {
  if (signatures.get(element) === html) return;
  element.innerHTML = html;
  signatures.set(element, html);
}
function connection(online, error) {
  $('connection-dot').classList.toggle('online', online);
  $('connection-text').textContent = online ? 'Connected' : 'Reconnecting';
  $('connection-text').title = error || '';
}
async function api(path) {
  const response = await fetch(path, { signal: AbortSignal.timeout(8000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}
function runStatus(agent) {
  if (agent.currentRun) return 'running';
  if (!agent.lastRun) return 'idle';
  return ['completed', 'done', 'superseded'].includes(agent.lastRun.status) ? 'done' : 'failed';
}
function budgetMarkup(budget) {
  if (!budget) return '<span>Context unavailable</span>';
  const verdict = budget.verdict === 'ok' ? '' : budget.verdict === 'warn' ? 'warn' : 'critical';
  const percent = Math.max(0, Math.min(100, Number(budget.percent) || 0));
  return `<div class="budget-label"><span>${Math.round(budget.tokens / 1000)}k / ${budget.window >= 1000000 ? `${budget.window / 1000000}M` : `${Math.round(budget.window / 1000)}k`}</span><span>${budget.turnUsd == null ? 'Cost unavailable' : `$${Number(budget.turnUsd).toFixed(2)}/turn`}</span></div><div class="bar ${verdict}" role="meter" aria-label="Context usage" aria-valuenow="${percent}" aria-valuemin="0" aria-valuemax="100"><span style="width:${percent}%"></span></div>`;
}
/** @param {string} name @returns {string} Decorative sprite markup. */
function spriteMarkup(name) {
  if (name === 'opus') return '<span class="disc-sprite" aria-hidden="true"></span>';
  return `<svg class="ghost-sprite" viewBox="0 0 14 14" aria-hidden="true"><path fill="var(--${name})" d="M1 13V6.5a6 6 0 0 1 12 0V13l-2-1.6L9 13l-2-1.6L5 13l-2-1.6z"/><ellipse cx="4.6" cy="6.3" rx="1.7" ry="2" fill="#fff"/><ellipse cx="9.4" cy="6.3" rx="1.7" ry="2" fill="#fff"/><circle cx="5.3" cy="6.6" r=".95" fill="#2121ff"/><circle cx="10.1" cy="6.6" r=".95" fill="#2121ff"/></svg>`;
}
function cardMarkup(name, agent) {
  const status = runStatus(agent), run = agent.currentRun || agent.lastRun;
  const label = { running: 'Running', idle: 'Idle', done: 'Done', failed: 'Failed' }[status];
  const effort = name === 'opus' && (!agent.effort || agent.effort === 'unknown') ? '—' : agent.effort;
  let extra = '';
  if (name === 'opus') extra = budgetMarkup(agent.budget);
  if (name === 'agy') extra = agent.fallback.active ? `Flash fallback until ${timeOf(agent.fallback.until)}` : 'Argon (default)';
  return `<div class="card-head"><div class="agent-name"><span class="portrait">${spriteMarkup(name)}</span><h2>${names[name]}</h2></div><span class="pill ${status}">${label}</span></div>
    <div class="corridor" data-motion="${agent.currentRun ? 'running' : 'resting'}" aria-hidden="true"><div class="dots"></div><div class="eaten"></div><div class="runner">${spriteMarkup(name)}</div></div>
    <div class="metadata"><div><label>MODEL</label><span>${escapeHtml(agent.model)}</span></div><div><label>EFFORT</label><span>${escapeHtml(effort)}</span></div></div>
    <div>${run ? `<button class="task-link" data-run="${escapeHtml(run.id)}">${escapeHtml(run.task || run.id)}</button><div class="run-meta"><span>${escapeHtml(run.tid)}</span><span data-time="${escapeHtml(agent.currentRun ? run.startedAt : run.endedAt)}" data-running="${!!agent.currentRun}"></span>${!agent.currentRun && run.durationSec != null ? `<span>${duration(Math.round(run.durationSec))} total</span>` : ''}</div>${run.cd ? `<p class="summary" title="${escapeHtml(run.cd)}">${escapeHtml(run.cd)}</p>` : ''}${run.summary ? `<p class="summary">${escapeHtml(run.summary)}</p>` : ''}` : '<p class="muted">No runs recorded</p>'}</div>
    <div class="extra">${extra}</div>`;
}
function renderAgents(agents) {
  for (const [name, agent] of Object.entries(agents)) {
    let card = $(`agent-${name}`);
    if (!card) { card = document.createElement('article'); card.id = `agent-${name}`; card.className = 'card'; $('agents').append(card); }
    patch(card, cardMarkup(name, agent));
  }
}
function rememberRuns(state) {
  for (const [agent, monitor] of Object.entries(state.agents)) {
    for (const run of [monitor.lastRun, monitor.currentRun].filter(Boolean)) runs.set(run.id, { ...run, agent });
  }
  for (const event of state.events) if (event.id) runs.set(event.id, { ...runs.get(event.id), ...event });
  for (const run of state.active) runs.set(run.id, { ...runs.get(run.id), ...run });
}
function renderTabs() {
  if (!snapshot) return;
  const current = snapshot.active;
  const candidates = current.length ? current : Object.entries(snapshot.agents).flatMap(([agent, monitor]) => monitor.lastRun ? [{ ...monitor.lastRun, agent }] : []);
  const ids = new Set(candidates.map(run => run.id));
  if (selected) ids.add(selected);
  patch($('tabs'), [...ids].map(id => {
    const run = runs.get(id) || {};
    return `<button class="tab" role="tab" aria-controls="console" aria-selected="${id === selected}" data-run="${escapeHtml(id)}">${escapeHtml(names[run.agent] || run.agent || 'Run')}${run.tid ? ` · ${escapeHtml(run.tid)}` : ''}</button>`;
  }).join(''));
}
function renderBoard(board) {
  const tasks = Object.entries(board.tasks || {}).sort(([, left], [, right]) =>
    (Date.parse(right.updated) || 0) - (Date.parse(left.updated) || 0));
  $('task-count').textContent = String(tasks.length);
  const groups = new Map();
  for (const [id, task] of tasks) {
    const status = task.status || 'pending';
    if (!groups.has(status)) groups.set(status, []);
    groups.get(status).push({ ...task, id });
  }
  patch($('board'), [...groups].map(([status, group]) => `<section class="task-group"><h3>${escapeHtml(status)} · ${group.length}</h3>${group.map(task => `<${task.run ? 'button' : 'div'} class="task" ${task.run ? `data-run="${escapeHtml(task.run)}"` : ''}><span class="task-id">${escapeHtml(task.id)}</span>${escapeHtml(task.title)}<small>${escapeHtml(task.owner || '')}${task.note ? ` · ${escapeHtml(task.note)}` : ''}</small></${task.run ? 'button' : 'div'}>`).join('')}</section>`).join('') || '<p class="empty">No tasks recorded.</p>');
}
function renderActivity(events) {
  patch($('activity'), events.slice(0, 40).map(event => `<${event.id ? 'button' : 'div'} class="event" ${event.id ? `data-run="${escapeHtml(event.id)}"` : ''}><time>${timeOf(event.ts)}</time> · ${escapeHtml(names[event.agent] || event.agent || '')} · ${escapeHtml(event.type)}${event.status ? ` / ${escapeHtml(event.status)}` : ''}<small>${escapeHtml(event.summary || event.task || event.id || '')}</small></${event.id ? 'button' : 'div'}>`).join('') || '<p class="empty">No activity recorded.</p>');
}
function renderState(state) {
  snapshot = state;
  rememberRuns(state);
  $('milestone').textContent = state.board.milestone || '';
  const agents = Object.values(state.agents);
  patch($('stats'), `<span><strong>${state.active.length}</strong>running</span><span><strong>${agents.reduce((sum, agent) => sum + agent.runsToday, 0)}</strong>runs today</span><span><strong>${agents.reduce((sum, agent) => sum + agent.failedToday, 0)}</strong>failed today</span><span class="${state.stats.inlineToday > 0 ? 'danger' : ''}"><strong>${state.stats.inlineToday}</strong>Opus inline edits today</span>`);
  renderAgents(state.agents);
  renderBoard(state.board);
  renderActivity(state.events);
  $('incident-count').textContent = `(${state.incidents.length})`;
  patch($('incidents'), state.incidents.map(line => `<p>${escapeHtml(line.replace(/^- /, ''))}</p>`).join('') || '<p class="empty">No incidents recorded.</p>');
  if (!selected) {
    const run = state.active.at(-1) || state.events.find(event => event.id);
    if (run) openRun(run.id);
  }
  renderTabs();
  updateTimers();
}
function updateTimers() {
  $('clock').textContent = new Date().toLocaleTimeString();
  document.querySelectorAll('[data-time]').forEach(element => {
    element.textContent = `${duration(secondsSince(element.dataset.time))}${element.dataset.running === 'true' ? ' elapsed' : ' ago'}`;
  });
}
function cacheFor(id) {
  if (!caches.has(id)) caches.set(id, { next: 0, entries: [], follow: true, scroll: 0, loaded: false });
  return caches.get(id);
}
function openRun(id) {
  if (selected === id) return;
  if (selected) cacheFor(selected).scroll = $('console').scrollTop;
  selected = id;
  const cache = cacheFor(id), consolePanel = $('console');
  consolePanel.replaceChildren(...cache.entries);
  consolePanel.scrollTop = cache.follow ? consolePanel.scrollHeight : cache.scroll;
  const run = runs.get(id);
  $('run-info').textContent = [id, run?.task, run?.cd].filter(Boolean).join(' · ');
  renderTabs();
  streamLabels(cache);
  pollStream();
}
function entryNode(entry) {
  const node = document.createElement(entry.kind === 'command' ? 'details' : 'div');
  node.className = `stream-entry ${entry.kind}`;
  if (entry.kind === 'command') {
    node.classList.add('command');
    const split = entry.text.indexOf('\n');
    const command = split === -1 ? entry.text : entry.text.slice(0, split);
    const output = split === -1 ? '' : entry.text.slice(split + 1);
    const summary = document.createElement('summary'); summary.textContent = `$ ${command}`;
    if (entry.exit != null) {
      const badge = document.createElement('span'); badge.className = `exit ${entry.exit ? 'error' : ''}`;
      badge.textContent = `exit ${entry.exit}`; summary.append(badge);
    }
    const pre = document.createElement('pre'); pre.textContent = output || (entry.exit == null ? 'Command started…' : 'No output');
    node.append(summary, pre);
  } else node.textContent = entry.text;
  return node;
}
function streamLabels(cache) {
  $('stream-count').textContent = `${cache.entries.length} entries`;
  $('follow').textContent = cache.follow ? 'Following output' : 'Resume auto-scroll';
  $('stream-state').textContent = cache.error || (cache.loaded ? cache.done ? 'Run finished' : 'Streaming' : 'Loading…');
}
async function pollStream() {
  if (!selected || streamBusy) return;
  streamBusy = true;
  const id = selected, cache = cacheFor(id);
  try {
    const stream = await api(`/api/stream?id=${encodeURIComponent(id)}&after=${cache.next}`);
    const nodes = stream.items.map(entryNode);
    cache.entries.push(...nodes); cache.next = stream.next; cache.done = stream.done; cache.loaded = true; cache.error = '';
    if (selected === id) {
      $('console').append(...nodes);
      if (cache.follow) $('console').scrollTop = $('console').scrollHeight;
    }
  } catch (error) { cache.error = `Output unavailable · ${error.message}`; }
  finally { streamBusy = false; if (selected === id) streamLabels(cache); }
}
async function pollState() {
  if (stateBusy) return;
  stateBusy = true;
  try { renderState(await api('/api/state')); connection(true); }
  catch (error) { connection(false, error.message); }
  finally { stateBusy = false; }
}
document.addEventListener('click', event => {
  const target = event.target.closest('[data-run]');
  if (target) openRun(target.dataset.run);
});
$('console').addEventListener('scroll', () => {
  if (!selected) return;
  const panel = $('console'), cache = cacheFor(selected);
  cache.follow = panel.scrollHeight - panel.scrollTop - panel.clientHeight < 40;
  cache.scroll = panel.scrollTop;
  streamLabels(cache);
});
$('follow').addEventListener('click', () => {
  if (!selected) return;
  const cache = cacheFor(selected); cache.follow = true;
  $('console').scrollTop = $('console').scrollHeight;
  streamLabels(cache);
});
$('incident-icon').innerHTML = spriteMarkup('bad');
updateTimers();
pollState();
setInterval(updateTimers, 1000);
setInterval(pollState, 2000);
setInterval(pollStream, 1500);
