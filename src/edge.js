// Works out where a request came from: through Cloudflare's proxy, or direct to origin.
// CF-Connecting-IP is only trusted when the TCP peer (as reported by Fly) is a Cloudflare
// egress address. A direct client that forges CF-* headers gets tagged "direct" with its
// real IP.
import net from 'node:net';
import { env } from './config.js';

// https://www.cloudflare.com/ips-v4 and /ips-v6 (checked 2026-12-16). Refreshed at boot.
const FALLBACK_V4 = [
  '173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22', '141.101.64.0/18',
  '108.162.192.0/18', '190.93.240.0/20', '188.114.96.0/20', '197.234.240.0/22', '198.41.128.0/17',
  '162.158.0.0/15', '104.16.0.0/13', '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22',
];
const FALLBACK_V6 = ['2400:cb00::/32', '2606:4700::/32', '2803:f800::/32', '2405:b500::/32', '2405:8100::/32', '2a06:98c0::/29', '2c0f:f248::/32'];

let cfList = build(FALLBACK_V4, FALLBACK_V6);
export let cfRangesSource = 'built-in';

function build(v4, v6) {
  const bl = new net.BlockList();
  for (const c of v4) {
    const [a, p] = c.split('/');
    bl.addSubnet(a, Number(p), 'ipv4');
  }
  for (const c of v6) {
    const [a, p] = c.split('/');
    bl.addSubnet(a, Number(p), 'ipv6');
  }
  return bl;
}

export async function refreshCloudflareRanges() {
  if (!env.cfTrust) return;
  try {
    const r = await fetch('https://api.cloudflare.com/client/v4/ips', { signal: AbortSignal.timeout(5000) });
    const j = await r.json();
    const v4 = j?.result?.ipv4_cidrs;
    const v6 = j?.result?.ipv6_cidrs;
    if (Array.isArray(v4) && v4.length && Array.isArray(v6) && v6.length) {
      cfList = build(v4, v6);
      cfRangesSource = `api (${v4.length} v4 / ${v6.length} v6)`;
    }
  } catch (err) {
    console.warn(`[edge] could not refresh Cloudflare ranges (${err.message}); using built-in list`);
  }
}

export function isCloudflare(ip) {
  const fam = net.isIP(ip);
  if (!fam) return false;
  return cfList.check(ip, fam === 6 ? 'ipv6' : 'ipv4');
}

export function classify(req) {
  let peer = '';
  if (env.clientIpHeader) peer = String(req.headers[env.clientIpHeader] || '').split(',')[0].trim();
  if (!peer && env.trustXff && req.headers['x-forwarded-for']) peer = String(req.headers['x-forwarded-for']).split(',')[0].trim();
  if (!peer) peer = req.socket.remoteAddress || 'unknown';
  peer = peer.replace(/^::ffff:/, '');

  if (env.cfTrust && isCloudflare(peer)) {
    const real = String(req.headers['cf-connecting-ip'] || '').trim();
    return {
      ip: net.isIP(real) ? real : peer,
      edge: 'cloudflare',
      peer,
      country: String(req.headers['cf-ipcountry'] || '').slice(0, 4) || null,
      ray: String(req.headers['cf-ray'] || '').slice(0, 40) || null,
    };
  }
  return { ip: peer, edge: 'direct', peer, country: null, ray: null };
}
