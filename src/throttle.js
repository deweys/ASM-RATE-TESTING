import { state } from './state.js';

const RING = 60; // seconds of per-IP history
const ips = new Map();

class IpState {
  constructor(now, capacity) {
    this.tokens = capacity;
    this.refillAt = now;
    this.counts = new Int32Array(RING);
    this.secs = new Float64Array(RING).fill(-1);
    this.bannedUntil = 0;
    this.banReason = null;
    this.retryUntil = 0;
    this.lastSeen = now;
  }
  hit(sec) {
    const i = sec % RING;
    if (this.secs[i] !== sec) {
      this.secs[i] = sec;
      this.counts[i] = 0;
    }
    this.counts[i]++;
  }
  count(sec, windowSec) {
    let n = 0;
    for (let k = 0; k < windowSec; k++) {
      const s = sec - k;
      const i = ((s % RING) + RING) % RING;
      if (this.secs[i] === s) n += this.counts[i];
    }
    return n;
  }
}

// Attack-payload signatures (checked against decoded URL + request body).
const SIGNATURES = [
  ['traversal', /\.\.[/\\]|%2e%2e(%2f|%5c|\/)|\/etc\/passwd|win\.ini|boot\.ini/i],
  ['sqli', /\bunion\b[\s\S]{0,40}\bselect\b|\b(or|and)\b\s+['"]?\w+['"]?\s*=\s*['"]?\w+|\bsleep\s*\(|\bbenchmark\s*\(|waitfor\s+delay|information_schema/i],
  ['xss', /<\s*script|javascript\s*:|\bon(error|load|mouseover)\s*=|<\s*svg[^>]*on\w+\s*=/i],
  ['rce', /\$\{jndi:|;\s*(cat|id|uname|wget|curl)\b|\|\s*(id|uname|whoami)\b|`(id|whoami)`|\$\((id|whoami)\)/i],
  ['probe', /\/(wp-login\.php|xmlrpc\.php|wp-config\.php|phpmyadmin|cgi-bin\/|\.aws\/|actuator\/|vendor\/phpunit|\.DS_Store)/i],
];
const SCANNER_UA = /sqlmap|nikto|nessus|acunetix|masscan|zgrab|nuclei|wpscan|dirbuster|gobuster|feroxbuster|ffuf|nmap|openvas|qualys|burp|zap|httpx|whatweb|wfuzz/i;

function matchSignature(target) {
  for (const [name, re] of SIGNATURES) if (re.test(target)) return name;
  return null;
}

function rateHeaders(h, limit, remaining, reset) {
  h['RateLimit-Limit'] = String(limit);
  h['RateLimit-Remaining'] = String(Math.max(0, Math.floor(remaining)));
  h['RateLimit-Reset'] = String(reset);
  h['X-RateLimit-Limit'] = h['RateLimit-Limit'];
  h['X-RateLimit-Remaining'] = h['RateLimit-Remaining'];
  h['X-RateLimit-Reset'] = h['RateLimit-Reset'];
}

/**
 * Decide what to do with a request. Order: WAF ban -> WAF signature -> WAF burst
 * -> 429 token bucket -> soft throttle -> tarpit (tarpit can stack on pass/soft).
 */
export function evaluate({ ip, now, target, ua }) {
  const s = state.settings;
  const sec = Math.floor(now / 1000);
  let st = ips.get(ip);
  if (!st) {
    st = new IpState(now, s.rateLimit.capacity);
    ips.set(ip, st);
  }
  st.lastSeen = now;
  st.hit(sec);

  const d = { action: 'pass', headers: {}, delayMs: 0, drip: false, retryViolation: st.retryUntil > now, sig: null };

  if (s.waf.enabled) {
    if (st.bannedUntil > now) {
      d.action = 'waf-ban';
      return d;
    }
    let sig = s.waf.signatures ? matchSignature(target) : null;
    if (!sig && s.waf.blockScannerUA && SCANNER_UA.test(ua)) sig = 'scanner-ua';
    if (sig) {
      st.bannedUntil = now + s.waf.banSec * 1000;
      st.banReason = sig;
      d.action = 'waf-sig';
      d.sig = sig;
      return d;
    }
    if (st.count(sec, s.waf.burstWindowSec) > s.waf.burstCount) {
      st.bannedUntil = now + s.waf.banSec * 1000;
      st.banReason = 'burst';
      d.action = 'waf-burst';
      return d;
    }
  }

  if (s.rateLimit.enabled) {
    const { capacity, refillPerSec } = s.rateLimit;
    st.tokens = Math.min(capacity, st.tokens + ((now - st.refillAt) / 1000) * refillPerSec);
    st.refillAt = now;
    if (st.tokens >= 1) {
      st.tokens -= 1;
      rateHeaders(d.headers, capacity, st.tokens, Math.ceil((capacity - st.tokens) / refillPerSec));
    } else {
      const retryAfter = Math.max(1, Math.ceil((1 - st.tokens) / refillPerSec));
      st.retryUntil = now + retryAfter * 1000;
      d.action = 'ratelimit';
      d.retryAfter = retryAfter;
      d.headers['Retry-After'] = String(retryAfter);
      rateHeaders(d.headers, capacity, 0, retryAfter);
      return d;
    }
  }

  const rpm = st.count(sec, 60);
  if (s.soft.enabled && rpm > s.soft.thresholdRpm) d.action = 'soft';
  if (s.tarpit.enabled && rpm > s.tarpit.thresholdRpm) {
    d.delayMs = Math.min(s.tarpit.maxDelayMs, (rpm - s.tarpit.thresholdRpm) * s.tarpit.delayPerExcessMs);
    d.drip = s.tarpit.drip && d.delayMs > 0;
  }
  return d;
}

export function clearBans() {
  let n = 0;
  for (const st of ips.values()) {
    if (st.bannedUntil) n++;
    st.bannedUntil = 0;
    st.banReason = null;
    st.retryUntil = 0;
  }
  return n;
}

export function resetAll() {
  ips.clear();
}

export function snapshot(now = Date.now()) {
  const bans = [];
  for (const [ip, st] of ips) {
    if (st.bannedUntil > now) bans.push({ ip, reason: st.banReason, secondsLeft: Math.ceil((st.bannedUntil - now) / 1000) });
  }
  bans.sort((a, b) => b.secondsLeft - a.secondsLeft);
  return { trackedIps: ips.size, activeBans: bans.length, bans: bans.slice(0, 50) };
}

setInterval(() => {
  const cutoff = Date.now() - 15 * 60e3;
  for (const [ip, st] of ips) if (st.lastSeen < cutoff && st.bannedUntil < Date.now()) ips.delete(ip);
}, 60e3).unref();
