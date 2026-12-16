import crypto from 'node:crypto';
import fs from 'node:fs';
import { env, schema, profiles, profileNotes } from './config.js';
import { state, setProfile, patchSettings } from './state.js';
import * as throttle from './throttle.js';
import * as telemetry from './telemetry.js';
import { recentContacts } from './site.js';
import { html, json, redirect, cookie, readBody, parseBody, parseCookies, sleep } from './http.js';
import { esc } from './views.js';

const DASHBOARD = fs
  .readFileSync(new URL('./ops-dashboard.html', import.meta.url), 'utf8')
  .replaceAll('%%OPS%%', JSON.stringify(env.opsPath).slice(1, -1));

const COOKIE = 'fh_ops';
const sessionToken = crypto.createHash('sha256').update('fh-ops:' + env.adminKey).digest('hex');

function eq(a, b) {
  const x = crypto.createHash('sha256').update(String(a ?? '')).digest();
  const y = crypto.createHash('sha256').update(String(b ?? '')).digest();
  return crypto.timingSafeEqual(x, y);
}

function auth(req) {
  const h = String(req.headers.authorization || '');
  if (h.startsWith('Bearer ') && eq(h.slice(7).trim(), env.adminKey)) return 'bearer';
  if (eq(parseCookies(req.headers.cookie)[COOKIE], sessionToken)) return 'cookie';
  return null;
}

const notFound = () =>
  html('<!doctype html><html><head><title>Not found</title></head><body><h1>404 — Ham not found</h1></body></html>', 404);

const loginPage = (msg = '') =>
  html(`<!doctype html><html><head><meta name="robots" content="noindex"><meta name="viewport" content="width=device-width,initial-scale=1"><title>ops</title></head>
<body style="font-family:system-ui;display:grid;place-items:center;min-height:90vh;background:#14110f;color:#eee">
<form method="post" style="display:grid;gap:10px;min-width:280px"><h2 style="margin:0">🍖 ops</h2>${msg ? `<p style="color:#f88">${esc(msg)}</p>` : ''}
<input name="key" type="password" placeholder="Admin key" autofocus style="padding:10px;border-radius:8px;border:0">
<button style="padding:10px;border-radius:8px;border:0;background:#b5452c;color:#fff">Enter</button></form></body></html>`, 200, { 'Cache-Control': 'no-store' });

export async function handle(req, url, ip) {
  const sub = url.pathname.slice(env.opsPath.length) || '/';
  const method = req.method;
  const secure = String(req.headers['x-forwarded-proto'] || '').startsWith('https');

  if (sub === '/login') {
    if (method === 'POST') {
      const { raw } = await readBody(req, 4096);
      const body = parseBody(raw, String(req.headers['content-type'] || ''));
      if (eq(body.key, env.adminKey)) {
        return redirect(env.opsPath + '/', 303, {
          'Set-Cookie': cookie(COOKIE, sessionToken, { path: env.opsPath, secure, sameSite: 'Strict', maxAge: 7 * 86400 }),
        });
      }
      console.warn(`[ops] failed login from ${ip}`);
      await sleep(800);
      return loginPage('Nope.');
    }
    return loginPage();
  }

  const who = auth(req);
  if (!who) return notFound(); // don't advertise the ops surface

  if (sub === '/logout') {
    return redirect(env.opsPath + '/login', 303, { 'Set-Cookie': cookie(COOKIE, '', { path: env.opsPath, maxAge: 0, secure }) });
  }
  if (sub === '/' && method === 'GET') {
    return html(DASHBOARD, 200, { 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' });
  }
  if (!sub.startsWith('/api/')) return notFound();

  const writing = method !== 'GET' && method !== 'HEAD';
  // Cookie-authed writes must carry a custom header (forces a CORS preflight; blocks CSRF).
  if (writing && who === 'cookie' && req.headers['x-ops'] !== '1') return json({ error: 'missing X-Ops header' }, 403);

  let body = {};
  if (writing) {
    const { raw, tooLarge } = await readBody(req, 65536);
    if (tooLarge) return json({ error: 'body too large' }, 413);
    body = parseBody(raw, 'application/json');
  }
  const api = sub.slice(4); // strip "/api"
  let m;

  if (api === '/stats' && method === 'GET') {
    const secs = Math.min(900, Math.max(30, parseInt(url.searchParams.get('seconds'), 10) || 300));
    return json({
      now: Date.now(),
      profile: state.profile,
      ...telemetry.snapshot(secs),
      throttle: throttle.snapshot(),
      runs: telemetry.listRuns().slice(0, 30),
    });
  }
  if (api === '/settings' && method === 'GET') {
    return json({ profile: state.profile, settings: state.settings, schema, profiles: Object.keys(profiles), profileNotes });
  }
  if (api === '/settings' && (method === 'PATCH' || method === 'PUT' || method === 'POST')) {
    const errors = patchSettings(body);
    if (errors.length) return json({ errors }, 400);
    console.log(`[ops] settings patched by ${ip}: ${JSON.stringify(body)}`);
    return json({ profile: state.profile, settings: state.settings });
  }
  if (api === '/profile' && method === 'POST') {
    if (!setProfile(String(body.name || ''))) return json({ error: `unknown profile; one of ${Object.keys(profiles).join(', ')}` }, 400);
    console.log(`[ops] profile -> ${state.profile} by ${ip}`);
    return json({ profile: state.profile, settings: state.settings });
  }
  if (api === '/bans/clear' && method === 'POST') return json({ cleared: throttle.clearBans() });
  if (api === '/reset' && method === 'POST') {
    throttle.resetAll();
    telemetry.resetCounters();
    return json({ ok: true });
  }
  if (api === '/contacts' && method === 'GET') return json(recentContacts());
  if (api === '/runs' && method === 'GET') return json(telemetry.listRuns());
  if (api === '/runs' && method === 'POST') {
    const r = telemetry.startRun(body);
    console.log(`[ops] run started ${r.id} "${r.name}"`);
    return json(r, 201);
  }
  if ((m = api.match(/^\/runs\/([a-f0-9]{8})$/)) && method === 'GET') {
    return json(telemetry.getRun(m[1]) || { error: 'not found' }, telemetry.getRun(m[1]) ? 200 : 404);
  }
  if ((m = api.match(/^\/runs\/([a-f0-9]{8})\/stop$/)) && method === 'POST') {
    const r = telemetry.stopRun(m[1]);
    return r ? json(r) : json({ error: 'not found' }, 404);
  }
  return json({ error: 'unknown endpoint' }, 404);
}
