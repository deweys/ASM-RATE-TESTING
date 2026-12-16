// End-to-end smoke test: boots the server and exercises each throttle mode.
// Usage: npm test
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';

const PORT = 18000 + Math.floor(Math.random() * 1000);
const BASE = `http://127.0.0.1:${PORT}`;
const KEY = 'smoke-test-key';
const AUTH = { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' };

const srv = spawn(process.execPath, ['src/server.js'], {
  env: { ...process.env, PORT: String(PORT), ADMIN_KEY: KEY, PROFILE: 'off', DATA_DIR: '', CF_TRUST: '1', CLIENT_IP_HEADER: 'fly-client-ip' },
  stdio: ['ignore', 'pipe', 'inherit'],
});
srv.stdout.on('data', (d) => process.env.VERBOSE && process.stdout.write(d));

const get = (p, opts = {}) => fetch(BASE + p, { redirect: 'manual', ...opts });
const ops = (p, body, method = 'POST') => fetch(`${BASE}/__ops/api${p}`, { method, headers: AUTH, body: body ? JSON.stringify(body) : undefined }).then((r) => r.json());
const reset = async (profile, patch) => {
  await ops('/profile', { name: profile });
  if (patch) await ops('/settings', patch, 'PATCH');
  await ops('/reset');
};

let passed = 0;
async function t(name, fn) {
  try {
    await fn();
    passed++;
    console.log('  ✓', name);
  } catch (err) {
    console.log('  ✗', name, '\n   ', err.message);
    process.exitCode = 1;
  }
}

for (let i = 0; i < 150; i++) {
  try {
    if ((await get('/healthz')).ok) break;
  } catch {}
  await new Promise((r) => setTimeout(r, 100));
}

console.log('site');
await t('home renders with banners', async () => {
  const r = await get('/');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('server'), /Apache/);
  assert.match(await r.text(), /Forced Ham/);
});
await t('product list, detail, search, suggest, sitemap', async () => {
  const list = await (await get('/products?category=cured&sort=price-asc')).text();
  const slug = list.match(/href="\/products\/([a-z0-9-]+)"/)[1];
  assert.equal((await get('/products/' + slug)).status, 200);
  assert.match(await (await get('/search?q=%3Cscript%3Ex')).text(), /&lt;script&gt;x/);
  assert.ok(Array.isArray(await (await get('/search/suggest?q=ham')).json()));
  assert.match(await (await get('/sitemap.xml')).text(), /<urlset/);
  assert.equal((await get('/nope')).status, 404);
});
await t('login: csrf, success, lockout', async () => {
  let r = await get('/login');
  const sid = r.headers.get('set-cookie').match(/fh_sid=([^;]+)/)[1];
  const csrf = (await r.text()).match(/name="csrf" value="([^"]+)"/)[1];
  const login = (u, p) =>
    get('/login', { method: 'POST', headers: { Cookie: `fh_sid=${sid}`, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ csrf, username: u, password: p }) });
  for (let i = 0; i < 5; i++) assert.match(await (await login('victim', 'x')).text(), /Invalid/);
  assert.match(await (await login('victim', 'x')).text(), /Too many failed attempts/);
  r = await login('demo', 'forcedham-demo');
  assert.equal(r.status, 303);
  assert.equal(r.headers.get('location'), '/account');
  const noCsrf = await get('/contact', { method: 'POST', body: 'name=a' });
  assert.equal(noCsrf.status, 200);
  assert.match(await noCsrf.text(), /Session expired/);
});
await t('decoys respond', async () => {
  assert.match(await (await get('/.git/HEAD')).text(), /refs\/heads\/main/);
  assert.match(await (await get('/.env')).text(), /DB_PASSWORD=decoy/);
  assert.equal((await get("/product.php?id=1'")).status, 500);
  assert.equal((await get('/backup/db-dump-2025-08-14.sql.gz')).status, 403);
  assert.match(await (await get('/robots.txt')).text(), /Disallow: \/backup\//);
});
await t('ops hidden without auth', async () => {
  assert.equal((await get('/__ops/')).status, 404);
  assert.equal((await get('/__ops/api/stats')).status, 404);
  assert.equal((await get('/__ops/login')).status, 200);
});

console.log('throttling');
await t('polite: 429 + Retry-After after burst', async () => {
  await reset('polite');
  const codes = [];
  let ra = null;
  for (let i = 0; i < 30; i++) {
    const r = await get('/');
    codes.push(r.status);
    if (r.status === 429) ra = r.headers.get('retry-after');
  }
  assert.equal(codes.filter((c) => c === 200).length >= 20, true, 'first 20 should pass');
  assert.ok(codes.includes(429), 'expected 429s');
  assert.ok(Number(ra) >= 1, 'Retry-After present');
  const st = await (await fetch(`${BASE}/__ops/api/stats`, { headers: AUTH })).json();
  assert.ok(st.totals.retryViolations > 0, 'hammering during Retry-After counts as violations');
});
await t('waf: payload signature -> 403 and ban sticks', async () => {
  await reset('waf');
  assert.equal((await get('/search?q=1%20UNION%20SELECT%20password%20FROM%20users')).status, 403);
  assert.equal((await get('/')).status, 403, 'banned IP stays blocked');
  await ops('/bans/clear');
  assert.equal((await get('/')).status, 200, 'unbanned after clear');
});
await t('waf: scanner UA block (opt-in)', async () => {
  await reset('waf', { waf: { blockScannerUA: true } });
  assert.equal((await get('/', { headers: { 'User-Agent': 'Mozilla/5.0 Nuclei - Open-source project' } })).status, 403);
});
await t('waf: burst ban', async () => {
  await reset('waf', { waf: { burstCount: 10, burstWindowSec: 5 } });
  const codes = [];
  for (let i = 0; i < 15; i++) codes.push((await get('/about')).status);
  assert.deepEqual(codes.slice(0, 10), Array(10).fill(200));
  assert.equal(codes[11], 403);
});
await t('soft: 200 with captcha page', async () => {
  await reset('off', { soft: { enabled: true, thresholdRpm: 5, mode: 'captcha' } });
  let last;
  for (let i = 0; i < 8; i++) last = await get('/');
  assert.equal(last.status, 200);
  assert.match(await last.text(), /Checking your browser/);
});
await t('tarpit: delay grows with rate', async () => {
  await reset('off', { tarpit: { enabled: true, thresholdRpm: 5, delayPerExcessMs: 100, maxDelayMs: 2000 } });
  for (let i = 0; i < 5; i++) await get('/about');
  const t0 = Date.now();
  await get('/about');
  await get('/about');
  assert.ok(Date.now() - t0 >= 250, `expected tarpit delay, got ${Date.now() - t0}ms`);
});
await t('tarpit drip mode still delivers full body', async () => {
  await reset('off', { tarpit: { enabled: true, thresholdRpm: 1, delayPerExcessMs: 400, maxDelayMs: 800, drip: true, dripIntervalMs: 100 } });
  await get('/about');
  const t0 = Date.now();
  const body = await (await get('/about')).text();
  assert.match(body, /<\/html>/);
  assert.ok(Date.now() - t0 >= 300, 'dripped slowly');
});
await t('settings validation rejects junk', async () => {
  const r = await fetch(`${BASE}/__ops/api/settings`, { method: 'PATCH', headers: AUTH, body: JSON.stringify({ waf: { burstWindowSec: 999 }, nope: {} }) });
  assert.equal(r.status, 400);
  assert.equal((await r.json()).errors.length, 2);
});
await t('cookie-auth writes need X-Ops header', async () => {
  const login = await get('/__ops/login', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: `key=${KEY}` });
  const c = login.headers.get('set-cookie').split(';')[0];
  assert.equal((await get('/__ops/', { headers: { Cookie: c } })).status, 200);
  assert.equal((await get('/__ops/api/reset', { method: 'POST', headers: { Cookie: c } })).status, 403);
  assert.equal((await get('/__ops/api/reset', { method: 'POST', headers: { Cookie: c, 'X-Ops': '1' } })).status, 200);
});

console.log('runs');
await t('run captures throttle + back-off stats', async () => {
  await reset('polite', { rateLimit: { capacity: 5, refillPerSec: 1 } });
  const run = await ops('/runs', { name: 'smoke', ips: '127.0.0.1' });
  for (let i = 0; i < 12; i++) await get('/products');
  await get('/.env');
  const s = await ops(`/runs/${run.id}/stop`);
  assert.equal(s.requests, 13);
  assert.ok(s.byAction.ratelimit > 0);
  assert.equal(s.firstThrottle.type, 'ratelimit');
  assert.ok(s.throttledPct > 0);
  const listed = await (await fetch(`${BASE}/__ops/api/runs`, { headers: AUTH })).json();
  assert.equal(listed[0].id, run.id);
  assert.equal(listed[0].active, false);
});
await t('run IP filter excludes other sources', async () => {
  await reset('off');
  const run = await ops('/runs', { name: 'filtered', ips: '203.0.113.9' });
  await get('/');
  const s = await ops(`/runs/${run.id}/stop`);
  assert.equal(s.requests, 0);
});

console.log('cloudflare edge');
await t('genuine CF egress: trusts CF-Connecting-IP, tags cloudflare', async () => {
  await reset('off');
  const run = await ops('/runs', { name: 'cf-only', edge: 'cloudflare' });
  await get('/', { headers: { 'Fly-Client-IP': '172.64.10.20', 'CF-Connecting-IP': '198.51.100.7', 'CF-IPCountry': 'US', 'CF-Ray': 'abc-IAD' } });
  await get('/', { headers: { 'Fly-Client-IP': '2606:4700:10::1', 'CF-Connecting-IP': '2001:db8::7' } });
  const st = await (await fetch(`${BASE}/__ops/api/stats`, { headers: AUTH })).json();
  assert.equal(st.tail[0].e, 'cloudflare');
  assert.equal(st.tail[0].ip, '2001:db8::7');
  assert.equal(st.tail[1].ip, '198.51.100.7');
  assert.equal(st.totals.countries.US, 1);
  const s = await ops(`/runs/${run.id}/stop`);
  assert.equal(s.requests, 2);
  assert.equal(s.byEdge.cloudflare, 2);
});
await t('spoofed CF headers from non-CF peer: tagged direct, real IP kept', async () => {
  await reset('off');
  const run = await ops('/runs', { name: 'direct-only', edge: 'direct' });
  await get('/', { headers: { 'Fly-Client-IP': '203.0.113.5', 'CF-Connecting-IP': '1.2.3.4', 'CF-Ray': 'fake' } });
  const st = await (await fetch(`${BASE}/__ops/api/stats`, { headers: AUTH })).json();
  assert.equal(st.tail[0].e, 'direct');
  assert.equal(st.tail[0].ip, '203.0.113.5');
  const s = await ops(`/runs/${run.id}/stop`);
  assert.equal(s.byEdge.direct, 1);
});
await t('throttling keys on the real client IP behind Cloudflare', async () => {
  await reset('polite', { rateLimit: { capacity: 3, refillPerSec: 0.1 } });
  const viaCf = (client) => get('/', { headers: { 'Fly-Client-IP': '162.158.1.1', 'CF-Connecting-IP': client } });
  const a = [];
  for (let i = 0; i < 4; i++) a.push((await viaCf('198.51.100.1')).status);
  assert.equal(a[3], 429, 'client A limited');
  assert.equal((await viaCf('198.51.100.2')).status, 200, 'client B unaffected despite same CF egress IP');
});

srv.kill();
console.log(`\n${passed} passed${process.exitCode ? ', some FAILED' : ''}`);
