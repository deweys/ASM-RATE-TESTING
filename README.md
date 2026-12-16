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

## Deploy (Fly.io + Cloudflare DNS, automated)

`scripts/deploy.sh` handles the whole setup and is safe to run again at any time. It creates the Fly app, volume and secrets, deploys a single machine, allocates IPs, upserts **grey-cloud** A/AAAA records in Cloudflare for `forcedham.net` and `www`, requests the TLS certs, and waits until `/healthz` answers.

```bash
cp .deploy.env.example .deploy.env     # add CF_API_TOKEN, check FLY_APP
DRY_RUN=1 ./scripts/deploy.sh          # preview every change
./scripts/deploy.sh                    # do it
./scripts/deploy.sh status             # Fly IPs, CF records, cert status
./scripts/deploy.sh dns                # DNS + certs only
```

- **Needs** `flyctl` (logged in), `jq`, `curl`, `openssl`.
- **Cloudflare token:** Dashboard → My Profile → API Tokens → Create Custom Token. Grant `Zone → DNS → Edit` and `Zone → Zone → Read`, and under Zone Resources pick *Specific zone → forcedham.net*.
- **What it touches:** only A/AAAA records at the hosts in `HOSTS`. It fixes the content and the proxy flag and removes duplicates. A CNAME at one of those names stops the script unless you pass `FORCE=1`. MX, TXT and other records are never touched.
- On the first run it generates `ADMIN_KEY` and a random `OPS_PATH` and writes them to `./.ops-credentials` (mode 600, gitignored).
- `DEDICATED_V4=1` allocates a dedicated IPv4. The default shared IPv4 only routes traffic that arrives with the domain name (via SNI/Host), so a scanner hitting the bare IP won't reach the app.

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
- **No CDN or WAF in front.** If DNS is on Cloudflare, set the records to DNS-only (grey cloud). Otherwise you end up testing Cloudflare instead of your own throttle.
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
