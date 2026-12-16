#!/usr/bin/env bash
# Verify that the running Traefik image can load and execute the local plugin.
#
# The check starts a disposable Traefik container on a loopback-only high port.
# It does not touch the production Traefik container, its configuration or its
# published ports.
set -Eeuo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
source "$SCRIPT_DIR/lib.sh"

CONTAINER="agent-canary-preflight-$$"
TMP=""
CLEANED=0

cleanup() {
  local rc=$?
  if [[ "$CLEANED" == 1 ]]; then return 0; fi
  CLEANED=1
  trap - EXIT INT TERM
  set +e
  if docker inspect "$CONTAINER" >/dev/null 2>&1; then
    docker rm -f "$CONTAINER" >/dev/null 2>&1
  fi
  if [[ -n "$TMP" && -d "$TMP" ]]; then
    rm -rf "$TMP"
  fi
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

case "${1:-}" in
  -h|--help)
    cat <<EOF
Usage: $0

Start a disposable Traefik container using the same image as the running
production container, load the local Agent Canary plugin and request its decoy
/.env response over 127.0.0.1. No production configuration is changed.

Environment:
  PREFLIGHT_PORT  Optional local port (default: first free port in 18081-18090)
EOF
    exit 0
    ;;
  "")
    ;;
  *)
    die "unknown argument: $1"
    ;;
esac

require_root
require_commands docker curl ss
traefik_running || die "the production traefik container is not running"

image="$(traefik_image_id)"
[[ -n "$image" ]] || die "could not determine the running Traefik image"
[[ -f "$PLUGIN_DIR/go.mod" && -f "$PLUGIN_DIR/agentcanary.go" ]] ||
  die "plugin source not found in $PLUGIN_DIR"

port="${PREFLIGHT_PORT:-}"
if [[ -z "$port" ]]; then
  for candidate in {18081..18090}; do
    if ! ss -ltnH "sport = :$candidate" 2>/dev/null | grep -q .; then
      port="$candidate"
      break
    fi
  done
fi
[[ -n "$port" ]] || die "no free local port in 18081-18090 for the preflight"
if ss -ltnH "sport = :$port" 2>/dev/null | grep -q .; then
  die "preflight port $port is already in use"
fi

TMP="$(mktemp -d "${TMPDIR:-/tmp}/agent-canary-preflight.XXXXXX")"
chmod 700 "$TMP"
mkdir -p "$TMP/routes"

cat > "$TMP/traefik.yaml" <<EOF
entryPoints:
  preflight:
    address: ":$port"
providers:
  file:
    directory: /preflight/routes
experimental:
  localPlugins:
    agent-canary:
      moduleName: $PLUGIN_MODULE
EOF

cat > "$TMP/routes/preflight.yaml" <<'EOF'
http:
  routers:
    agent-canary-preflight:
      rule: Host(`preflight.localhost`) && Path(`/.env`)
      entryPoints:
        - preflight
      service: noop@internal
      middlewares:
        - agent-canary
      priority: 5000
  middlewares:
    agent-canary:
      plugin:
        agent-canary:
          mode: decoy
EOF

chmod 600 "$TMP/traefik.yaml" "$TMP/routes/preflight.yaml"

log "starting disposable Traefik ($image) on 127.0.0.1:$port"
docker run -d --name "$CONTAINER" --pull never \
  --label agent-canary.preflight=true \
  --publish "127.0.0.1:${port}:${port}" \
  --volume "$PLUGIN_DIR:$PLUGIN_CONTAINER_PATH:ro" \
  --volume "$TMP:/preflight:ro" \
  "$image" --configFile=/preflight/traefik.yaml >/dev/null

deadline=$(( SECONDS + 30 ))
while (( SECONDS < deadline )); do
  code="$(curl -sS --connect-timeout 2 --max-time 3 \
    -H 'Host: preflight.localhost' -o "$TMP/body" -w '%{http_code}' \
    "http://127.0.0.1:${port}/.env" 2>/dev/null || true)"
  if [[ "$code" == "200" ]] && grep -q 'canary-not-a-real-db-password' "$TMP/body"; then
    log "plugin preflight passed"
    exit 0
  fi
  if [[ "$(docker inspect -f '{{.State.Running}}' "$CONTAINER" 2>/dev/null || true)" != "true" ]]; then
    break
  fi
  sleep 1
done

error "plugin preflight failed"
docker logs "$CONTAINER" >&2 2>&1 || true
exit 1
