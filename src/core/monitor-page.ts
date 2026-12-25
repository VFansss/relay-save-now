// Self-contained live and rolling monitor dashboard for Memory Card Sync.
// Contains no server data itself: prompts for MONITOR_TOKEN once, then polls /monitor/api/*.

export const MONITOR_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>relay-save-now · monitor</title>
<style>
:root { color-scheme: light dark; --ink: #1b1b1f; --muted: #66666f; --line: #dcdcd8; --bg: #f4f4f2; --card: #ffffff; --accent: #097D8A; --ok: #1f8a4c; --warn: #d08a1c; --bad: #c23b3b; }
@media (prefers-color-scheme: dark) { :root { --ink: #ececf0; --muted: #9a9aa6; --line: #2c2c33; --bg: #121214; --card: #1b1b1f; --accent: #22b8c7; --ok: #4cc27f; --warn: #f0b44c; --bad: #ff6b6b; } }
* { box-sizing: border-box; }
body { margin: 0; font: 15px/1.45 system-ui, -apple-system, sans-serif; color: var(--ink); background: var(--bg); }
main { max-width: 1040px; margin: 0 auto; padding: 18px 16px 36px; }
header { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; flex-wrap: wrap; margin-bottom: 12px; }
h1 { font-size: 20px; margin: 0; }
.badge { font-size: 12px; padding: 2px 8px; border-radius: 999px; border: 1px solid var(--line); color: var(--muted); }
nav { display: flex; gap: 6px; flex-wrap: wrap; margin-bottom: 14px; }
nav button, form button { font: inherit; padding: 6px 14px; border-radius: 999px; border: 1px solid var(--line); background: var(--card); color: var(--ink); cursor: pointer; }
nav button[aria-selected="true"] { background: var(--accent); border-color: var(--accent); color: #fff; }
.cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(160px, 1fr)); gap: 8px; margin-bottom: 14px; }
.card { background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 10px 12px; }
.card b { display: block; font-size: 24px; font-variant-numeric: tabular-nums; }
.card span { color: var(--muted); font-size: 13px; }
.meter { height: 10px; border-radius: 5px; background: var(--line); overflow: hidden; margin-top: 6px; }
.meter i { display: block; height: 100%; background: var(--ok); }
.chart { display: flex; align-items: flex-end; gap: 2px; height: 120px; background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 8px; margin-bottom: 14px; }
.chart i { flex: 1; background: var(--accent); border-radius: 3px 3px 0 0; min-height: 2px; }
table { width: 100%; border-collapse: collapse; background: var(--card); border: 1px solid var(--line); border-radius: 10px; overflow: hidden; margin-bottom: 14px; }
td, th { text-align: left; padding: 6px 10px; border-bottom: 1px solid var(--line); font-size: 14px; }
th { color: var(--muted); font-weight: 600; }
td.n { text-align: right; font-variant-numeric: tabular-nums; }
.muted { color: var(--muted); }
.bad { color: var(--bad); }
.ok { color: var(--ok); }
form { display: flex; gap: 8px; margin: 36px 0; max-width: 460px; }
form input { flex: 1; font: inherit; padding: 8px 10px; border-radius: 8px; border: 1px solid var(--line); background: var(--card); color: var(--ink); }
</style></head><body><main>
<header>
  <h1>relay-save-now · monitor</h1>
  <span class="badge">Memory Card Sync</span>
</header>
<form id="login" hidden>
  <input id="token" type="password" placeholder="Monitor token" autocomplete="current-password">
  <button>Open</button>
</form>
<div id="app" hidden>
  <nav>
    <button data-tab="live">Live</button>
    <button data-tab="day">Today</button>
    <button data-tab="7d">7 days</button>
    <button data-tab="30d">30 days</button>
    <button id="refresh-now">Refresh</button>
    <button id="logout">Forget token</button>
  </nav>
  <section id="view"></section>
  <h2 style="font-size:16px">Recent events</h2>
  <table id="events"></table>
  <p class="muted" id="stamp"></p>
</div>
<script>
const KEY = 'hell2k-monitor-token';
let tab = 'live', timer = null;
const $ = id => document.getElementById(id);
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const num = n => (n || 0).toLocaleString('en');
const kb = n => n > 1048576 ? (n / 1048576).toFixed(2) + ' MB' : (n / 1024).toFixed(1) + ' kB';
async function api(path) {
  const r = await fetch('/monitor/api/' + path, { headers: { Authorization: 'Bearer ' + localStorage.getItem(KEY) } });
  if (r.status === 401) { localStorage.removeItem(KEY); start(); throw new Error('Unauthorized token'); }
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}
const card = (label, value, extra = '') => '<div class="card"><b>' + value + '</b><span>' + label + '</span>' + extra + '</div>';
function meter(used, soft, limit) {
  const p = Math.min(100, (used / Math.max(1, limit)) * 100);
  const color = used >= soft ? 'var(--bad)' : p > 50 ? 'var(--warn)' : 'var(--ok)';
  return '<div class="meter"><i style="width:' + p.toFixed(1) + '%;background:' + color + '"></i></div>';
}
function renderRelayUsage(usage, period) {
  const rows = usage.map(row => '<tr><td>' + esc(row.apiVersion === 'legacy' ? 'v1 (legacy URL)' : row.apiVersion)
    + '</td><td>' + esc(row.gameId || 'Unattributed') + '</td><td class="n">' + num(row.requests)
    + '</td><td class="n">' + num(row.bytes) + '</td></tr>').join('');
  return '<table><caption>Relay usage · ' + period + '</caption>'
    + '<tr><th>API version</th><th>Game</th><th>Requests</th><th>Relayed bytes</th></tr>'
    + (rows || '<tr><td colspan="4" class="muted">No relay activity yet</td></tr>') + '</table>';
}
function renderLive(l) {
  const pct = Math.round((l.requestsToday / Math.max(1, l.providerLimit)) * 100);
  return '<div class="cards">'
    + card('rooms open now', num(l.rooms))
    + card('Memory Card rooms', num(l.memoryCardRooms))
    + card('guests connected', num(l.guests))
    + card('direct / relay', num(l.direct) + ' / ' + num(l.relay))
    + card('requests today · ' + pct + '% of ' + num(l.providerLimit) + ' (soft cap ' + num(l.softLimit) + ')', num(l.requestsToday), meter(l.requestsToday, l.softLimit, l.providerLimit))
    + '</div>' + renderRelayUsage(l.relayUsage, 'Today (UTC)');
}
function renderSummary(s) {
  const t = s.totals;
  const rows = Object.keys(t).sort().map(k => '<tr><td>' + esc(k) + '</td><td class="n">' + (k === 'bytes' ? kb(t[k]) : num(t[k])) + '</td></tr>').join('');
  const max = Math.max(1, ...s.series.map(b => b.totals.requests || 0));
  const bars = s.series.map(b => {
    const label = new Date(b.at).toISOString().slice(0, s.range === 'day' ? 16 : 10).replace('T', ' ');
    const h = Math.max(2, ((b.totals.requests || 0) / max) * 100);
    return '<i title="' + label + ' · ' + num(b.totals.requests) + ' req · ' + kb(b.totals.bytes || 0) + '" style="height:' + h.toFixed(1) + '%"></i>';
  }).join('');
  return '<div class="cards">'
    + card('rooms opened', num(t.room_open))
    + card('Memory Card rooms', num(t['room_open.memory-card']))
    + card('save transfers', '<span class="ok">' + num(t.mc_transfer) + '</span>')
    + card('guests joined', num(t.guest_join))
    + card('frames relayed', num(t.relayed))
    + card('data relayed', kb(t.bytes || 0))
    + card('requests', num(t.requests))
    + card('limits hit', '<span class="' + (t.limit ? 'bad' : '') + '">' + num(t.limit) + '</span>')
    + card('errors', '<span class="' + (t.error ? 'bad' : '') + '">' + num(t.error) + '</span>')
    + '</div>'
    + '<p class="muted">Requests per ' + (s.range === 'day' ? 'hour (UTC)' : 'day (UTC)') + '</p>'
    + '<div class="chart">' + bars + '</div>'
    + renderRelayUsage(s.relayUsage, { day: 'Today (UTC)', '7d': '7 days', '30d': '30 days' }[s.range])
    + '<table><tr><th>Metric</th><th class="n">Total</th></tr>' + (rows || '<tr><td colspan="2" class="muted">No activity yet</td></tr>') + '</table>';
}
async function refresh() {
  try {
    const view = tab === 'live' ? renderLive(await api('live')) : renderSummary(await api('summary?range=' + tab));
    $('view').innerHTML = view;
    const ev = await api('events?n=60');
    $('events').innerHTML = '<tr><th>When (UTC)</th><th>Event</th><th>Detail</th></tr>'
      + (ev.length
        ? ev.map(e => '<tr><td>' + new Date(e.at).toISOString().replace('T', ' ').slice(0, 19) + '</td><td>' + esc(e.kind) + '</td><td>' + esc(e.detail || '') + '</td></tr>').join('')
        : '<tr><td colspan="3" class="muted">No recent events</td></tr>');
    $('stamp').textContent = 'Updated ' + new Date().toLocaleTimeString() + (tab === 'live' ? ' · auto-refresh every 10s' : '');
  } catch (e) {
    $('stamp').textContent = 'Monitor error: ' + e.message;
  }
}
function show(next) {
  tab = next;
  document.querySelectorAll('nav [data-tab]').forEach(b => b.setAttribute('aria-selected', String(b.dataset.tab === tab)));
  clearInterval(timer);
  refresh();
  if (tab === 'live') timer = setInterval(refresh, 10000);
}
function start() {
  const has = !!localStorage.getItem(KEY);
  $('login').hidden = has;
  $('app').hidden = !has;
  if (has) show(tab);
  else clearInterval(timer);
}
$('login').addEventListener('submit', e => { e.preventDefault(); const v = $('token').value.trim(); if (v) { localStorage.setItem(KEY, v); start(); } });
$('logout').addEventListener('click', () => { localStorage.removeItem(KEY); start(); });
$('refresh-now').addEventListener('click', () => refresh());
document.querySelectorAll('nav [data-tab]').forEach(b => b.addEventListener('click', () => show(b.dataset.tab)));
start();
</script></main></body></html>`;
