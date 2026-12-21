const escape = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The chat page `up` serves at `/`: pick a service, talk to it, and watch every service's state and spend. */
export function chatPage(project: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="icon" href="data:,">
<title>${escape(project)} · crew-compose</title>
<style>
:root { --bg: #f7f7f5; --panel: #fff; --ink: #1d1d1b; --muted: #6b6b66; --line: #e3e2dd; --accent: #2f6fde; --you: #e8f0fd; --ok: #2e9d5b; --bad: #c8463d; --wait: #c99a1b; }
@media (prefers-color-scheme: dark) { :root { --bg: #151514; --panel: #1e1e1c; --ink: #ecebe6; --muted: #9a9993; --line: #33332f; --accent: #7aa7ff; --you: #24324a; } }
* { box-sizing: border-box; }
body { margin: 0; font: 15px/1.45 system-ui, sans-serif; background: var(--bg); color: var(--ink); display: grid; grid-template-columns: 260px 1fr; height: 100vh; }
aside { border-right: 1px solid var(--line); background: var(--panel); padding: 16px; overflow: auto; }
h1 { font-size: 15px; margin: 0 0 4px; }
.sub { color: var(--muted); font-size: 12px; margin-bottom: 16px; }
button.svc { display: block; width: 100%; text-align: left; border: 1px solid transparent; background: none; color: inherit; padding: 8px 10px; border-radius: 8px; cursor: pointer; font: inherit; }
button.svc:hover { background: var(--bg); }
button.svc[aria-current="true"] { border-color: var(--accent); }
.name { font-weight: 600; }
.meta { color: var(--muted); font-size: 12px; }
.dot { display: inline-block; width: 8px; height: 8px; border-radius: 50%; margin-right: 6px; background: var(--wait); }
.dot.running { background: var(--ok); } .dot.exited, .dot.stopped { background: var(--bad); }
main { display: grid; grid-template-rows: auto minmax(0, 1fr) auto; min-width: 0; min-height: 0; height: 100vh; }
header { padding: 14px 20px; border-bottom: 1px solid var(--line); }
#log { overflow: auto; padding: 20px; display: flex; flex-direction: column; gap: 10px; }
.msg { max-width: 72ch; padding: 10px 12px; border-radius: 10px; background: var(--panel); border: 1px solid var(--line); white-space: pre-wrap; overflow-wrap: anywhere; }
.msg.you { align-self: flex-end; background: var(--you); border-color: transparent; }
.msg .meta { margin-top: 4px; }
form { display: flex; gap: 8px; padding: 14px 20px; border-top: 1px solid var(--line); }
textarea { flex: 1; resize: none; height: 44px; padding: 10px; border-radius: 8px; border: 1px solid var(--line); background: var(--panel); color: inherit; font: inherit; }
form button { padding: 0 18px; border: 0; border-radius: 8px; background: var(--accent); color: #fff; font: inherit; cursor: pointer; }
form button:disabled { opacity: .5; cursor: default; }
@media (max-width: 640px) { body { grid-template-columns: 1fr; grid-template-rows: auto minmax(0, 1fr); } main { height: auto; } aside { border-right: 0; border-bottom: 1px solid var(--line); max-height: 40vh; } }
</style>
</head>
<body>
<aside><h1 id="project">${escape(project)}</h1><div class="sub" id="total">crew-compose</div><nav id="services"></nav></aside>
<main>
<header><span class="name" id="current">Pick a service</span> <span class="meta" id="current-meta"></span></header>
<div id="log" aria-live="polite"></div>
<form id="form"><textarea id="text" placeholder="Message…" aria-label="Message"></textarea><button id="send" disabled>Send</button></form>
</main>
<script>
const $ = (id) => document.getElementById(id);
const session = 'chat-' + Math.random().toString(36).slice(2);
const logs = {};
let current = location.hash.slice(1) || null;
let services = {};
const usd = (n) => '$' + (n || 0).toFixed(4);
function render() {
  const nav = $('services');
  nav.replaceChildren(...Object.entries(services).map(([name, s]) => {
    const b = document.createElement('button');
    b.className = 'svc'; b.setAttribute('aria-current', String(name === current));
    b.innerHTML = '<div class="name"><span class="dot ' + s.status + '"></span></div><div class="meta"></div>';
    b.querySelector('.name').append(name);
    b.querySelector('.meta').textContent = s.kind + ' on ' + s.harness + ' · ' + s.status + ' · ' + usd(s.spentUsd);
    b.onclick = () => { current = name; location.hash = name; render(); showLog(); };
    return b;
  }));
  $('total').textContent = 'spend ' + usd(Object.values(services).reduce((t, s) => t + (s.spentUsd || 0), 0));
  const s = services[current];
  $('current').textContent = s ? current : 'Pick a service';
  $('current-meta').textContent = s ? s.kind + ' on ' + s.harness + ' · ' + s.status : '';
  $('send').disabled = !s || s.status !== 'running';
}
function showLog() {
  $('log').replaceChildren(...(logs[current] || []).map(({ who, text, meta }) => {
    const d = document.createElement('div');
    d.className = 'msg' + (who === 'you' ? ' you' : '');
    d.textContent = text;
    if (meta) { const m = document.createElement('div'); m.className = 'meta'; m.textContent = meta; d.append(m); }
    return d;
  }));
  $('log').scrollTop = $('log').scrollHeight;
}
async function refresh() {
  try { const r = await fetch('api/services'); const state = await r.json(); services = state.services; $('project').textContent = state.project; render(); } catch {}
}
$('form').onsubmit = async (e) => {
  e.preventDefault();
  const text = $('text').value.trim();
  if (!text || !current) return;
  const name = current;
  (logs[name] ||= []).push({ who: 'you', text });
  $('text').value = ''; showLog(); $('send').disabled = true;
  try {
    const r = await fetch('api/services/' + name + '/messages', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text, session }) });
    const reply = await r.json();
    logs[name].push(r.ok ? { who: name, text: reply.text, meta: reply.status + ' · ' + usd(reply.costUsd) } : { who: name, text: reply.error, meta: 'error' });
  } catch (err) { logs[name].push({ who: name, text: String(err), meta: 'error' }); }
  showLog(); refresh();
};
$('text').onkeydown = (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('form').requestSubmit(); } };
refresh(); setInterval(refresh, 3000);
</script>
</body>
</html>
`;
}
