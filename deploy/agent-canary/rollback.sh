#!/usr/bin/env bash
# Restore the exact Traefik setup captured by deploy.sh before it changed
# anything. Other route files are never touched.
#
# Usage:
#   rollback.sh                 Restore the most recent snapshot.
#   rollback.sh --backup DIR    Restore a specific snapshot.
set -Eeuo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
source "$SCRIPT_DIR/lib.sh"

BACKUP=""

usage() {
  cat <<EOF
Usage: $0 [--backup DIR]

  --backup DIR  Restore this snapshot instead of $BACKUP_ROOT/latest.

The snapshot restores the Traefik compose file and static configuration, removes
the agent-canary.yaml route file (or restores it if it existed before), stops
the collector container, and recreates Traefik. Secrets and callback data under
$STATE_DIR are left in place.

Before changing the host it disables the engine-managed canary through
$CLOUD_LOCAL_URL, so the engine regenerates its routes without the plugin. It
aborts if the engine canary state cannot be read.
EOF
}

while (( $# > 0 )); do
  case "$1" in
    --backup)
      shift
      [[ $# -gt 0 ]] || die "--backup requires a directory"
      BACKUP="$1"
      shift
      ;;
    --backup=*)
      BACKUP="${1#*=}"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "unknown argument: $1"
      ;;
  esac
done

require_root
require_commands docker curl cp mv cmp sha256sum install readlink grep jq tr

if [[ -z "$BACKUP" ]]; then
  [[ -L "$BACKUP_ROOT/latest" ]] || die "no rollback snapshot found at $BACKUP_ROOT/latest"
  BACKUP="$(readlink -f "$BACKUP_ROOT/latest")"
fi
[[ -d "$BACKUP" ]] || die "rollback snapshot not found: $BACKUP"
[[ -f "$BACKUP/docker-compose.yaml" ]] || die "snapshot is missing docker-compose.yaml"
[[ -f "$BACKUP/traefik.yaml" ]] || die "snapshot is missing traefik.yaml"
[[ -f "$BACKUP/manifest.sha256" ]] || die "snapshot is missing manifest.sha256"

if ! ( cd "$BACKUP" && sha256sum -c --quiet manifest.sha256 ); then
  die "snapshot integrity check failed; refusing to restore $BACKUP"
fi

if [[ -f "$BACKUP/meta.env" ]]; then
  # shellcheck disable=SC1090
  source "$BACKUP/meta.env"
fi

route_existed="${ROUTE_EXISTED:-0}"

# The current engine generates the canary middleware/callback route itself.
# Disable it before removing the host plugin; otherwise the engine would keep
# writing routes that reference the missing plugin after this rollback.
disable_engine_canary() {
  [[ -f "$CLOUD_TOKEN_FILE" ]] ||
    die "engine token not found at $CLOUD_TOKEN_FILE; cannot safely disable the engine canary"
  local token response code result enabled active
  token="$(tr -d '\r\n' < "$CLOUD_TOKEN_FILE")"
  response="$(mktemp)"
  code="$(curl -sS --max-time 5 -H "Authorization: Bearer $token" \
    -o "$response" -w '%{http_code}' \
    "$CLOUD_LOCAL_URL/admin/canary" 2>/dev/null || true)"
  if [[ "$code" == "404" ]]; then
    rm -f "$response"
    log "engine has no canary setup endpoint (legacy engine); nothing to disable"
    return 0
  fi
  if [[ "$code" != "200" ]]; then
    rm -f "$response"
    die "could not read engine canary state from $CLOUD_LOCAL_URL (HTTP ${code:-none}); start the engine or disable canary from Dashboard > Canary before host rollback"
  fi
  enabled="$(jq -r '.settings.enabled // false' "$response")"
  active="$(jq -r '.active // false' "$response")"
  rm -f "$response"
  if [[ "$enabled" != "true" && "$active" != "true" ]]; then
    log "engine canary is already disabled"
    return 0
  fi
  result="$(mktemp)"
  code="$(curl -sS --max-time 15 -X PUT \
    -H "Authorization: Bearer $token" \
    -H 'Content-Type: application/json' \
    -d '{"enabled":false}' \
    -o "$result" -w '%{http_code}' \
    "$CLOUD_LOCAL_URL/admin/canary/settings" 2>/dev/null || true)"
  if [[ "$code" != "200" ]] || ! jq -e '.settings.enabled == false' "$result" >/dev/null 2>&1; then
    cat "$result" >&2 || true
    rm -f "$result"
    die "could not disable engine canary (HTTP ${code:-none}); refusing to remove the host plugin"
  fi
  rm -f "$result"
  log "engine canary disabled; routes regenerate without the plugin"
}

disable_engine_canary

log "restoring Traefik setup from $BACKUP"

# Remove the trap router first so the dynamic file provider stops using it
# immediately. A route file that existed before the deployment is restored.
if [[ "$route_existed" == "1" && -f "$BACKUP/routes/agent-canary.yaml" ]]; then
  restore_file_atomically "$BACKUP/routes/agent-canary.yaml" "$ROUTE_FILE"
  log "restored pre-existing route file $ROUTE_FILE"
else
  rm -f "$ROUTE_FILE" "${ROUTE_FILE}.agent-canary.tmp"
  log "removed $ROUTE_FILE"
fi

stop_collector

restore_file_atomically "$BACKUP/traefik.yaml" "$TRAEFIK_CONFIG" ||
  die "could not restore $TRAEFIK_CONFIG"
restore_file_atomically "$BACKUP/docker-compose.yaml" "$COMPOSE_FILE" ||
  die "could not restore $COMPOSE_FILE"
cmp -s "$BACKUP/traefik.yaml" "$TRAEFIK_CONFIG" ||
  die "restored $TRAEFIK_CONFIG does not match the snapshot"
cmp -s "$BACKUP/docker-compose.yaml" "$COMPOSE_FILE" ||
  die "restored $COMPOSE_FILE does not match the snapshot"

traefik_compose config -q || die "restored compose configuration is invalid"
if grep -Fq "$PLUGIN_CONTAINER_PATH" "$COMPOSE_FILE"; then
  die "restored compose file still references $PLUGIN_CONTAINER_PATH"
fi

log "recreating $TRAEFIK_SERVICE with the restored configuration"
traefik_compose up -d --force-recreate --no-build --pull never "$TRAEFIK_SERVICE" ||
  die "could not recreate Traefik with the restored configuration"

if ! wait_for_traefik "$TRAEFIK_WAIT_SECONDS"; then
  traefik_compose logs --tail 100 "$TRAEFIK_SERVICE" >&2 2>&1 || true
  die "Traefik did not become healthy after rollback"
fi

if [[ -n "${TRAEFIK_IMAGE_ID:-}" ]]; then
  image="$(traefik_image_id)"
  [[ "$image" == "$TRAEFIK_IMAGE_ID" ]] ||
    die "Traefik image changed during rollback (before $TRAEFIK_IMAGE_ID, after $image)"
fi

if [[ -n "${BASELINE_ROOT_STATUS:-}" && "$BASELINE_ROOT_STATUS" != "000" ]]; then
  root="$(https_status "$TARGET_HOST" /)"
  if [[ "$root" == "000" || -z "$root" ]]; then
    die "target host $TARGET_HOST is not being served after rollback"
  fi
  if [[ "$root" != "$BASELINE_ROOT_STATUS" ]]; then
    warn "https://$TARGET_HOST/ returned HTTP $BASELINE_ROOT_STATUS before the deployment and $root after rollback"
  fi
fi

log "rollback complete: Traefik is running the pre-deployment configuration"
log "snapshot: $BACKUP"
log "collector stopped; callback/secret files remain in $STATE_DIR"
