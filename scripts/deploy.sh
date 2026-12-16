#!/usr/bin/env bash
# Deploy the forcedham target to Fly.io and point Cloudflare DNS (grey-cloud) at it.
# Safe to run again: every step checks state first and only changes what's missing or wrong.
#
#   ./scripts/deploy.sh            full: app, volume, secrets, deploy, DNS, certs, verify
#   ./scripts/deploy.sh dns        DNS + certs only (e.g. after an IP change)
#   ./scripts/deploy.sh status     show Fly IPs, DNS records, cert status
#   DRY_RUN=1 ./scripts/deploy.sh  show what would change without changing it
#
# Config comes from env or ./.deploy.env (gitignored). See .deploy.env.example.
set -euo pipefail

cd "$(dirname "$0")/.."
[[ -f .deploy.env ]] && { set -a; . ./.deploy.env; set +a; }

DOMAIN="${DOMAIN:-forcedham.net}"
FLY_APP="${FLY_APP:-forcedham-target}"
FLY_ORG="${FLY_ORG:-personal}"
FLY_REGION="${FLY_REGION:-$(sed -n 's/^primary_region *= *"\(.*\)"/\1/p' fly.toml)}"
HOSTS="${HOSTS:-$DOMAIN www.$DOMAIN}"
DEDICATED_V4="${DEDICATED_V4:-0}"   # 1 = dedicated IPv4 (~$2/mo); scanners hitting the bare IP reach the app
DNS_TTL="${DNS_TTL:-300}"
DRY_RUN="${DRY_RUN:-0}"
CF_API="${CF_API_BASE:-https://api.cloudflare.com/client/v4}"
CMD="${1:-deploy}"

c_ok=$'\e[32m'; c_warn=$'\e[33m'; c_err=$'\e[31m'; c_dim=$'\e[2m'; c_off=$'\e[0m'
say()  { printf '%s==>%s %s\n' "$c_ok" "$c_off" "$*"; }
warn() { printf '%s!!  %s%s\n' "$c_warn" "$*" "$c_off" >&2; }
die()  { printf '%sxx  %s%s\n' "$c_err" "$*" "$c_off" >&2; exit 1; }
dry()  { [[ "$DRY_RUN" == 1 ]]; }
run()  { if dry; then printf '%s   [dry-run] %s%s\n' "$c_dim" "$*" "$c_off" >&2; else "$@"; fi; }

# ---------- preflight ----------
FLY="$(command -v flyctl || command -v fly || true)"
[[ -n "$FLY" ]] || die "flyctl not found. Install: curl -L https://fly.io/install.sh | sh"
command -v jq   >/dev/null || die "jq not found (apt install jq / brew install jq)"
command -v curl >/dev/null || die "curl not found"
[[ -n "${CF_API_TOKEN:-}" ]] || die "CF_API_TOKEN not set (Zone:DNS:Edit + Zone:Zone:Read, scoped to $DOMAIN)"
"$FLY" auth whoami >/dev/null 2>&1 || die "Not logged in to Fly. Run: $FLY auth login"

# ---------- cloudflare helpers ----------
cf() { # cf METHOD PATH [JSON]
  local method="$1" path="$2" data="${3:-}" out
  out="$(curl -sS -X "$method" "$CF_API$path" \
    -H "Authorization: Bearer $CF_API_TOKEN" -H "Content-Type: application/json" \
    ${data:+--data "$data"})" || die "Cloudflare API unreachable ($method $path)"
  if [[ "$(jq -r '.success' <<<"$out")" != "true" ]]; then
    die "Cloudflare API error on $method $path: $(jq -c '.errors' <<<"$out")"
  fi
  printf '%s' "$out"
}

ZONE_ID="${CF_ZONE_ID:-}"
zone_id() {
  [[ -n "$ZONE_ID" ]] && return
  ZONE_ID="$(cf GET "/zones?name=$DOMAIN" | jq -r '.result[0].id // empty')"
  [[ -n "$ZONE_ID" ]] || die "Zone $DOMAIN not found. Check the token's zone scope."
}

# upsert_record NAME TYPE CONTENT: ensures exactly one grey-cloud record of TYPE at NAME.
upsert_record() {
  local name="$1" type="$2" content="$3" existing ids first cur_content cur_proxied body
  # A/AAAA can't coexist with a CNAME at the same name.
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

  body="$(jq -nc --arg t "$type" --arg n "$name" --arg c "$content" --argjson ttl "$DNS_TTL" \
    '{type:$t,name:$n,content:$c,ttl:$ttl,proxied:false,comment:"forcedham target (managed by scripts/deploy.sh)"}')"
  existing="$(cf GET "/zones/$ZONE_ID/dns_records?type=$type&name=$name")"
  mapfile -t ids < <(jq -r '.result[].id' <<<"$existing")

  if [[ ${#ids[@]} -eq 0 ]]; then
    say "create $type $name -> $content (DNS only)"
    run cf POST "/zones/$ZONE_ID/dns_records" "$body" >/dev/null
    return
  fi
  first="${ids[0]}"
  cur_content="$(jq -r '.result[0].content' <<<"$existing")"
  cur_proxied="$(jq -r '.result[0].proxied' <<<"$existing")"
  if [[ "$cur_content" != "$content" || "$cur_proxied" != "false" ]]; then
    say "update $type $name: $cur_content (proxied=$cur_proxied) -> $content (DNS only)"
    run cf PUT "/zones/$ZONE_ID/dns_records/$first" "$body" >/dev/null
  else
    printf '%s   ok %s %s -> %s%s\n' "$c_dim" "$type" "$name" "$content" "$c_off"
  fi
  for id in "${ids[@]:1}"; do
    warn "removing extra $type record at $name ($id)"
    run cf DELETE "/zones/$ZONE_ID/dns_records/$id" >/dev/null
  done
}

# ---------- fly helpers ----------
fly_ips() { "$FLY" ips list -a "$FLY_APP" --json 2>/dev/null || echo '[]'; }
ip_of() { # ip_of v4|v6
  local want="$1"
  fly_ips | jq -r --arg w "$want" '
    [.[] | {t: ((.Type // .type) | ascii_downcase), a: (.Address // .address)}
         | select(.t | test("private") | not)
         | select(if $w == "v4" then (.t | test("v4")) else (.t == "v6") end)
         | {a, shared: (.t | test("shared"))}]
    | sort_by(.shared) | map(.a) | first // empty'   # prefer dedicated over shared
}
has_dedicated_v4() {
  fly_ips | jq -e '[.[] | ((.Type // .type) | ascii_downcase) | select(test("v4") and (test("shared|private") | not))] | length > 0' >/dev/null
}

ensure_app() {
  if "$FLY" status -a "$FLY_APP" >/dev/null 2>&1; then
    printf '%s   ok app %s exists%s\n' "$c_dim" "$FLY_APP" "$c_off"
  else
    say "create Fly app $FLY_APP (org $FLY_ORG)"
    run "$FLY" apps create "$FLY_APP" --org "$FLY_ORG" \
      || die "App create failed. Fly app names are global; set FLY_APP to something unique."
  fi
}

ensure_volume() {
  local n
  n="$("$FLY" volumes list -a "$FLY_APP" --json 2>/dev/null | jq '[.[] | select((.name // .Name) == "fh_data")] | length' || echo 0)"
  if [[ "${n:-0}" -gt 0 ]]; then
    printf '%s   ok volume fh_data%s\n' "$c_dim" "$c_off"
  else
    say "create volume fh_data (1 GB, $FLY_REGION)"
    run "$FLY" volumes create fh_data --size 1 --region "$FLY_REGION" -a "$FLY_APP" --yes
  fi
}

ensure_secrets() {
  local names key ops
  names="$("$FLY" secrets list -a "$FLY_APP" --json 2>/dev/null | jq -r '.[] | (.Name // .name)' || true)"
  if grep -qx ADMIN_KEY <<<"$names"; then
    printf '%s   ok ADMIN_KEY / OPS_PATH already set%s\n' "$c_dim" "$c_off"
    return
  fi
  key="${ADMIN_KEY:-$(openssl rand -base64 24 | tr -d '\n')}"
  ops="${OPS_PATH:-ops-$(openssl rand -hex 4)}"
  say "set ADMIN_KEY + OPS_PATH secrets (staged for deploy)"
  if dry; then
    printf '%s   [dry-run] %s secrets set --stage -a %s ADMIN_KEY=<generated> OPS_PATH=%s%s\n' "$c_dim" "$FLY" "$FLY_APP" "$ops" "$c_off" >&2
  else
    "$FLY" secrets set --stage -a "$FLY_APP" ADMIN_KEY="$key" OPS_PATH="$ops" >/dev/null
  fi
  if ! dry; then
    umask 077
    printf 'ADMIN_KEY=%s\nOPS_PATH=%s\nOPS_URL=https://%s/%s/login\n' "$key" "$ops" "$DOMAIN" "$ops" > .ops-credentials
    say "ops credentials saved to ./.ops-credentials (chmod 600, gitignored)"
  fi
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
  local v4 v6
  zone_id
  v4="$(ip_of v4)"; v6="$(ip_of v6)"
  if [[ -z "$v4" || -z "$v6" ]]; then
    dry && { warn "no Fly IPs yet (expected on a dry run of a fresh app); skipping DNS"; return; }
    die "Couldn't read Fly IPs (v4='$v4' v6='$v6'). Check: $FLY ips list -a $FLY_APP"
  fi
  for h in $HOSTS; do
    upsert_record "$h" A "$v4"
    upsert_record "$h" AAAA "$v6"
  done
}

ensure_certs() {
  for h in $HOSTS; do
    if "$FLY" certs show "$h" -a "$FLY_APP" >/dev/null 2>&1; then
      printf '%s   ok cert requested for %s%s\n' "$c_dim" "$h" "$c_off"
    else
      say "request TLS cert for $h"
      run "$FLY" certs add "$h" -a "$FLY_APP" >/dev/null
    fi
  done
}

verify() {
  { dry || [[ "${SKIP_VERIFY:-0}" == 1 ]]; } && return
  say "waiting for https://$DOMAIN/healthz (DNS + cert issuance can take a few minutes)"
  for i in $(seq 1 30); do
    if [[ "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "https://$DOMAIN/healthz" || true)" == 200 ]]; then
      say "live: https://$DOMAIN  (server banner: $(curl -sI "https://$DOMAIN/" | awk -F': ' 'tolower($1)=="server"{print $2}' | tr -d '\r'))"
      return
    fi
    sleep 10
  done
  warn "not answering yet. Check: $FLY certs show $DOMAIN -a $FLY_APP"
}

status() {
  zone_id
  say "Fly IPs"; fly_ips | jq -r '.[] | "   \(.Type // .type)\t\(.Address // .address)"'
  say "Cloudflare records"
  for h in $HOSTS; do
    cf GET "/zones/$ZONE_ID/dns_records?name=$h" | jq -r '.result[] | "   \(.type)\t\(.name)\t\(.content)\tproxied=\(.proxied)"'
  done
  say "Certs"; "$FLY" certs list -a "$FLY_APP" 2>/dev/null || true
}

dry && warn "DRY RUN: nothing will be changed"
case "$CMD" in
  deploy) ensure_app; ensure_volume; ensure_secrets; deploy_app; ensure_ips; sync_dns; ensure_certs; verify
          if [[ -f .ops-credentials ]]; then say "ops dashboard: $(sed -n 's/^OPS_URL=//p' .ops-credentials)"; fi ;;
  dns)    ensure_ips; sync_dns; ensure_certs; verify ;;
  status) status ;;
  *)      die "usage: $0 [deploy|dns|status]" ;;
esac
