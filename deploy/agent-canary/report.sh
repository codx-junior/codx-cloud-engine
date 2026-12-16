#!/usr/bin/env bash
# Read-only CLI view of the engine-managed Agent Canary stats.
#
# The console's Dashboard > Canary page is the primary view. This helper is
# useful over SSH and reads the engine's local admin API with var/token.
set -Eeuo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
source "$SCRIPT_DIR/lib.sh"

RANGE="${RANGE:-24h}"
LIMIT="${LIMIT:-15}"

while (( $# > 0 )); do
  case "$1" in
    --range|--since)
      option="$1"
      shift
      [[ $# -gt 0 ]] || die "$option requires one of 1h, 6h, 24h, 7d"
      RANGE="$1"
      shift
      ;;
    --limit)
      shift
      [[ $# -gt 0 ]] || die "--limit requires a positive integer"
      LIMIT="$1"
      shift
      ;;
    -h|--help)
      cat <<EOF
Usage: $0 [--range 1h|6h|24h|7d] [--limit N]

  --range   Stats window; also accepted as --since (default: $RANGE)
  --limit   Recent hits/callbacks to print (default: $LIMIT)
EOF
      exit 0
      ;;
    *)
      die "unknown argument: $1"
      ;;
  esac
done

case "$RANGE" in
  1h|6h|24h|7d) ;;
  *) die "--range must be one of 1h, 6h, 24h, 7d" ;;
esac
[[ "$LIMIT" =~ ^[0-9]+$ && "$LIMIT" -gt 0 ]] || die "limit must be a positive integer"

require_root
require_commands curl jq tr
[[ -f "$CLOUD_TOKEN_FILE" ]] || die "engine token not found at $CLOUD_TOKEN_FILE"
token="$(tr -d '\r\n' < "$CLOUD_TOKEN_FILE")"
data="$(curl -fsS --max-time 15 \
  -H "Authorization: Bearer $token" \
  "$CLOUD_LOCAL_URL/admin/canary/stats?range=$RANGE")" ||
  die "could not read canary stats from $CLOUD_LOCAL_URL"

printf 'Engine canary · %s window · %s\n\n' "$RANGE" "$CLOUD_LOCAL_URL"
printf '%s' "$data" | jq -r '
  "trap responses: \(.totals.trap_hits)   callbacks: \(.totals.callbacks)   conversion: \(if .totals.conversion == null then "—" else ((.totals.conversion * 1000 | round) / 10 | tostring) + "%" end)",
  "suspected AI flag: \(.totals.suspected_ai)   late callbacks: \(.totals.late_callbacks)   hosts hit: \(.totals.hosts)",
  "",
  "TRAPS",
  (.traps[] | [.name, (.hits | tostring), (.callbacks | tostring), (.suspected_ai | tostring)] | @tsv),
  ""
'

printf '%s' "$data" | jq -r --argjson limit "$LIMIT" '
  "RECENT TRAP RESPONSES",
  (.recent_hits[:$limit][] | [.at, .host, .path, .trap, .client_ip, (if .bot then "bot-like" else "other" end)] | @tsv),
  "",
  "RECENT CALLBACKS",
  (.recent_callbacks[:$limit][] | [.received_at, .trap, .request_id, (if .suspected_ai then "suspected AI" else "-" end), .user_agent, (.forwarded_for // .source_ip // "-")] | @tsv),
  "",
  "A callback is instruction-following evidence, not a confirmed bot or AI identity."
'
