import http from 'node:http';
import { env } from './config.js';
import { state } from './state.js';
import * as throttle from './throttle.js';
import * as telemetry from './telemetry.js';
import * as site from './site.js';
import * as ops from './ops.js';
import { throttlePages } from './views.js';
import { text, readBody, parseBody, parseCookies, safeDecode, sleep } from './http.js';

function clientIp(req) {
  if (env.clientIpHeader) {
    const v = req.headers[env.clientIpHeader];
    if (v) return String(v).split(',')[0].trim();
  }
  if (env.trustXff && req.headers['x-forwarded-for']) {
    return String(req.headers['x-forwarded-for']).split(',')[0].trim();
  }
  return (req.socket.remoteAddress || 'unknown').replace(/^::ffff:/, '');
}

async function send(res, out, drip) {
  if (res.destroyed) return false;
  const body = Buffer.isBuffer(out.body) ? out.body : Buffer.from(out.body ?? '', 'utf8');
  res.writeHead(out.status, { ...out.headers, 'Content-Length': body.length });
  if (!drip || body.length === 0) {
    res.end(body);
    return true;
  }
  // Drip the body so total transfer time is roughly the tarpit delay budget.
  const steps = Math.max(1, Math.floor(drip.budgetMs / drip.intervalMs));
  const size = Math.max(drip.chunkBytes, Math.ceil(body.length / steps));
  for (let i = 0; i < body.length; i += size) {
    if (res.destroyed) return false;
    res.write(body.subarray(i, i + size));
    if (i + size < body.length) await sleep(drip.intervalMs);
  }
  res.end();
  return true;
}

function applyStandardHeaders(out, decision) {
  const app = state.settings.app;
  if (app.banners) {
    out.headers['Server'] ??= 'Apache/2.4.41 (Ubuntu)';
    out.headers['X-Powered-By'] ??= 'PHP/7.4.3';
  }
  Object.assign(out.headers, decision.headers);
  if (env.debugHeaders) {
    out.headers['X-FH-Action'] = decision.action + (decision.delayMs ? `; tarpit=${decision.delayMs}ms` : '');
  }
}

const server = http.createServer(async (req, res) => {
  const t0 = Date.now();
  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch {
    res.writeHead(400).end();
    return;
  }
  const path = url.pathname;

  if (path === '/healthz') return send(res, text('ok', 200, { 'Cache-Control': 'no-store' }));

  const ip = clientIp(req);
  if (path === env.opsPath || path.startsWith(env.opsPath + '/')) {
    try {
      return await send(res, await ops.handle(req, url, ip));
    } catch (err) {
      console.error('[ops]', err);
      return send(res, text('ops error', 500));
    }
  }

  const ua = String(req.headers['user-agent'] || '');
  const hasBody = !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
  const { raw, tooLarge } = hasBody ? await readBody(req) : { raw: '', tooLarge: false };
  const target = safeDecode(req.url) + (raw ? '\n' + safeDecode(raw) : '');

  const decision = env.allowlist.includes(ip)
    ? { action: 'pass', headers: {}, delayMs: 0, drip: false, retryViolation: false }
    : throttle.evaluate({ ip, now: t0, target, ua });

  let out;
  if (decision.action === 'ratelimit') out = throttlePages.rateLimited(decision.retryAfter);
  else if (decision.action.startsWith('waf')) out = throttlePages.blocked(state.settings.waf.blockStatus);
  else if (decision.action === 'soft') out = throttlePages.soft(state.settings.soft.mode);
  else if (tooLarge) out = text('Payload Too Large', 413);
  else {
    const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
    const ctx = {
      method: req.method,
      path,
      query: url.searchParams,
      body: parseBody(raw, String(req.headers['content-type'] || '')),
      cookies: parseCookies(req.headers.cookie),
      headers: req.headers,
      ip,
      https: proto === 'https',
      setCookies: [],
    };
    try {
      out = await site.handle(ctx);
    } catch (err) {
      console.error('[site]', err);
      out = text('Internal Server Error', 500);
    }
  }
  applyStandardHeaders(out, decision);

  let delivered = true;
  if (decision.delayMs && !decision.drip) {
    await sleep(decision.delayMs);
    if (res.destroyed) delivered = false;
  }
  if (delivered) {
    const s = state.settings.tarpit;
    delivered = await send(
      res,
      out,
      decision.drip ? { budgetMs: decision.delayMs, intervalMs: s.dripIntervalMs, chunkBytes: s.dripChunkBytes } : null,
    );
  }

  telemetry.record({
    ts: t0,
    ip,
    ua,
    method: req.method,
    path,
    status: out.status,
    action: decision.action,
    sig: decision.sig,
    delayMs: decision.delayMs,
    retryViolation: decision.retryViolation,
    tag: out.tag || null,
    ms: Date.now() - t0,
    aborted: !delivered,
  });
});

server.keepAliveTimeout = 65e3;
server.headersTimeout = 66e3;
server.requestTimeout = 180e3; // leave room for long tarpits

server.listen(env.port, () => {
  console.log(`[forcedham] listening on :${env.port} | profile=${state.profile} | ops=${env.opsPath}/login`);
  if (env.generatedKey) console.log(`[forcedham] ADMIN_KEY not set; generated for this boot: ${env.adminKey}`);
  if (!env.clientIpHeader && !env.trustXff) {
    console.log('[forcedham] note: using socket IP. Behind a PaaS proxy set CLIENT_IP_HEADER or TRUST_XFF=1.');
  }
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    telemetry.persistRuns();
    process.exit(0);
  });
}
