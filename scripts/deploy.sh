#!/usr/bin/env bash
# Deploy the forcedham target to Fly.io behind Cloudflare, with an A/B DNS layout:
#   PROXIED_HOSTS (forcedham.net, www)  -> orange-cloud, through Cloudflare's edge
#   DIRECT_HOSTS  (origin.forcedham.net) -> grey-cloud, straight to Fly
# Run the same scanner against both and the difference is Cloudflare's effect.
# Safe to run again: every step checks state first and only changes what's missing or wrong.
#
#   ./scripts/deploy.sh                    full: app, volume, secrets, deploy, DNS, SSL, certs, verify
#   ./scripts/deploy.sh dns                DNS + SSL mode + certs only
#   ./scripts/deploy.sh status             Fly IPs, DNS records, certs, Cloudflare protections
#   ./scripts/deploy.sh cf status          Cloudflare protections only
#   ./scripts/deploy.sh cf bfm on|off      Bot Fight Mode
#   ./scripts/deploy.sh cf ratelimit on|off [requests-per-10s]
#   DRY_RUN=1 ./scripts/deploy.sh ...      show what would change without changing it
#
# Config comes from env or ./.deploy.env (gitignored). See .deploy.env.example.
set -euo pipefail

cd "$(dirname "$0")/.."
[[ -f .deploy.env ]] && { set -a; . ./.deploy.env; set +a; }

DOMAIN="${DOMAIN:-forcedham.net}"
FLY_APP="${FLY_APP:-forcedham-target}"
FLY_ORG="${FLY_ORG:-personal}"
FLY_REGION="${FLY_REGION:-$(sed -n 's/^primary_region *= *"\(.*\)"/\1/p' fly.toml)}"
PROXIED_HOSTS="${PROXIED_HOSTS:-$DOMAIN www.$DOMAIN}"
DIRECT_HOSTS="${DIRECT_HOSTS:-origin.$DOMAIN}"
DEDICATED_V4="${DEDICATED_V4:-0}"   # 1 = dedicated IPv4; bare-IP scans of the origin reach the app
DNS_TTL="${DNS_TTL:-300}"           # for DNS-only records (proxied records are always "auto")
RL_REQUESTS="${RL_REQUESTS:-50}"    # Cloudflare rate-limit rule: requests per 10s per IP per colo
RL_EXPR="${RL_EXPR:-(http.request.uri.path wildcard \"/*\")}"
RL_REF="forcedham-ratelimit"
DRY_RUN="${DRY_RUN:-0}"
CF_API="${CF_API_BASE:-https://api.cloudflare.com/client/v4}"
CMD="${1:-deploy}"

c_ok=$'\e[32m'; c_warn=$'\e[33m'; c_err=$'\e[31m'; c_dim=$'\e[2m'; c_off=$'\e[0m'
say()  { printf '%s==>%s %s\n' "$c_ok" "$c_off" "$*"; }
okay() { printf '%s   ok %s%s\n' "$c_dim" "$*" "$c_off"; }
warn() { printf '%s!!  %s%s\n' "$c_warn" "$*" "$c_off" >&2; }
die()  { printf '%sxx  %s%s\n' "$c_err" "$*" "$c_off" >&2; exit 1; }
dry()  { [[ "$DRY_RUN" == 1 ]]; }
run()  { if dry; then printf '%s   [dry-run] %s%s\n' "$c_dim" "$*" "$c_off" >&2; else "$@"; fi; }

# ---------- preflight ----------
FLY="$(command -v flyctl || command -v fly || true)"
[[ -n "$FLY" ]] || die "flyctl not found. Install: curl -L https://fly.io/install.sh | sh"
command -v jq   >/dev/null || die "jq not found (apt install jq / brew install jq)"
command -v curl >/dev/null || die "curl not found"
[[ -n "${CF_API_TOKEN:-}" ]] || die "CF_API_TOKEN not set (see README for the required permissions)"
if [[ "$CMD" != cf ]]; then
  "$FLY" auth whoami >/dev/null 2>&1 || die "Not logged in to Fly. Run: $FLY auth login"
fi

# ---------- cloudflare helpers ----------
CF_CODE_FILE="$(mktemp)"; trap 'rm -f "$CF_CODE_FILE"' EXIT
cf_code() { cat "$CF_CODE_FILE"; }   # HTTP status of the last cf_raw call (survives subshells)
cf_raw() { # cf_raw METHOD PATH [JSON] -> prints body, records status in CF_CODE_FILE; never dies
  local method="$1" path="$2" data="${3:-}" tmp code
  tmp="$(mktemp)"
  code="$(curl -sS -o "$tmp" -w '%{http_code}' -X "$method" "$CF_API$path" \
    -H "Authorization: Bearer $CF_API_TOKEN" -H "Content-Type: application/json" \
    ${data:+--data "$data"})" || { rm -f "$tmp"; die "Cloudflare API unreachable ($method $path)"; }
  printf '%s' "$code" > "$CF_CODE_FILE"
  cat "$tmp"; rm -f "$tmp"
}
cf() { # cf METHOD PATH [JSON] -> dies on API error
  local out hint=""
  out="$(cf_raw "$@")"
  if [[ "$(jq -r '.success' <<<"$out" 2>/dev/null)" != "true" ]]; then
    if jq -e '.errors[]? | select(.code == 10000)' <<<"$out" >/dev/null 2>&1; then
      hint=" (token lacks permission for this call; see README for the token permissions)"
    fi
    die "Cloudflare API error on $1 $2: $(jq -c '.errors' <<<"$out" 2>/dev/null || echo "$out")$hint"
  fi
  printf '%s' "$out"
}

ZONE_ID="${CF_ZONE_ID:-}"
zone_id() {
  [[ -n "$ZONE_ID" ]] && return
  ZONE_ID="$(cf GET "/zones?name=$DOMAIN" | jq -r '.result[0].id // empty')"
  [[ -n "$ZONE_ID" ]] || die "Zone $DOMAIN not found. Check the token's zone scope."
}

# upsert_record NAME TYPE CONTENT PROXIED(true|false)
# Ensures exactly one record of TYPE at NAME with this content and proxy state.
upsert_record() {
  local name="$1" type="$2" content="$3" proxied="$4" existing ids first cur_content cur_proxied body ttl
  if [[ "$type" == A || "$type" == AAAA ]]; then # A/AAAA can't coexist with a CNAME
    existing="$(cf GET "/zones/$ZONE_ID/dns_records?type=CNAME&name=$name")"
    if [[ "$(jq '.result | length' <<<"$existing")" -gt 0 ]]; then
      if [[ "${FORCE:-0}" == 1 ]]; then
        for id in $(jq -r '.result[].id' <<<"$existing"); do
          warn "deleting conflicting CNAME $name ($id)"
          run cf DELETE "/zones/$ZONE_ID/dns_records/$id" >/dev/null
        done
      else
        die "$name has a CNAME ($(jq -r '.result[0].content' <<<"$existing")). Re-run with FORCE=1 to replace it."
      fi
    fi
  fi

  ttl="$DNS_TTL"; [[ "$proxied" == true ]] && ttl=1
  body="$(jq -nc --arg t "$type" --arg n "$name" --arg c "$content" --argjson ttl "$ttl" --argjson p "$proxied" \
    '{type:$t,name:$n,content:$c,ttl:$ttl,proxied:$p,comment:"forcedham target (managed by scripts/deploy.sh)"}')"
  existing="$(cf GET "/zones/$ZONE_ID/dns_records?type=$type&name=$name")"
  mapfile -t ids < <(jq -r '.result[].id' <<<"$existing")
  local label; label="$([[ "$proxied" == true ]] && echo 'proxied' || echo 'DNS only')"

  if [[ ${#ids[@]} -eq 0 ]]; then
    say "create $type $name -> $content ($label)"
    run cf POST "/zones/$ZONE_ID/dns_records" "$body" >/dev/null
    return
  fi
  first="${ids[0]}"
  cur_content="$(jq -r '.result[0].content' <<<"$existing" | sed 's/\.$//')"
  cur_proxied="$(jq -r '.result[0].proxied // false' <<<"$existing")"
  if [[ "$cur_content" != "${content%.}" || "$cur_proxied" != "$proxied" ]]; then
    say "update $type $name: $cur_content (proxied=$cur_proxied) -> $content ($label)"
    run cf PUT "/zones/$ZONE_ID/dns_records/$first" "$body" >/dev/null
  else
    okay "$type $name -> $content ($label)"
  fi
  for id in "${ids[@]:1}"; do
    warn "removing extra $type record at $name ($id)"
    run cf DELETE "/zones/$ZONE_ID/dns_records/$id" >/dev/null
  done
}

# ---------- fly helpers ----------
fly_ips() { "$FLY" ips list -a "$FLY_APP" --json 2>/dev/null || echo '[]'; }
ip_of() { # ip_of v4|v6 -> prefers dedicated over shared
  fly_ips | jq -r --arg w "$1" '
    [.[] | {t: ((.Type // .type) | ascii_downcase), a: (.Address // .address)}
         | select(.t | test("private") | not)
         | select(if $w == "v4" then (.t | test("v4")) else (.t == "v6") end)
         | {a, shared: (.t | test("shared"))}]
    | sort_by(.shared) | map(.a) | first // empty'
}
has_dedicated_v4() {
  fly_ips | jq -e '[.[] | ((.Type // .type) | ascii_downcase) | select(test("v4") and (test("shared|private") | not))] | length > 0' >/dev/null
}

ensure_app() {
  if "$FLY" status -a "$FLY_APP" >/dev/null 2>&1; then okay "app $FLY_APP exists"; return; fi
  say "create Fly app $FLY_APP (org $FLY_ORG)"
  run "$FLY" apps create "$FLY_APP" --org "$FLY_ORG" \
    || die "App create failed. Fly app names are global; set FLY_APP to something unique."
}

ensure_volume() {
  local n
  n="$("$FLY" volumes list -a "$FLY_APP" --json 2>/dev/null | jq '[.[] | select((.name // .Name) == "fh_data")] | length' || echo 0)"
  if [[ "${n:-0}" -gt 0 ]]; then okay "volume fh_data"; return; fi
  say "create volume fh_data (1 GB, $FLY_REGION)"
  run "$FLY" volumes create fh_data --size 1 --region "$FLY_REGION" -a "$FLY_APP" --yes
}

ensure_secrets() {
  local names key ops
  names="$("$FLY" secrets list -a "$FLY_APP" --json 2>/dev/null | jq -r '.[] | (.Name // .name)' || true)"
  if grep -qx ADMIN_KEY <<<"$names"; then okay "ADMIN_KEY / OPS_PATH already set"; return; fi
  key="${ADMIN_KEY:-$(openssl rand -base64 24 | tr -d '\n')}"
  ops="${OPS_PATH:-ops-$(openssl rand -hex 4)}"
  say "set ADMIN_KEY + OPS_PATH secrets (staged for deploy)"
  if dry; then
    printf '%s   [dry-run] %s secrets set --stage -a %s ADMIN_KEY=<generated> OPS_PATH=%s%s\n' "$c_dim" "$FLY" "$FLY_APP" "$ops" "$c_off" >&2
    return
  fi
  "$FLY" secrets set --stage -a "$FLY_APP" ADMIN_KEY="$key" OPS_PATH="$ops" >/dev/null
  umask 077
  printf 'ADMIN_KEY=%s\nOPS_PATH=%s\nOPS_URL=https://%s/%s/login\n' "$key" "$ops" "${DIRECT_HOSTS%% *}" "$ops" > .ops-credentials
  say "ops credentials saved to ./.ops-credentials (chmod 600, gitignored)"
}

deploy_app() {
  say "deploy (remote builder, single machine)"
  run "$FLY" deploy -a "$FLY_APP" --remote-only --ha=false
  run "$FLY" scale count 1 -a "$FLY_APP" --yes >/dev/null
}

ensure_ips() {
  if [[ -z "$(ip_of v6)" ]]; then say "allocate IPv6"; run "$FLY" ips allocate-v6 -a "$FLY_APP" >/dev/null; fi
  if [[ "$DEDICATED_V4" == 1 ]]; then
    if ! has_dedicated_v4; then say "allocate dedicated IPv4"; run "$FLY" ips allocate-v4 -a "$FLY_APP" --yes >/dev/null; fi
  elif [[ -z "$(ip_of v4)" ]]; then
    say "allocate shared IPv4"; run "$FLY" ips allocate-v4 --shared -a "$FLY_APP" >/dev/null
  fi
}

sync_dns() {
  local v4 v6 h
  zone_id
  v4="$(ip_of v4)"; v6="$(ip_of v6)"
  if [[ -z "$v4" || -z "$v6" ]]; then
    dry && { warn "no Fly IPs yet (expected on a dry run of a fresh app); skipping DNS"; return; }
    die "Couldn't read Fly IPs (v4='$v4' v6='$v6'). Check: $FLY ips list -a $FLY_APP"
  fi
  for h in $PROXIED_HOSTS; do upsert_record "$h" A "$v4" true;  upsert_record "$h" AAAA "$v6" true;  done
  for h in $DIRECT_HOSTS;  do upsert_record "$h" A "$v4" false; upsert_record "$h" AAAA "$v6" false; done
}

# Cloudflare -> origin over TLS with a valid cert (Fly's). "strict" refuses anything else.
ensure_ssl_strict() {
  local cur
  zone_id
  cur="$(cf GET "/zones/$ZONE_ID/settings/ssl" | jq -r '.result.value')"
  if [[ "$cur" == strict ]]; then okay "SSL/TLS mode Full (strict)"; return; fi
  say "SSL/TLS mode: $cur -> Full (strict)"
  run cf PATCH "/zones/$ZONE_ID/settings/ssl" '{"value":"strict"}' >/dev/null
}

# Fly issues/renews certs via TLS-ALPN or HTTP, both of which Cloudflare's proxy intercepts.
# For proxied hosts we delegate DNS-01 validation with an _acme-challenge CNAME to Fly.
acme_target() {
  { "$FLY" certs show "$1" -a "$FLY_APP" --json 2>/dev/null; "$FLY" certs show "$1" -a "$FLY_APP" 2>/dev/null; } \
    | grep -oE '[A-Za-z0-9.-]+\.flydns\.net' | head -1 || true
}

ensure_certs() {
  local h target
  for h in $PROXIED_HOSTS $DIRECT_HOSTS; do
    if "$FLY" certs show "$h" -a "$FLY_APP" >/dev/null 2>&1; then
      okay "cert requested for $h"
    else
      say "request TLS cert for $h"
      run "$FLY" certs add "$h" -a "$FLY_APP" >/dev/null
    fi
  done
  zone_id
  for h in $PROXIED_HOSTS; do
    target="$(acme_target "$h")"
    if [[ -z "$target" ]]; then
      dry && continue
      warn "couldn't find the DNS-01 target for $h; run '$FLY certs show $h -a $FLY_APP' and add the _acme-challenge CNAME it lists (DNS only)"
      continue
    fi
    upsert_record "_acme-challenge.$h" CNAME "$target" false
  done
}

verify() {
  { dry || [[ "${SKIP_VERIFY:-0}" == 1 ]]; } && return
  local h hdrs code
  for h in $DIRECT_HOSTS $PROXIED_HOSTS; do
    say "checking https://$h/healthz"
    for _ in $(seq 1 30); do
      hdrs="$(curl -s -o /dev/null -D - --max-time 8 "https://$h/healthz" || true)"
      code="$(awk 'NR==1{print $2}' <<<"$hdrs")"
      if [[ "$code" == 200 || ( "$code" == 403 && "$hdrs" == *cf-mitigated* ) ]]; then
        if grep -qi '^cf-ray:' <<<"$hdrs"; then
          okay "$h -> via Cloudflare ($(grep -i '^cf-ray:' <<<"$hdrs" | tr -d '\r' | cut -d' ' -f2))$([[ "$code" == 403 ]] && echo ', challenged')"
        else
          okay "$h -> direct to origin ($(grep -i '^server:' <<<"$hdrs" | tr -d '\r' | cut -d' ' -f2-))"
        fi
        continue 2
      fi
      sleep 10
    done
    warn "$h not answering yet. Check: $FLY certs show $h -a $FLY_APP"
  done
}

# ---------- cloudflare protections ----------
bfm_state() { cf GET "/zones/$ZONE_ID/bot_management" | jq -r '.result.fight_mode // false'; }

cf_bfm() {
  local want="$1" cur
  zone_id
  [[ "$want" == on || "$want" == off ]] || die "usage: $0 cf bfm on|off"
  cur="$(bfm_state)"
  local target; target="$([[ "$want" == on ]] && echo true || echo false)"
  if [[ "$cur" == "$target" ]]; then okay "Bot Fight Mode already $want"; return; fi
  say "Bot Fight Mode: $([[ "$cur" == true ]] && echo on || echo off) -> $want"
  run cf PUT "/zones/$ZONE_ID/bot_management" "$(jq -nc --argjson v "$target" '{fight_mode:$v}')" >/dev/null
}

rl_entrypoint() { # prints entrypoint ruleset JSON or empty if none exists
  local out
  out="$(cf_raw GET "/zones/$ZONE_ID/rulesets/phases/http_ratelimit/entrypoint")"
  if [[ "$(cf_code)" == 404 ]]; then return 0; fi
  [[ "$(jq -r '.success' <<<"$out")" == true ]] || die "Cloudflare API error reading rate-limit rules: $(jq -c '.errors' <<<"$out")"
  printf '%s' "$out"
}

cf_ratelimit() {
  local want="$1" ep rs_id rule_id rule enabled
  zone_id
  [[ "$want" == on || "$want" == off ]] || die "usage: $0 cf ratelimit on|off [requests-per-10s]"
  enabled="$([[ "$want" == on ]] && echo true || echo false)"
  ep="$(rl_entrypoint)"
  if [[ -n "${2:-}" ]]; then
    RL_REQUESTS="$2"
  elif [[ -n "$ep" ]]; then # keep the existing threshold when just toggling
    RL_REQUESTS="$(jq -r --arg ref "$RL_REF" '[.result.rules[]? | select(.ref == $ref) | .ratelimit.requests_per_period] | first // empty' <<<"$ep")"
    RL_REQUESTS="${RL_REQUESTS:-50}"
  fi
  [[ "$RL_REQUESTS" =~ ^[0-9]+$ ]] || die "requests-per-10s must be a number"
  # Free plan: block action, 10s period, 10s mitigation timeout, per IP per Cloudflare data center.
  rule="$(jq -nc --arg ref "$RL_REF" --arg expr "$RL_EXPR" --argjson n "$RL_REQUESTS" --argjson en "$enabled" '{
    ref:$ref, description:"forcedham test rate limit (managed by scripts/deploy.sh)",
    expression:$expr, action:"block", enabled:$en,
    ratelimit:{characteristics:["cf.colo.id","ip.src"], period:10, requests_per_period:$n, mitigation_timeout:10}}')"

  if [[ -z "$ep" ]]; then
    [[ "$want" == off ]] && { okay "no rate-limit rule exists; nothing to disable"; return; }
    say "create Cloudflare rate-limit rule: $RL_REQUESTS req / 10s per IP, block for 10s"
    run cf PUT "/zones/$ZONE_ID/rulesets/phases/http_ratelimit/entrypoint" "$(jq -nc --argjson r "$rule" '{rules:[$r]}')" >/dev/null
    return
  fi
  rs_id="$(jq -r '.result.id' <<<"$ep")"
  rule_id="$(jq -r --arg ref "$RL_REF" '.result.rules[]? | select(.ref == $ref) | .id' <<<"$ep" | head -1)"
  if [[ -z "$rule_id" ]]; then
    local others; others="$(jq '[.result.rules[]?] | length' <<<"$ep")"
    if [[ "$others" -gt 0 ]]; then
      die "zone already has a rate-limit rule not managed by this script (Free allows 1). Remove it in the dashboard first."
    fi
    [[ "$want" == off ]] && { okay "rate-limit rule absent"; return; }
    say "add Cloudflare rate-limit rule: $RL_REQUESTS req / 10s per IP"
    run cf POST "/zones/$ZONE_ID/rulesets/$rs_id/rules" "$rule" >/dev/null
    return
  fi
  say "rate-limit rule -> $want ($RL_REQUESTS req / 10s per IP)"
  run cf PATCH "/zones/$ZONE_ID/rulesets/$rs_id/rules/$rule_id" "$rule" >/dev/null
}

cf_status() {
  local ep
  zone_id
  say "Cloudflare protections ($DOMAIN)"
  printf '   SSL/TLS mode     %s\n' "$(cf GET "/zones/$ZONE_ID/settings/ssl" | jq -r '.result.value')"
  printf '   Bot Fight Mode   %s\n' "$([[ "$(bfm_state)" == true ]] && echo on || echo off)"
  ep="$(rl_entrypoint)"
  if [[ -z "$ep" ]]; then
    printf '   Rate-limit rule  none\n'
  else
    jq -r '.result.rules[]? | "   Rate-limit rule  \(if .enabled then "on" else "off" end): \(.ratelimit.requests_per_period) req / \(.ratelimit.period)s, \(.action) \(.ratelimit.mitigation_timeout)s  [\(.ref // .id)]"' <<<"$ep"
  fi
}

status() {
  local h
  zone_id
  say "Fly IPs"; fly_ips | jq -r '.[] | "   \(.Type // .type)\t\(.Address // .address)"'
  say "DNS records"
  for h in $PROXIED_HOSTS $DIRECT_HOSTS; do
    cf GET "/zones/$ZONE_ID/dns_records?name=$h" | jq -r '.result[] | "   \(.type)\t\(.name)\t\(.content)\t\(if .proxied then "proxied" else "DNS only" end)"'
  done
  say "Certs"; "$FLY" certs list -a "$FLY_APP" 2>/dev/null || true
  cf_status
}

dry && warn "DRY RUN: nothing will be changed"
case "$CMD" in
  deploy) ensure_app; ensure_volume; ensure_secrets; deploy_app; ensure_ips; sync_dns; ensure_ssl_strict; ensure_certs; verify
          if [[ -f .ops-credentials ]]; then say "ops dashboard: $(sed -n 's/^OPS_URL=//p' .ops-credentials)"; fi ;;
  dns)    ensure_ips; sync_dns; ensure_ssl_strict; ensure_certs; verify ;;
  status) status ;;
  cf)     case "${2:-status}" in
            status)    cf_status ;;
            bfm)       cf_bfm "${3:-}" ;;
            ratelimit) cf_ratelimit "${3:-}" "${4:-}" ;;
            *)         die "usage: $0 cf [status | bfm on|off | ratelimit on|off [requests-per-10s]]" ;;
          esac ;;
  *)      die "usage: $0 [deploy | dns | status | cf ...]" ;;
esac
