import crypto from 'node:crypto';

const bool = (v, d) => (v === undefined || v === '' ? d : /^(1|true|yes|on)$/i.test(v));

export const env = {
  port: Number(process.env.PORT) || 8080,
  adminKey: process.env.ADMIN_KEY || '',
  opsPath: '/' + (process.env.OPS_PATH || '__ops').replace(/^\/+|\/+$/g, ''),
  // Header holding the real client IP set by your PaaS edge (e.g. fly-client-ip).
  clientIpHeader: (process.env.CLIENT_IP_HEADER || '').toLowerCase(),
  // Fall back to the left-most X-Forwarded-For entry (Render, Railway, etc.).
  trustXff: bool(process.env.TRUST_XFF, false),
  // Trust CF-Connecting-IP when the peer is a Cloudflare egress IP; tag requests by edge.
  cfTrust: bool(process.env.CF_TRUST, false),
  profile: process.env.PROFILE || 'off',
  dataDir: process.env.DATA_DIR || '',
  publicUrl: (process.env.PUBLIC_URL || '').replace(/\/+$/, ''),
  siteName: process.env.SITE_NAME || 'Forced Ham Provisions',
  demoUser: process.env.DEMO_USER || 'demo',
  demoPass: process.env.DEMO_PASS || 'forcedham-demo',
  // Adds X-FH-Action to every response so you can see the decision client-side.
  debugHeaders: bool(process.env.DEBUG_HEADERS, false),
  // Comma-separated IPs that bypass throttling (still logged).
  allowlist: (process.env.ALLOWLIST || '').split(',').map((s) => s.trim()).filter(Boolean),
  generatedKey: false,
};

if (!env.adminKey) {
  env.adminKey = crypto.randomBytes(18).toString('base64url');
  env.generatedKey = true;
}

// Field rules: 'bool', [min, max] for numbers, or an array of allowed strings.
export const schema = {
  rateLimit: {
    enabled: 'bool',
    capacity: [1, 100000],
    refillPerSec: [0.01, 100000],
  },
  waf: {
    enabled: 'bool',
    burstCount: [1, 1000000],
    burstWindowSec: [1, 60],
    banSec: [1, 86400],
    signatures: 'bool',
    blockScannerUA: 'bool',
    blockStatus: [400, 599],
  },
  tarpit: {
    enabled: 'bool',
    thresholdRpm: [1, 1000000],
    delayPerExcessMs: [0, 60000],
    maxDelayMs: [0, 120000],
    drip: 'bool',
    dripChunkBytes: [1, 65536],
    dripIntervalMs: [10, 10000],
  },
  soft: {
    enabled: 'bool',
    thresholdRpm: [1, 1000000],
    mode: ['captcha', 'empty', 'degraded'],
  },
  app: {
    decoys: 'bool',
    banners: 'bool',
    loginLockout: 'bool',
    lockoutAttempts: [1, 1000],
    lockoutWindowSec: [1, 86400],
  },
};

export const baseSettings = () => ({
  rateLimit: { enabled: false, capacity: 20, refillPerSec: 5 },
  waf: {
    enabled: false,
    burstCount: 60,
    burstWindowSec: 10,
    banSec: 300,
    signatures: true,
    blockScannerUA: false,
    blockStatus: 403,
  },
  tarpit: {
    enabled: false,
    thresholdRpm: 120,
    delayPerExcessMs: 50,
    maxDelayMs: 15000,
    drip: false,
    dripChunkBytes: 64,
    dripIntervalMs: 250,
  },
  soft: { enabled: false, thresholdRpm: 90, mode: 'captcha' },
  app: { decoys: true, banners: true, loginLockout: true, lockoutAttempts: 5, lockoutWindowSec: 900 },
});

// Presets. Applying one resets the four throttle modules but keeps `app` settings.
export const profiles = {
  off: {},
  polite: { rateLimit: { enabled: true } },
  strict: {
    rateLimit: { enabled: true, capacity: 10, refillPerSec: 2 },
    waf: { enabled: true, burstCount: 40, banSec: 600 },
  },
  waf: { waf: { enabled: true } },
  tarpit: { tarpit: { enabled: true } },
  shadow: { soft: { enabled: true, mode: 'degraded' } },
  gauntlet: {
    rateLimit: { enabled: true, capacity: 30, refillPerSec: 3 },
    waf: { enabled: true, burstCount: 120, burstWindowSec: 20 },
    tarpit: { enabled: true, thresholdRpm: 90 },
    soft: { enabled: true, thresholdRpm: 150, mode: 'captcha' },
  },
};

export const profileNotes = {
  off: 'No throttling. Baseline.',
  polite: '429 + Retry-After token bucket (20 burst, 5 req/s).',
  strict: 'Tight 429 bucket (10 burst, 2 req/s) + WAF bans on payloads and bursts.',
  waf: 'WAF only: payload signatures and burst bans return 403.',
  tarpit: 'No refusals; responses slow down as request rate climbs.',
  shadow: 'Silent: 200 OK with degraded content above 90 req/min.',
  gauntlet: 'Everything on, layered.',
};

// Validates and applies a partial settings object onto `target` (mutates). Returns errors.
export function applyPatch(target, patch) {
  const errors = [];
  if (!patch || typeof patch !== 'object') return ['settings patch must be an object'];
  for (const [mod, fields] of Object.entries(patch)) {
    const rules = Object.hasOwn(schema, mod) ? schema[mod] : null;
    if (!rules || !fields || typeof fields !== 'object') {
      errors.push(`unknown module "${mod}"`);
      continue;
    }
    for (const [key, value] of Object.entries(fields)) {
      const rule = Object.hasOwn(rules, key) ? rules[key] : undefined;
      if (rule === undefined) {
        errors.push(`unknown field ${mod}.${key}`);
      } else if (rule === 'bool') {
        if (typeof value !== 'boolean') errors.push(`${mod}.${key} must be true or false`);
        else target[mod][key] = value;
      } else if (typeof rule[0] === 'string') {
        if (!rule.includes(value)) errors.push(`${mod}.${key} must be one of ${rule.join(', ')}`);
        else target[mod][key] = value;
      } else {
        const n = Number(value);
        if (value === '' || value === null || !Number.isFinite(n) || n < rule[0] || n > rule[1]) {
          errors.push(`${mod}.${key} must be a number from ${rule[0]} to ${rule[1]}`);
        } else target[mod][key] = n;
      }
    }
  }
  return errors;
}
