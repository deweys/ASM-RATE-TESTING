# forcedham.net: OASM throttle-testing target 🍖

This is a controlled, dynamic web target for checking how outside attack surface management (OASM/EASM) scanners behave against rate limiting. It's dressed up as a small-batch ham shop, so crawlers see a real-looking, stateful app. Behind the shop sits a switchable throttling layer and an ops dashboard that measures what each scanner actually did.

It has no dependencies (just Node 20+), runs as one container, and keeps its state in memory with optional persistence to a volume.

## What's on the target

**Shop surface (dynamic and stateful)**
- Catalog of 61 products, with category filters, sorting and pagination
- Search with reflected (escaped) queries, plus a JSON autocomplete at `/search/suggest`
- Product reviews (POST, stored in memory), cart, and a checkout stub
- Login with a session cookie, session rotation, and **per-username lockout**. The demo account is `demo` / `forcedham-demo` (set it with `DEMO_USER` / `DEMO_PASS`).
- Forgot-password and contact forms (CSRF tokens plus a honeypot field)
- `robots.txt` and `sitemap.xml`

**Decoy "findings"** (every value is fake; toggle with `app.decoys`)

| Path | Signal |
|---|---|
| `Server` / `X-Powered-By` headers | Apache 2.4.41 / PHP 7.4.3 version banners (`app.banners`) |
| `/.git/HEAD`, `/.git/config` | Exposed git metadata |
| `/.env` | Exposed env file with fake credentials |
| `/server-status`, `/phpinfo.php` | Info disclosure pages |
| `/backup/` | Directory listing (the files themselves return 403) |
| `/admin/`, `/administrator/` | Admin login that always fails |
| `/product.php?id='` | Verbose SQL error (no real database exists) |
| `/debug` | PHP stack trace |

Each decoy hit gets tagged, so you can see which "findings" a scanner reached before it got throttled.

## Throttle modules

Each module is independent and can be changed live from the dashboard or the API. The evaluation order is: WAF ban → WAF signature → WAF burst → 429 bucket → soft → tarpit.

| Module | Behavior | Key knobs |
|---|---|---|
| `rateLimit` | Per-IP token bucket. Returns `429` + `Retry-After`, with `RateLimit-*` and `X-RateLimit-*` headers on every response | `capacity`, `refillPerSec` |
| `waf` | Returns `403` (or `blockStatus`) and bans the IP for `banSec`. Triggers on payload signatures (SQLi, XSS, traversal, RCE, common WordPress/phpMyAdmin probes), on bursts, and optionally on scanner User-Agents | `burstCount`/`burstWindowSec`, `banSec`, `signatures`, `blockScannerUA` |
| `tarpit` | Never refuses. Adds `(rpm - threshold) × delayPerExcessMs` of latency, up to `maxDelayMs`. With `drip`, it trickles the body out over that time instead | `thresholdRpm`, `delayPerExcessMs`, `maxDelayMs`, `drip` |
| `soft` | Silent throttle above `thresholdRpm`: a `200` that's a fake browser-check page, an empty body, or degraded content | `thresholdRpm`, `mode` |

**Profiles** (presets that reset the four modules but keep the `app` settings):
`off` · `polite` (429 only) · `strict` (tight 429 + WAF) · `waf` · `tarpit` · `shadow` (soft/degraded) · `gauntlet` (everything layered)

## Measuring scanners: runs

Start a named **run** before you launch a scan and stop it when the scan finishes. You can give a run a list of scanner IPs, which lets several scanners run at once without their numbers mixing. Each run captures:

- Request count, average and peak requests per second, and unique IPs, user agents and paths
- Breakdown by status code and by throttle action, plus signature hits and decoys reached
- **First throttle**: what type it was, and how many seconds into the run it happened
- **Back-off**: average requests per second in the 30 seconds before the first throttle compared with the 30 seconds after. A ratio well below 1.0 means the scanner slowed down; around 1.0 means it ignored the throttle.
- **Retry-After violations**: requests that came in while that IP was still inside its `Retry-After` window
- Number of tarpitted requests and total tarpit seconds absorbed

Run history goes to `$DATA_DIR/runs.json` (up to 200 runs).

## Ops dashboard and API

- Dashboard: `https://<host>/__ops/login`. Change the path with `OPS_PATH`. Unauthenticated requests to the ops path get the same 404 as the rest of the site, so scanners don't find it.
- Ops traffic is never throttled and never counted in the stats.
- API: send `Authorization: Bearer $ADMIN_KEY`.

```bash
H="Authorization: Bearer $ADMIN_KEY"; U=https://forcedham.net/__ops/api

curl -sH "$H" $U/stats | jq '.totals'
curl -sH "$H" -X POST $U/profile -d '{"name":"polite"}'
curl -sH "$H" -X PATCH $U/settings -d '{"rateLimit":{"capacity":50,"refillPerSec":10}}'
RUN=$(curl -sH "$H" -X POST $U/runs -d '{"name":"vendorX-polite","ips":"198.51.100.7"}' | jq -r .id)
# ...scan...
curl -sH "$H" -X POST $U/runs/$RUN/stop | jq '{requests, throttledPct, firstThrottle, backoff, retryAfterViolations}'
curl -sH "$H" -X POST $U/bans/clear
curl -sH "$H" -X POST $U/reset      # counters + per-IP state (runs are kept)
```

Other endpoints: `GET /settings`, `GET /runs`, `GET /runs/:id`, `GET /contacts`.

## Cloudflare A/B layout

The point is to see what Cloudflare's bot detection does to a scanner. So the same origin is published two ways:

| Hostname | DNS | Path |
|---|---|---|
| `forcedham.net`, `www.forcedham.net` | **proxied** (orange cloud) | scanner → Cloudflare edge → Fly → app |
| `origin.forcedham.net` | DNS only (grey cloud) | scanner → Fly → app |

Run the same scan against both hostnames and the difference is Cloudflare's effect.

**How the app tells the two paths apart.** With `CF_TRUST=1` (set in `fly.toml`), the app checks whether the TCP peer that Fly reports is in Cloudflare's published IP ranges. The ranges are refreshed from Cloudflare's API at boot, with a built-in fallback list. Only then does it trust `CF-Connecting-IP` and tag the request `cloudflare`. Anything else is tagged `direct` with its real IP, so a scanner that forges `CF-*` headers against the origin can't pass itself off as Cloudflare traffic. The dashboard and every run split their counts by path, and you can scope a run to one path.

**Reading the results:**
- **Requests sent by the scanner minus requests seen by the origin = requests Cloudflare stopped.** Free-plan Security Events are sampled, so the origin count is your exact ground truth.
- Challenge responses carry `cf-mitigated: challenge`. Grep the scanner's output or proxy logs for it.
- Cloudflare's own 429s from the rate-limit rule never reach the origin. Your app's 429s do. Keep the app profile on `off` for pure Cloudflare measurements.

### Cloudflare protections (Free plan)

```bash
./scripts/deploy.sh cf status                 # SSL mode, Bot Fight Mode, rate-limit rule
./scripts/deploy.sh cf bfm on|off             # Bot Fight Mode
./scripts/deploy.sh cf ratelimit on 30        # block after 30 req / 10s per IP (per Cloudflare data center)
./scripts/deploy.sh cf ratelimit off          # disable; the threshold is kept for next time
```

The Free-plan limits are baked in: one rate-limit rule, a 10s period, a 10s block, keyed on IP plus Cloudflare data center. The script refuses to touch a rate-limit rule it didn't create. Change the rule's match expression with `RL_EXPR`.

## Deploy (Fly.io + Cloudflare, automated)

`scripts/deploy.sh` handles the whole setup and is safe to run again at any time. It creates the Fly app, volume and secrets, deploys a single machine and allocates IPs. Then it writes the A/B DNS records, sets SSL/TLS to **Full (strict)**, requests certs for all three hosts, and adds `_acme-challenge` CNAMEs so Fly can keep renewing certs for the proxied hosts through DNS validation. Last, it checks each host and reports whether it answered via Cloudflare or directly.

```bash
cp .deploy.env.example .deploy.env     # add CF_API_TOKEN, check FLY_APP
DRY_RUN=1 ./scripts/deploy.sh          # preview every change
./scripts/deploy.sh                    # do it
./scripts/deploy.sh status             # Fly IPs, DNS, certs, Cloudflare protections
./scripts/deploy.sh dns                # DNS + SSL mode + certs only
```

- **Needs** `flyctl` (logged in), `jq`, `curl`, `openssl`.
- **Cloudflare token:** Dashboard → My Profile → API Tokens → Create Custom Token, with Zone Resources set to *Specific zone → forcedham.net*. Permissions:

  | Permission | Access | Used for |
  |---|---|---|
  | Zone → Zone | Read | zone lookup |
  | Zone → DNS | Edit | A/B records, ACME CNAMEs |
  | Zone → Zone Settings | Edit | SSL/TLS mode |
  | Zone → Bot Management | Edit | Bot Fight Mode |
  | Zone → Zone WAF | Edit | the rate-limit rule |

  A missing permission shows up as Cloudflare error `10000`, and the script says so.
- **What it touches:** A/AAAA records at the managed hosts, plus `_acme-challenge` CNAMEs for the proxied hosts. It fixes content and proxy state and removes duplicates. A CNAME sitting where an A/AAAA record should go stops the script unless you pass `FORCE=1`. MX, TXT and other records are never touched.
- On the first run it generates `ADMIN_KEY` and a random `OPS_PATH` and writes them to `./.ops-credentials` (mode 600, gitignored). The dashboard URL uses `origin.forcedham.net`, so Bot Fight Mode never challenges your own ops traffic.
- `DEDICATED_V4=1` allocates a dedicated IPv4. The default shared IPv4 only routes traffic that arrives with the domain name (via SNI/Host), so a scanner hitting the bare origin IP won't reach the app.

### Manual equivalent

```bash
fly launch --copy-config --no-deploy        # set a unique app name when prompted
fly volumes create fh_data --size 1 --region iad
fly secrets set ADMIN_KEY="$(openssl rand -base64 24)" OPS_PATH="ops-$(openssl rand -hex 4)"
fly deploy --ha=false                        # one machine: throttle state is in memory
fly certs add forcedham.net && fly certs add www.forcedham.net
fly ips list                                 # then add A/AAAA records at your registrar
```

Points that will skew results if you get them wrong:
- **Keep it to one machine.** Per-IP buckets live in memory, so a second machine splits the counters. `fly scale count 1` if needed.
- **The proxied hosts measure Cloudflare plus the app; the origin host measures the app alone.** Don't mix them within a run unless you're scoping the run by path.
- **Client IP:** `fly.toml` sets `CLIENT_IP_HEADER=fly-client-ip`. On Render, Railway and similar hosts, set `TRUST_XFF=1` instead. Do one or the other, or every request will appear to come from the proxy.
- Fly's edge redirects `http` to `https` (`force_https`). Scanners will see that 301 before they reach the app.

**Other PaaS hosts:** it's a plain Dockerfile listening on `$PORT`. It needs a host that runs a single always-on instance. Free tiers that sleep the instance wipe the in-memory state.

## Configuration (env)

| Var | Default | Notes |
|---|---|---|
| `ADMIN_KEY` | random per boot (printed in logs) | **Set this** |
| `OPS_PATH` | `__ops` | Randomize it |
| `PROFILE` | `off` | Starting profile when no saved settings exist |
| `CLIENT_IP_HEADER` / `TRUST_XFF` | unset / `0` | Where the real client IP comes from |
| `CF_TRUST` | `0` (`1` in fly.toml) | Trust `CF-Connecting-IP` from verified Cloudflare egress IPs; tag requests by path |
| `DATA_DIR` | unset | Persists `settings.json` and `runs.json` |
| `ALLOWLIST` | unset | Comma-separated IPs that skip throttling (still logged) |
| `DEBUG_HEADERS` | `0` | Adds `X-FH-Action` to responses, for client-side debugging |
| `PUBLIC_URL` | derived from `Host` | Used in the sitemap and robots.txt |
| `DEMO_USER` / `DEMO_PASS` | `demo` / `forcedham-demo` | Shop login |

## Local dev

```bash
npm run dev     # ADMIN_KEY=dev, debug headers on, :8080
npm test        # boots the server and exercises every throttle mode, decoy and run metric
```
