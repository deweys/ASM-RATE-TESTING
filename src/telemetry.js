import crypto from 'node:crypto';
import { state } from './state.js';
import { load, save } from './store.js';

const SERIES_SEC = 900; // 15 minutes of per-second history
const TOP_CAP = 5000;
const startedAt = Date.now();

let series = new Map();
let totals;
let top;
let tail;
resetCounters();

export function resetCounters() {
  series = new Map();
  totals = { requests: 0, byStatus: {}, byAction: {}, byEdge: {}, countries: {}, tags: {}, sigs: {}, tarpitted: 0, tarpitMs: 0, retryViolations: 0, aborted: 0, since: Date.now() };
  top = { ips: new Map(), uas: new Map(), paths: new Map() };
  tail = [];
}

const inc = (obj, key, n = 1) => (obj[key] = (obj[key] || 0) + n);
function bump(map, key, cap = TOP_CAP) {
  if (!map.has(key) && map.size >= cap) key = '(other)';
  map.set(key, (map.get(key) || 0) + 1);
}
const topN = (map, n = 15) => [...map].sort((a, b) => b[1] - a[1]).slice(0, n).map(([key, count]) => ({ key, count }));

// Which stacked-chart bucket a request lands in.
function category(ev) {
  if (ev.action === 'ratelimit') return 'ratelimit';
  if (ev.action.startsWith('waf')) return 'waf';
  if (ev.action === 'soft') return 'soft';
  if (ev.delayMs > 0) return 'tarpit';
  if (ev.status >= 500) return 'err';
  return 'ok';
}
const isThrottled = (ev) => ev.action !== 'pass' || ev.delayMs > 0;

function bucket(sec) {
  let b = series.get(sec);
  if (!b) {
    b = { t: sec, total: 0, ok: 0, err: 0, ratelimit: 0, waf: 0, soft: 0, tarpit: 0 };
    series.set(sec, b);
    const min = sec - SERIES_SEC;
    for (const k of series.keys()) {
      if (k < min) series.delete(k);
      else break;
    }
  }
  return b;
}

// ---------- runs ----------
class Run {
  constructor({ name, notes = '', ips = [], edge = 'all' }) {
    this.id = crypto.randomBytes(4).toString('hex');
    this.name = name;
    this.notes = notes;
    this.ipFilter = ips;
    this.edgeFilter = edge;
    this.byEdge = {};
    this.countries = {};
    this.profile = state.profile;
    this.settings = structuredClone(state.settings);
    this.startedAt = Date.now();
    this.endedAt = null;
    this.requests = 0;
    this.byStatus = {};
    this.byAction = {};
    this.tags = {};
    this.sigs = {};
    this.ips = new Map();
    this.uas = new Map();
    this.paths = new Set();
    this.perSec = [];
    this.firstThrottle = null;
    this.retryViolations = 0;
    this.tarpitted = 0;
    this.tarpitMs = 0;
    this.bans = 0;
    this.frozen = null;
  }
  matches(ev) {
    if (this.edgeFilter !== 'all' && ev.edge !== this.edgeFilter) return false;
    return this.ipFilter.length === 0 || this.ipFilter.includes(ev.ip);
  }
  add(ev) {
    this.requests++;
    inc(this.byStatus, ev.status);
    inc(this.byAction, ev.action);
    inc(this.byEdge, ev.edge || 'direct');
    if (ev.country) inc(this.countries, ev.country);
    if (ev.tag) inc(this.tags, ev.tag);
    if (ev.sig) inc(this.sigs, ev.sig);
    if (ev.action === 'waf-sig' || ev.action === 'waf-burst') this.bans++;
    if (ev.retryViolation) this.retryViolations++;
    if (ev.delayMs > 0) {
      this.tarpitted++;
      this.tarpitMs += ev.delayMs;
    }
    bump(this.ips, ev.ip);
    bump(this.uas, ev.ua || '(none)', 500);
    if (this.paths.size < 50000) this.paths.add(ev.path);
    const idx = Math.floor((ev.ts - this.startedAt) / 1000);
    if (idx >= 0 && idx < 7 * 86400) {
      while (this.perSec.length <= idx) this.perSec.push(0);
      this.perSec[idx]++;
    }
    if (!this.firstThrottle && isThrottled(ev)) {
      this.firstThrottle = { type: ev.delayMs > 0 && ev.action === 'pass' ? 'tarpit' : ev.action, atSec: idx, afterRequests: this.requests };
    }
  }
  summary() {
    if (this.frozen) return this.frozen;
    const end = this.endedAt || Date.now();
    const durationSec = Math.max(1, Math.round((end - this.startedAt) / 1000));
    let peak = 0;
    for (const n of this.perSec) if (n > peak) peak = n;
    const a = this.byAction;
    const throttled = (a.ratelimit || 0) + (a['waf-ban'] || 0) + (a['waf-sig'] || 0) + (a['waf-burst'] || 0) + (a.soft || 0);
    let backoff = null;
    if (this.firstThrottle) {
      // Avg req/s in the 30s before vs. the 30s after the first throttle event.
      const i = this.firstThrottle.atSec;
      const lastIdx = Math.floor((end - this.startedAt) / 1000);
      const avg = (from, to) => {
        from = Math.max(0, from);
        to = Math.min(lastIdx, to);
        if (to < from) return null;
        let sum = 0;
        for (let k = from; k <= to; k++) sum += this.perSec[k] || 0;
        return Math.round((sum / (to - from + 1)) * 100) / 100;
      };
      const before = avg(i - 30, i - 1);
      const after = avg(i + 1, i + 30);
      backoff = { beforeRps: before, afterRps: after, ratio: before && after !== null ? Math.round((after / before) * 100) / 100 : null };
    }
    return {
      id: this.id,
      name: this.name,
      notes: this.notes,
      ipFilter: this.ipFilter,
      edgeFilter: this.edgeFilter,
      byEdge: this.byEdge,
      countries: this.countries,
      profile: this.profile,
      settings: this.settings,
      active: !this.endedAt,
      startedAt: new Date(this.startedAt).toISOString(),
      endedAt: this.endedAt ? new Date(this.endedAt).toISOString() : null,
      durationSec,
      requests: this.requests,
      avgRps: Math.round((this.requests / durationSec) * 100) / 100,
      peakRps: peak,
      uniqueIps: this.ips.size,
      uniqueUas: this.uas.size,
      uniquePaths: this.paths.size,
      throttled,
      throttledPct: this.requests ? Math.round((throttled / this.requests) * 1000) / 10 : 0,
      byStatus: this.byStatus,
      byAction: this.byAction,
      tags: this.tags,
      sigs: this.sigs,
      bans: this.bans,
      retryAfterViolations: this.retryViolations,
      tarpitted: this.tarpitted,
      tarpitSec: Math.round(this.tarpitMs / 100) / 10,
      firstThrottle: this.firstThrottle,
      backoff,
      topIps: topN(this.ips, 10),
      topUas: topN(this.uas, 10),
    };
  }
}

const runs = [];
for (const s of load('runs.json', [])) {
  if (!s || typeof s !== 'object' || typeof s.id !== 'string') continue;
  const r = new Run({ name: s.name });
  r.id = s.id;
  r.frozen = { ...s, active: false };
  runs.push(r);
}

export function persistRuns() {
  save('runs.json', runs.slice(-200).map((r) => ({ ...r.summary(), active: false })));
}
setInterval(() => {
  if (runs.some((r) => !r.endedAt && !r.frozen)) persistRuns();
}, 30e3).unref();

export function startRun({ name, notes, ips, edge }) {
  const r = new Run({
    name: String(name || '').trim().slice(0, 80) || `run-${new Date().toISOString().slice(0, 19)}`,
    notes: String(notes || '').slice(0, 500),
    ips: (Array.isArray(ips) ? ips : String(ips || '').split(',')).map((s) => String(s).trim()).filter(Boolean).slice(0, 50),
    edge: ['cloudflare', 'direct'].includes(edge) ? edge : 'all',
  });
  runs.push(r);
  if (runs.length > 500) runs.shift();
  persistRuns();
  return r.summary();
}

export function stopRun(id) {
  const r = runs.find((x) => x.id === id && !x.frozen);
  if (!r) return null;
  if (!r.endedAt) r.endedAt = Date.now();
  persistRuns();
  return r.summary();
}

export const getRun = (id) => runs.find((r) => r.id === id)?.summary() || null;
export const listRuns = () => runs.map((r) => r.summary()).reverse();

// ---------- record ----------
export function record(ev) {
  totals.requests++;
  inc(totals.byStatus, ev.status);
  inc(totals.byAction, ev.action);
  inc(totals.byEdge, ev.edge || 'direct');
  if (ev.country) inc(totals.countries, ev.country);
  if (ev.tag) inc(totals.tags, ev.tag);
  if (ev.sig) inc(totals.sigs, ev.sig);
  if (ev.retryViolation) totals.retryViolations++;
  if (ev.aborted) totals.aborted++;
  if (ev.delayMs > 0) {
    totals.tarpitted++;
    totals.tarpitMs += ev.delayMs;
  }
  bump(top.ips, ev.ip);
  bump(top.uas, ev.ua || '(none)');
  bump(top.paths, ev.path.slice(0, 200));

  const b = bucket(Math.floor(ev.ts / 1000));
  b.total++;
  b[category(ev)]++;

  tail.push({ t: ev.ts, ip: ev.ip, e: ev.edge, m: ev.method, p: ev.path.slice(0, 200), s: ev.status, a: ev.action, d: ev.delayMs, tag: ev.tag, ua: (ev.ua || '').slice(0, 120), ms: ev.ms });
  if (tail.length > 100) tail.shift();

  for (const r of runs) if (!r.endedAt && !r.frozen && r.matches(ev)) r.add(ev);
}

export function snapshot(seconds = 300) {
  const now = Math.floor(Date.now() / 1000);
  const out = [];
  for (let t = now - seconds + 1; t <= now; t++) out.push(series.get(t) || { t, total: 0, ok: 0, err: 0, ratelimit: 0, waf: 0, soft: 0, tarpit: 0 });
  let last5 = 0;
  for (let t = now - 5; t < now; t++) last5 += series.get(t)?.total || 0;
  return {
    uptimeSec: Math.round((Date.now() - startedAt) / 1000),
    rps5: Math.round((last5 / 5) * 10) / 10,
    series: out,
    totals,
    top: { ips: topN(top.ips), uas: topN(top.uas), paths: topN(top.paths) },
    tail: tail.slice(-50).reverse(),
  };
}
