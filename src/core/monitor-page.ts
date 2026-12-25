// Self-contained live and rolling monitor dashboard for Memory Card Sync.
// Contains no server data itself: prompts for MONITOR_TOKEN once, then polls /monitor/api/*.

import relayConfig from '../../config/relay.json';

const games = Object.fromEntries(Object.entries(relayConfig.games).map(([id, game]) => [id, {
  name: game.name,
  color: /^#[0-9a-f]{6}$/i.test(game.color) ? game.color : '#818995',
}]));

export const MONITOR_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>relay-save-now · monitor</title>
<style>
:root { color-scheme: light dark; --ink: #1b1b1f; --muted: #66666f; --line: #dcdcd8; --bg: #f4f4f2; --card: #ffffff; --accent: #097D8A; --ok: #1f8a4c; --warn: #d08a1c; --bad: #c23b3b; }
@media (prefers-color-scheme: dark) { :root { --ink: #ececf0; --muted: #9a9aa6; --line: #2c2c33; --bg: #121214; --card: #1b1b1f; --accent: #22b8c7; --ok: #4cc27f; --warn: #f0b44c; --bad: #ff6b6b; } }
* { box-sizing: border-box; }
[hidden] { display: none !important; }
body { margin: 0; font: 15px/1.45 system-ui, -apple-system, sans-serif; color: var(--ink); background: var(--bg); }
main { max-width: 1040px; margin: 0 auto; padding: 18px 16px 36px; }
header { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; margin-bottom: 18px; }
h1 { font-size: 20px; margin: 0; }
.tools { display: flex; align-items: center; gap: 8px; }
.tools details { position: relative; }
.tools summary { list-style: none; text-align: center; min-width: 36px; }
.tools summary::-webkit-details-marker { display: none; }
.tools-panel { position: absolute; z-index: 3; right: 0; top: calc(100% + 6px); width: min(280px, calc(100vw - 32px)); padding: 12px; border: 1px solid var(--line); border-radius: 10px; background: var(--card); }
.tools-panel form { display: grid; margin: 0 0 10px; }
.tools-panel p { margin: 0 0 10px; }
nav { display: flex; gap: 6px; flex-wrap: wrap; margin-bottom: 14px; }
button, .tools summary { font: inherit; padding: 6px 14px; border-radius: 999px; border: 1px solid var(--line); background: var(--card); color: var(--ink); cursor: pointer; }
button:disabled { opacity: .6; cursor: default; }
nav button[aria-pressed="true"] { background: var(--accent); border-color: var(--accent); color: #fff; }
.cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(160px, 1fr)); gap: 8px; margin-bottom: 14px; }
.card { background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 10px 12px; }
.card b { display: block; font-size: 24px; font-variant-numeric: tabular-nums; }
.card span { color: var(--muted); font-size: 13px; }
.chart-heading { display: flex; justify-content: space-between; gap: 6px 18px; flex-wrap: wrap; align-items: baseline; margin: 18px 0 8px; }
.chart-heading h2 { font-size: 16px; margin: 0; }
.chart-legend { display: flex; flex-wrap: wrap; gap: 6px 14px; font-size: 13px; }
.game-label { display: inline-flex; gap: 6px; align-items: center; }
.swatch { display: inline-block; flex: none; width: 9px; height: 9px; border-radius: 50%; background: var(--game-color); }
.chart { position: relative; display: flex; gap: 3px; height: 144px; background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 8px; margin-bottom: 14px; }
.chart-slot { flex: 1; min-width: 0; display: flex; align-items: flex-end; }
.chart-slot:hover, .chart-slot:focus-visible { background: var(--bg); }
.chart-bar { width: 100%; display: flex; flex-direction: column-reverse; border-radius: 3px 3px 0 0; overflow: hidden; }
.chart-segment { background: var(--game-color); }
.chart-tip { position: absolute; display: none; z-index: 2; bottom: calc(100% + 6px); left: clamp(0px, calc(var(--point) - 125px), max(0px, calc(100% - 250px))); width: min(250px, 100%); padding: 9px 11px; border: 1px solid var(--line); border-radius: 8px; background: var(--card); box-shadow: 0 4px 16px #0003; font-size: 13px; pointer-events: none; }
.chart-slot:hover .chart-tip, .chart-slot:focus-visible .chart-tip { display: block; }
.chart-tip-row { display: flex; justify-content: space-between; gap: 5px 12px; margin-top: 4px; }
table { width: 100%; border-collapse: collapse; background: var(--card); border: 1px solid var(--line); border-radius: 10px; overflow: hidden; margin-bottom: 14px; }
td, th { text-align: left; padding: 6px 10px; border-bottom: 1px solid var(--line); font-size: 14px; }
th { color: var(--muted); font-weight: 600; }
td.n { text-align: right; font-variant-numeric: tabular-nums; }
.muted { color: var(--muted); }
.bad { color: var(--bad); }
.ok { color: var(--ok); }
form { display: flex; gap: 8px; margin: 36px 0; max-width: 460px; }
form input { flex: 1; min-width: 0; font: inherit; padding: 8px 10px; border-radius: 8px; border: 1px solid var(--line); background: var(--card); color: var(--ink); }
</style></head><body><main>
<header>
  <h1>relay-save-now · monitor</h1>
  <div class="tools" id="tools" hidden>
    <button id="refresh-now" type="button">Refresh</button>
    <details id="settings">
      <summary aria-label="Monitor settings" title="Monitor settings">⋯</summary>
      <div class="tools-panel">
        <form id="telegram-test">
          <input id="telegram-text" type="text" aria-label="Optional Telegram test message" placeholder="Optional test message" maxlength="500">
          <button id="telegram-send">Send Telegram test</button>
        </form>
        <p id="telegram-status" role="status" hidden></p>
        <button id="logout" type="button">Forget token</button>
      </div>
    </details>
  </div>
</header>
<form id="login" hidden>
  <input id="token" type="password" aria-label="Monitor token" placeholder="Monitor token" autocomplete="current-password" required>
  <button>Open</button>
</form>
<p id="login-error" class="bad" role="alert" hidden></p>
<div id="app" hidden>
  <nav>
    <button data-tab="live">Live</button>
    <button data-tab="day">Today</button>
    <button data-tab="7d">7 days</button>
    <button data-tab="30d">30 days</button>
    <button data-tab="all">All time</button>
  </nav>
  <section id="view"></section>
  <h2 style="font-size:16px">Recent events</h2>
  <table id="events"></table>
  <p class="muted" id="stamp"></p>
</div>
<script>
const KEY = 'hell2k-monitor-token';
const GAMES = ${JSON.stringify(games).replace(/</g, '\u003c')};
let tab = 'live', timer = null, pending = null, opening = null;
const $ = id => document.getElementById(id);
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const num = n => (n || 0).toLocaleString('en');
const kb = n => n > 1048576 ? (n / 1048576).toFixed(2) + ' MB' : (n / 1024).toFixed(1) + ' kB';
async function api(path, token, signal) {
  const r = await fetch('/monitor/api/' + path, { headers: { Authorization: 'Bearer ' + token }, signal });
  if (!r.ok) throw Object.assign(new Error('HTTP ' + r.status), { status: r.status });
  return r.json();
}
function sendNotification(action, body, token) {
  return fetch('/monitor/api/notifications/' + action, {
    method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}
function announceOpening(token) {
  if (opening || !globalThis.crypto?.randomUUID) return;
  opening = crypto.randomUUID();
  void sendNotification('open', { id: opening }, token).catch(() => undefined);
}
const card = (label, value) => '<div class="card"><b>' + value + '</b><span>' + label + '</span></div>';
const gameName = id => Object.hasOwn(GAMES, id) ? GAMES[id].name : id || 'Unattributed';
const gameColor = id => Object.hasOwn(GAMES, id) ? GAMES[id].color : '#818995';
const gameLabel = id => '<span class="game-label"><i class="swatch" aria-hidden="true" style="--game-color:'
  + gameColor(id) + '"></i>' + esc(gameName(id)) + '</span>';
function renderRelayUsage(usage, period) {
  const rows = usage.map(row => '<tr><td>' + esc(row.apiVersion === 'legacy' ? 'v1 (legacy URL)' : row.apiVersion)
    + '</td><td>' + gameLabel(row.gameId) + '</td><td class="n">' + num(row.requests)
    + '</td><td class="n">' + num(row.bytes) + '</td></tr>').join('');
  return '<table><caption>Relay usage · ' + period + '</caption>'
    + '<tr><th>API version</th><th>Game</th><th>Requests</th><th>Relayed bytes</th></tr>'
    + (rows || '<tr><td colspan="4" class="muted">No relay activity yet</td></tr>') + '</table>';
}
function renderRequestActivity(activity) {
  const operations = { createRoom: 'Create room', joinRoom: 'WebSocket upgrade', historical: 'Relay · previous totals',
    live: 'Monitor · live', summary: 'Monitor · summary', events: 'Monitor · events',
    notification_open: 'Telegram · opening alert', notification_test: 'Telegram · test' };
  const sources = { refresh: 'Manual refresh', navigation: 'Open or change view', poll: 'Auto-refresh',
    other: 'Other API read', manual_test: 'Manual test' };
  const rows = activity.map(row => {
    const [, op, source] = row.operation.split('.');
    return '<tr><td>' + esc(operations[op] || op) + '</td><td>' + esc(sources[source] || '—')
      + '</td><td class="n">' + num(row.requests) + '</td></tr>';
  }).join('');
  return '<table><caption>Request activity · ' + num(activity.reduce((sum, row) => sum + row.requests, 0))
    + ' total</caption><tr><th>Operation</th><th>Trigger</th><th>Requests</th></tr>'
    + (rows || '<tr><td colspan="3" class="muted">No recorded requests</td></tr>') + '</table>';
}
function renderLive(l) {
  return '<div class="cards">'
    + card('rooms open now', num(l.rooms))
    + card('Memory Card rooms', num(l.memoryCardRooms))
    + card('guests connected', num(l.guests))
    + card('direct / relay', num(l.direct) + ' / ' + num(l.relay))
    + card('relay requests today', num(l.requestsToday))
    + '</div>' + renderRelayUsage(l.relayUsage, 'Today (UTC)') + renderRequestActivity(l.requestActivity);
}
function renderChart(s) {
  const ids = [...new Set([...Object.keys(GAMES), ...s.relayUsage.map(row => row.gameId)])];
  const max = Math.max(1, ...s.series.map(bucket => bucket.totals.requests || 0));
  const columns = s.series.map((bucket, index) => {
    const label = new Date(bucket.at).toISOString().slice(0, s.range === 'day' ? 16 : 10).replace('T', ' ') + ' UTC';
    const byGame = new Map(bucket.games.map(game => [game.gameId, game]));
    const items = ids.map(id => byGame.get(id) || { gameId: id, requests: 0, bytes: 0 });
    const segments = items.filter(game => game.requests > 0).map(game => '<i class="chart-segment" style="flex:'
      + game.requests + ';--game-color:' + gameColor(game.gameId) + '"></i>').join('');
    const total = bucket.totals.requests || 0;
    const rows = items.map(game => '<span class="chart-tip-row">' + gameLabel(game.gameId)
      + '<span>' + num(game.requests) + ' req · ' + kb(game.bytes) + '</span></span>').join('');
    const spoken = items.map(game => gameName(game.gameId) + ' ' + game.requests + ' requests, ' + game.bytes + ' bytes').join(', ');
    const point = (index + 0.5) / s.series.length * 100;
    return '<div class="chart-slot" tabindex="0" role="group" style="--point:' + point + '%" aria-label="' + esc(label + ', ' + spoken) + '">'
      + '<div class="chart-bar" aria-hidden="true" style="height:' + Math.min(100, total / max * 100) + '%">' + segments + '</div>'
      + '<span class="chart-tip" aria-hidden="true"><strong>' + label + '</strong>' + rows + '</span></div>';
  }).join('');
  return '<div class="chart-heading"><h2>Relay requests per ' + (s.range === 'day' ? 'hour (UTC)' : 'day (UTC)') + '</h2>'
    + '<div class="chart-legend">' + ids.map(gameLabel).join('') + '</div></div>'
    + '<div class="chart">' + columns + '</div>';
}
function renderSummary(s) {
  const t = s.totals;
  const rows = Object.keys(t).sort().map(k => '<tr><td>' + esc(k) + '</td><td class="n">' + (k === 'bytes' ? kb(t[k]) : num(t[k])) + '</td></tr>').join('');
  return '<div class="cards">'
    + card('rooms opened', num(t.room_open))
    + card('Memory Card rooms', num(t['room_open.memory-card']))
    + card('save transfers', '<span class="ok">' + num(t.mc_transfer) + '</span>')
    + card('guests joined', num(t.guest_join))
    + card('frames relayed', num(t.relayed))
    + card('data relayed', kb(t.bytes || 0))
    + card('relay requests', num(t.requests))
    + card('limits hit', '<span class="' + (t.limit ? 'bad' : '') + '">' + num(t.limit) + '</span>')
    + card('errors', '<span class="' + (t.error ? 'bad' : '') + '">' + num(t.error) + '</span>')
    + '</div>'
    + (s.range === 'all' ? '<p class="muted">Recorded since ' + new Date(s.from).toISOString().slice(0, 10) + ' (UTC)</p>' : renderChart(s))
    + renderRelayUsage(s.relayUsage, { day: 'Today (UTC)', '7d': '7 days', '30d': '30 days', all: 'All time' }[s.range])
    + renderRequestActivity(s.requestActivity)
    + '<table><tr><th>Metric</th><th class="n">Total</th></tr>' + (rows || '<tr><td colspan="2" class="muted">No activity yet</td></tr>') + '</table>';
}
async function refresh(source) {
  const token = localStorage.getItem(KEY);
  if (!token || pending) return;
  const request = new AbortController();
  const range = tab;
  pending = request;
  $('refresh-now').disabled = true;
  try {
    const ev = await api('events?n=60&source=' + source, token, request.signal);
    const statsPath = range === 'live' ? 'live?source=' : 'summary?range=' + range + '&source=';
    const stats = await api(statsPath + source, token, request.signal);
    if (request.signal.aborted) return;
    announceOpening(token);
    $('view').innerHTML = range === 'live' ? renderLive(stats) : renderSummary(stats);
    $('events').innerHTML = '<tr><th>When (UTC)</th><th>Event</th><th>Detail</th></tr>'
      + (ev.length
        ? ev.map(e => '<tr><td>' + new Date(e.at).toISOString().replace('T', ' ').slice(0, 19) + '</td><td>' + esc(e.kind) + '</td><td>' + esc(e.detail || '') + '</td></tr>').join('')
        : '<tr><td colspan="3" class="muted">No recent events</td></tr>');
    $('stamp').textContent = 'Updated ' + new Date().toLocaleTimeString() + (range === 'live' ? ' · auto-refresh every 10s' : '');
  } catch (e) {
    if (request.signal.aborted) return;
    if (e.status === 401) {
      localStorage.removeItem(KEY);
      start('Invalid monitor token');
      return;
    }
    $('stamp').textContent = 'Monitor error: ' + e.message;
  } finally {
    if (pending === request) {
      request.abort();
      pending = null;
      $('refresh-now').disabled = false;
    }
  }
}
function stopRefresh() {
  clearInterval(timer);
  pending?.abort();
  pending = null;
  $('refresh-now').disabled = false;
}
function show(next) {
  stopRefresh();
  tab = next;
  document.querySelectorAll('nav [data-tab]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.tab === tab)));
  refresh('navigation');
  if (tab === 'live') timer = setInterval(() => refresh('poll'), 10000);
}
function start(error = '') {
  const has = !!localStorage.getItem(KEY);
  $('login').hidden = has;
  $('login-error').textContent = error;
  $('login-error').hidden = !error;
  $('app').hidden = !has;
  $('tools').hidden = !has;
  $('settings').open = false;
  if (has) show(tab);
  else { opening = null; stopRefresh(); }
}
$('login').addEventListener('submit', e => {
  e.preventDefault();
  const token = $('token').value.trim();
  if (!token) return;
  $('token').value = '';
  localStorage.setItem(KEY, token);
  start();
});
$('telegram-test').addEventListener('submit', async e => {
  e.preventDefault();
  const token = localStorage.getItem(KEY);
  if (!token) return;
  const button = $('telegram-send');
  const status = $('telegram-status');
  button.disabled = true;
  status.hidden = false;
  status.textContent = 'Sending…';
  try {
    const r = await sendNotification('test', { text: $('telegram-text').value }, token);
    if (r.status === 401 && localStorage.getItem(KEY) === token) {
      localStorage.removeItem(KEY);
      start('Invalid monitor token');
    }
    const messages = { 204: 'Telegram accepted the message.', 404: 'Telegram is unavailable in this runtime.',
      429: 'Too many tests. Try again in a minute.' };
    if (r.status === 503 || r.status === 502) {
      const { error } = await r.json();
      const hints = {
        telegram_bot_token_missing: 'TELEGRAM_BOT_TOKEN is missing from the deployed Worker.',
        telegram_bot_token_format: 'TELEGRAM_BOT_TOKEN must contain the raw BotFather token (digits:token).',
        telegram_chat_id_missing: 'TELEGRAM_CHAT_ID is missing from the deployed Worker.',
        telegram_chat_id_format: 'TELEGRAM_CHAT_ID must be a numeric chat ID or a public @username.',
        telegram_token_rejected: 'Telegram rejected the token used by this Worker.',
        telegram_chat_unreachable: 'Telegram could not reach this chat. Check the chat ID and send /start to this bot.',
        telegram_upstream_rate_limit: 'Telegram is rate-limiting this bot. Try again later.',
        telegram_timeout: 'The Worker timed out waiting for Telegram.',
        telegram_invalid_response: 'The Worker received an unexpected response from the Telegram endpoint.',
        telegram_unreachable: 'The Worker could not connect to Telegram.'
      };
      status.textContent = Object.hasOwn(hints, error) ? hints[error] : 'Telegram delivery failed.';
      return;
    }
    status.textContent = messages[r.status] || 'Telegram delivery failed.';
  } catch {
    status.textContent = 'Telegram delivery failed.';
  } finally {
    button.disabled = false;
  }
});
$('logout').addEventListener('click', () => { localStorage.removeItem(KEY); start(); });
$('refresh-now').addEventListener('click', () => refresh('refresh'));
document.querySelectorAll('nav [data-tab]').forEach(b => b.addEventListener('click', () => show(b.dataset.tab)));
start();
</script></main></body></html>`;
