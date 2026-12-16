#!/usr/bin/env bash
# Deploy the Agent Canary Traefik middleware to the codx-junior-cloud edge.
#
# Before changing anything it snapshots the current Traefik compose file, the
# Traefik static configuration and the trap-route state. If the new Traefik
# does not become healthy, or the trap/callback verification fails, the EXIT
# trap invokes rollback.sh with that snapshot.
set -Eeuo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
source "$SCRIPT_DIR/lib.sh"

MODE="deploy"
SUCCESS=0
CLEANED=0
MUTATED=0
COLLECTOR_STARTED=0
BACKUP_DIR=""
TRAEFIK_IMAGE_ID=""
BASELINE_ROOT_STATUS=""
TRAP_BODY=""

usage() {
  cat <<EOF
Usage: $0 [--check]

  (no args)  Deploy Agent Canary with an automatic rollback on failure.
  --check    Run read-only checks and the disposable plugin preflight only.
             No production configuration is changed.

All paths have overridable defaults in lib.sh. The default target is
https://$TARGET_HOST/ and the callback host is $CANARY_HOST.
EOF
}

cleanup() {
  local rc=$?
  if [[ "$CLEANED" == 1 ]]; then return 0; fi
  CLEANED=1
  trap - EXIT INT TERM
  set +e
  if [[ "$SUCCESS" == 1 ]]; then
    return "$rc"
  fi

  error "deployment failed (exit $rc)"
  if [[ "$MUTATED" == 1 ]]; then
    if [[ -n "$BACKUP_DIR" && -d "$BACKUP_DIR" ]]; then
      warn "restoring the Traefik setup captured in $BACKUP_DIR"
      if "$SCRIPT_DIR/rollback.sh" --backup "$BACKUP_DIR"; then
        warn "automatic rollback completed"
      else
        error "AUTOMATIC ROLLBACK FAILED. Manual recovery is required."
        error "Rollback snapshot: $BACKUP_DIR"
        rc=1
      fi
    else
      error "no rollback snapshot is available"
      rc=1
    fi
  elif [[ "$COLLECTOR_STARTED" == 1 ]]; then
    warn "stopping the collector started for this failed attempt"
    stop_collector
  fi
  exit 1
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

run_checks() {
  require_root
  require_commands docker curl openssl jq python3 sha256sum install ss awk sed grep find sort date ln cp mv tr

  [[ -f "$COMPOSE_FILE" ]] || die "compose file not found: $COMPOSE_FILE"
  [[ -f "$TRAEFIK_CONFIG" ]] || die "Traefik config not found: $TRAEFIK_CONFIG"
  [[ -d "$ROUTE_DIR" ]] || die "route directory not found: $ROUTE_DIR"
  [[ -d "$PLUGIN_DIR" ]] || die "plugin source not found: $PLUGIN_DIR"

  local file
  for file in go.mod .traefik.yml agentcanary.go traps.go collector/server.mjs collector/lib.mjs; do
    [[ -f "$PLUGIN_DIR/$file" ]] || die "plugin file not found: $PLUGIN_DIR/$file"
  done

  docker compose version >/dev/null 2>&1 || die "docker compose is required"
  traefik_running || die "the production traefik container is not running"
  TRAEFIK_IMAGE_ID="$(traefik_image_id)"
  [[ -n "$TRAEFIK_IMAGE_ID" ]] || die "could not determine the running Traefik image"

  local project
  project="$(traefik_project_from_container)"
  if [[ -n "$project" && "$project" != "$TRAEFIK_PROJECT" ]]; then
    die "Traefik compose project mismatch: container uses '$project', script uses '$TRAEFIK_PROJECT'"
  fi

  # The engine owns canary route generation now. This kit only installs the
  # host prerequisites and then enables the engine canary through its admin
  # API. No dynamic route overlay is installed.
  [[ -f "$CLOUD_TOKEN_FILE" ]] ||
    die "engine token not found at $CLOUD_TOKEN_FILE; install/start the engine with canary support first"
  local cloud_token response http_code enabled active
  cloud_token="$(tr -d '\r\n' < "$CLOUD_TOKEN_FILE")"
  response="$(mktemp)"
  http_code="$(curl -sS --max-time 5 -H "Authorization: Bearer $cloud_token" \
    -o "$response" -w '%{http_code}' \
    "$CLOUD_LOCAL_URL/admin/canary" 2>/dev/null || true)"
  if [[ "$http_code" == "404" ]]; then
    rm -f "$response"
    die "engine at $CLOUD_LOCAL_URL has no canary setup endpoint; update the engine before running this installer"
  fi
  if [[ "$http_code" != "200" ]]; then
    rm -f "$response"
    die "could not read engine canary state from $CLOUD_LOCAL_URL (HTTP ${http_code:-none}); is the engine running?"
  fi
  enabled="$(jq -r '.settings.enabled // false' "$response")"
  active="$(jq -r '.active // false' "$response")"
  jq -e --arg host "$TARGET_HOST" \
    '(.coverage.servers + .coverage.custom_routes + .coverage.admin_hosts) | index($host) != null' \
    "$response" >/dev/null ||
    { rm -f "$response"; die "TARGET_HOST $TARGET_HOST is not covered by the engine canary"; }
  rm -f "$response"
  if [[ "$enabled" == "true" || "$active" == "true" ]]; then
    die "engine-managed canary is already enabled; it is already serving every generated host. Use Dashboard > Canary."
  fi

  traefik_compose config -q || die "the current Traefik compose configuration is invalid"
  docker image inspect "$COLLECTOR_IMAGE" >/dev/null 2>&1 ||
    die "collector image '$COLLECTOR_IMAGE' is not present; pull it before the deployment window"

  if grep -qE '^[[:space:]]*experimental:' "$TRAEFIK_CONFIG"; then
    die "$TRAEFIK_CONFIG already contains an experimental block; this kit only handles a clean first install"
  fi
  if grep -Fq "$PLUGIN_CONTAINER_PATH" "$COMPOSE_FILE"; then
    die "$COMPOSE_FILE already references $PLUGIN_CONTAINER_PATH"
  fi
  [[ ! -e "$ROUTE_FILE" ]] || die "$ROUTE_FILE already exists"
  if docker inspect "$COLLECTOR_CONTAINER" >/dev/null 2>&1; then
    die "collector container '$COLLECTOR_CONTAINER' already exists"
  fi
  if ss -ltnH "sport = :$COLLECTOR_PORT" 2>/dev/null | grep -q .; then
    die "collector port $COLLECTOR_PORT is already in use"
  fi

  case "$COLLECTOR_BIND" in
    0.0.0.0|::|"") die "COLLECTOR_BIND must be a specific private address" ;;
  esac
  [[ "$TARGET_HOST" != "$CANARY_HOST" ]] || die "TARGET_HOST and CANARY_HOST must be different"

  local code
  code="$(https_status "$HEALTH_HOST" /)"
  [[ -n "$code" && "$code" != "000" ]] ||
    die "current Traefik is not answering HTTPS for $HEALTH_HOST (HTTP ${code:-none})"

  BASELINE_ROOT_STATUS="$(curl -sS --max-time 10 -o /dev/null -w '%{http_code}' \
    "https://$TARGET_HOST/" 2>/dev/null || true)"
  [[ "$BASELINE_ROOT_STATUS" =~ ^[0-9]{3}$ && "$BASELINE_ROOT_STATUS" != "000" ]] ||
    die "cannot reach https://$TARGET_HOST/ before deployment (HTTP ${BASELINE_ROOT_STATUS:-none})"

  if command -v getent >/dev/null 2>&1; then
    getent hosts "$CANARY_HOST" >/dev/null 2>&1 ||
      warn "$CANARY_HOST does not resolve; the callback hostname will not be reachable"
  fi

  log "pre-checks passed (Traefik image $TRAEFIK_IMAGE_ID; $TARGET_HOST / -> HTTP $BASELINE_ROOT_STATUS)"
}

backup_current_setup() {
  local timestamp route_existed=0 project
  timestamp="$(date -u +%Y%m%dT%H%M%SZ)"
  BACKUP_DIR="$BACKUP_ROOT/$timestamp"
  [[ ! -e "$BACKUP_DIR" ]] || die "backup directory already exists: $BACKUP_DIR"

  install -d -m 700 "$BACKUP_ROOT" "$BACKUP_DIR"
  cp -a "$COMPOSE_FILE" "$BACKUP_DIR/docker-compose.yaml"
  cp -a "$TRAEFIK_CONFIG" "$BACKUP_DIR/traefik.yaml"
  install -d -m 700 "$BACKUP_DIR/routes"
  if [[ -e "$ROUTE_FILE" ]]; then
    cp -a "$ROUTE_FILE" "$BACKUP_DIR/routes/agent-canary.yaml"
    route_existed=1
  fi
  find "$ROUTE_DIR" -maxdepth 1 -type f -printf '%f\n' | sort > "$BACKUP_DIR/routes.list"
  docker inspect "$TRAEFIK_CONTAINER" > "$BACKUP_DIR/traefik-container.json"
  printf '%s\n' "$TRAEFIK_IMAGE_ID" > "$BACKUP_DIR/traefik-image.id"
  project="$(traefik_project_from_container)"
  project="${project:-$TRAEFIK_PROJECT}"

  {
    printf 'BACKUP_TS=%q\n' "$timestamp"
    printf 'ROUTE_EXISTED=%q\n' "$route_existed"
    printf 'TRAEFIK_IMAGE_ID=%q\n' "$TRAEFIK_IMAGE_ID"
    printf 'TRAEFIK_PROJECT=%q\n' "$project"
    printf 'TRAEFIK_CONTAINER=%q\n' "$TRAEFIK_CONTAINER"
    printf 'TRAEFIK_SERVICE=%q\n' "$TRAEFIK_SERVICE"
    printf 'DOCKER_DIR=%q\n' "$DOCKER_DIR"
    printf 'PLUGIN_DIR=%q\n' "$PLUGIN_DIR"
    printf 'PLUGIN_MODULE=%q\n' "$PLUGIN_MODULE"
    printf 'PLUGIN_CONTAINER_PATH=%q\n' "$PLUGIN_CONTAINER_PATH"
    printf 'STATE_DIR=%q\n' "$STATE_DIR"
    printf 'COMPOSE_FILE=%q\n' "$COMPOSE_FILE"
    printf 'TRAEFIK_CONFIG=%q\n' "$TRAEFIK_CONFIG"
    printf 'ROUTE_DIR=%q\n' "$ROUTE_DIR"
    printf 'ROUTE_FILE=%q\n' "$ROUTE_FILE"
    printf 'COLLECTOR_PROJECT=%q\n' "$COLLECTOR_PROJECT"
    printf 'COLLECTOR_CONTAINER=%q\n' "$COLLECTOR_CONTAINER"
    printf 'COLLECTOR_IMAGE=%q\n' "$COLLECTOR_IMAGE"
    printf 'COLLECTOR_BIND=%q\n' "$COLLECTOR_BIND"
    printf 'COLLECTOR_PORT=%q\n' "$COLLECTOR_PORT"
    printf 'COLLECTOR_COMPOSE=%q\n' "$COLLECTOR_COMPOSE"
    printf 'COLLECTOR_ENV=%q\n' "$COLLECTOR_ENV"
    printf 'COLLECTOR_SOURCE=%q\n' "$COLLECTOR_SOURCE"
    printf 'TARGET_HOST=%q\n' "$TARGET_HOST"
    printf 'CANARY_HOST=%q\n' "$CANARY_HOST"
    printf 'BASELINE_ROOT_STATUS=%q\n' "$BASELINE_ROOT_STATUS"
    printf 'HEALTH_HOST=%q\n' "$HEALTH_HOST"
    printf 'CERT_RESOLVER=%q\n' "$CERT_RESOLVER"
  } > "$BACKUP_DIR/meta.env"
  chmod 600 "$BACKUP_DIR/meta.env"

  (
    cd "$BACKUP_DIR"
    {
      sha256sum docker-compose.yaml traefik.yaml routes.list traefik-container.json traefik-image.id meta.env
      if [[ -f routes/agent-canary.yaml ]]; then
        sha256sum routes/agent-canary.yaml
      fi
    } > manifest.sha256
  )

  ln -sfn "$BACKUP_DIR" "$BACKUP_ROOT/latest"
  log "saved rollback snapshot: $BACKUP_DIR"
}

render_collector_compose() {
  sed \
    -e "s|__COLLECTOR_IMAGE__|${COLLECTOR_IMAGE}|g" \
    -e "s|__COLLECTOR_CONTAINER__|${COLLECTOR_CONTAINER}|g" \
    -e "s|__COLLECTOR_ENV__|${COLLECTOR_ENV}|g" \
    -e "s|__COLLECTOR_BIND__|${COLLECTOR_BIND}|g" \
    -e "s|__COLLECTOR_PORT__|${COLLECTOR_PORT}|g" \
    -e "s|__COLLECTOR_CONTAINER_PORT__|${COLLECTOR_CONTAINER_PORT}|g" \
    -e "s|__COLLECTOR_SOURCE__|${COLLECTOR_SOURCE}|g" \
    -e "s|__STATE_DIR__|${STATE_DIR}|g" \
    "$SCRIPT_DIR/collector-compose.yaml.in" > "$COLLECTOR_COMPOSE"
  chmod 600 "$COLLECTOR_COMPOSE"
  if grep -qE '__[A-Z][A-Z0-9_]*__' "$COLLECTOR_COMPOSE"; then
    die "unreplaced placeholder remains in $COLLECTOR_COMPOSE"
  fi
}

prepare_state() {
  install -d -m 700 "$STATE_DIR"
  chmod 700 "$STATE_DIR"

  if [[ ! -s "$STATE_DIR/signing.secret" ]]; then
    openssl rand -hex 32 | tr -d '\n' > "$STATE_DIR/signing.secret"
  fi
  if [[ ! -s "$STATE_DIR/admin.token" ]]; then
    openssl rand -hex 32 | tr -d '\n' > "$STATE_DIR/admin.token"
  fi
  chmod 600 "$STATE_DIR/signing.secret" "$STATE_DIR/admin.token"

  local signing admin
  signing="$(tr -d '\r\n' < "$STATE_DIR/signing.secret")"
  admin="$(tr -d '\r\n' < "$STATE_DIR/admin.token")"
  [[ ${#signing} -ge 16 ]] || die "signing secret must be at least 16 bytes"
  [[ ${#admin} -ge 16 ]] || die "admin token must be at least 16 bytes"

  {
    printf 'CANARY_SIGNING_SECRET=%s\n' "$signing"
    printf 'CANARY_ADMIN_TOKEN=%s\n' "$admin"
  } > "$COLLECTOR_ENV"
  chmod 600 "$COLLECTOR_ENV"

  render_collector_compose
  collector_compose config -q || die "rendered collector compose configuration is invalid"
  log "prepared secrets and collector configuration in $STATE_DIR"
}

start_collector() {
  COLLECTOR_STARTED=1
  log "starting collector container $COLLECTOR_CONTAINER"
  collector_compose up -d --pull never

  local deadline=$(( SECONDS + COLLECTOR_WAIT_SECONDS ))
  local status
  while (( SECONDS < deadline )); do
    if curl -fsS --connect-timeout 2 --max-time 3 \
      "http://${COLLECTOR_BIND}:${COLLECTOR_PORT}/healthz" >/dev/null 2>&1; then
      log "collector healthy at http://${COLLECTOR_BIND}:${COLLECTOR_PORT}"
      return 0
    fi
    status="$(docker inspect -f '{{.State.Status}}' "$COLLECTOR_CONTAINER" 2>/dev/null || true)"
    case "$status" in
      exited|dead|restarting) break ;;
    esac
    sleep 1
  done

  if docker inspect "$COLLECTOR_CONTAINER" >/dev/null 2>&1; then
    docker logs "$COLLECTOR_CONTAINER" >&2 2>&1 || true
  fi
  die "collector did not become healthy"
}

apply_configuration() {
  log "adding the plugin bind mount to $COMPOSE_FILE"
  python3 "$SCRIPT_DIR/patch-compose.py" "$COMPOSE_FILE" "$PLUGIN_DIR" "$PLUGIN_CONTAINER_PATH"
  traefik_compose config -q || die "compose configuration is invalid after adding the plugin mount"

  if grep -qE '^[[:space:]]*experimental:' "$TRAEFIK_CONFIG"; then
    die "$TRAEFIK_CONFIG gained an experimental block while the deployment was running"
  fi
  log "adding the localPlugins declaration to $TRAEFIK_CONFIG"
  cat >> "$TRAEFIK_CONFIG" <<EOF

# agent-canary: local Traefik plugin managed by cloud/deploy/agent-canary
experimental:
  localPlugins:
    agent-canary:
      moduleName: $PLUGIN_MODULE
EOF

  grep -Fq "$PLUGIN_CONTAINER_PATH" "$COMPOSE_FILE" ||
    die "plugin mount is missing from $COMPOSE_FILE after patching"
  grep -Fq "moduleName: $PLUGIN_MODULE" "$TRAEFIK_CONFIG" ||
    die "localPlugins declaration is missing from $TRAEFIK_CONFIG"
}

recreate_traefik() {
  log "recreating $TRAEFIK_SERVICE; this briefly interrupts the production edge"
  traefik_compose up -d --force-recreate --no-build --pull never "$TRAEFIK_SERVICE"

  if ! wait_for_traefik "$TRAEFIK_WAIT_SECONDS"; then
    traefik_compose logs --tail 100 "$TRAEFIK_SERVICE" >&2 2>&1 || true
    die "Traefik did not become healthy after the restart"
  fi

  local image root
  image="$(traefik_image_id)"
  [[ "$image" == "$TRAEFIK_IMAGE_ID" ]] ||
    die "Traefik image changed during deployment (before $TRAEFIK_IMAGE_ID, after $image)"

  root="$(https_status "$TARGET_HOST" /)"
  if [[ -z "$root" || "$root" == "000" ]]; then
    die "target host $TARGET_HOST is not being served after the restart"
  fi
  if [[ "$root" != "$BASELINE_ROOT_STATUS" ]]; then
    warn "https://$TARGET_HOST/ returned HTTP $BASELINE_ROOT_STATUS before the restart and $root after it"
  fi
  log "Traefik healthy after restart (https://$TARGET_HOST/ -> HTTP $root)"
}

wait_for_trap_response() {
  local deadline=$(( SECONDS + ROUTE_WAIT_SECONDS ))
  local response code
  while (( SECONDS < deadline )); do
    response="$(curl -ksS --connect-timeout 3 --max-time 15 \
      --resolve "$TARGET_HOST:443:127.0.0.1" \
      -w $'\n%{http_code}' "https://$TARGET_HOST/.env" 2>/dev/null || true)"
    code="${response##*$'\n'}"
    if [[ "$code" == "200" ]] && [[ "$response" == *"canary-not-a-real-db-password"* ]] &&
      [[ "$response" == *"/hit/"* ]]; then
      TRAP_BODY="${response%$'\n'*}"
      return 0
    fi
    sleep 1
  done
  return 1
}

verify_callback() {
  local callback token request_id code admin events
  callback="$(printf '%s\n' "$TRAP_BODY" |
    grep -oE 'https://[^[:space:]]+/hit/[A-Za-z0-9._-]+' | head -n 1 || true)"
  [[ "$callback" == "https://$CANARY_HOST/hit/"* ]] ||
    die "trap response did not contain the expected $CANARY_HOST callback URL"

  token="${callback##*/}"
  log "following the signed callback through the local edge"
  code=""
  local deadline=$(( SECONDS + 60 ))
  while (( SECONDS < deadline )); do
    # Do not use -k here: the callback host must have a trusted certificate
    # before a reader can be expected to follow the HTTPS URL.
    code="$(curl -sS --connect-timeout 3 --max-time 20 \
      --resolve "$CANARY_HOST:443:127.0.0.1" -o /dev/null -w '%{http_code}' \
      "$callback" 2>/dev/null || true)"
    if [[ "$code" == "204" ]]; then break; fi
    sleep 1
  done
  [[ "$code" == "204" ]] || die "callback route did not return 204 (got ${code:-none})"

  request_id="$(python3 - "$token" <<'PY'
import base64
import json
import sys

payload = sys.argv[1].split(".", 1)[0]
payload += "=" * (-len(payload) % 4)
print(json.loads(base64.urlsafe_b64decode(payload))["id"])
PY
)" || die "could not decode the callback token"
  [[ -n "$request_id" ]] || die "callback token did not contain a request id"

  admin="$(tr -d '\r\n' < "$STATE_DIR/admin.token")"
  events="$(curl -fsS --connect-timeout 3 --max-time 10 \
    -H "Authorization: Bearer $admin" \
    "http://${COLLECTOR_BIND}:${COLLECTOR_PORT}/admin/events")" ||
    die "could not read the collector event list"
  printf '%s' "$events" |
    jq -e --arg id "$request_id" 'any(.events[]; .requestId == $id)' >/dev/null ||
    die "collector did not record callback event $request_id"

  log "trap/callback end-to-end check passed (test request $request_id)"
}

enable_engine_canary() {
  local token payload response code
  token="$(tr -d '\r\n' < "$CLOUD_TOKEN_FILE")"
  payload="$(jq -n \
    --arg callback "$CANARY_HOST" \
    --arg collector "http://${COLLECTOR_BIND}:${COLLECTOR_PORT}" \
    '{enabled: true, mode: "canary", callback_host: $callback, collector_url: $collector}')"
  response="$(mktemp)"
  code="$(curl -sS --max-time 30 -X PUT \
    -H "Authorization: Bearer $token" \
    -H 'Content-Type: application/json' \
    -d "$payload" \
    -o "$response" -w '%{http_code}' \
    "$CLOUD_LOCAL_URL/admin/canary/settings" 2>/dev/null || true)"
  if [[ "$code" != "200" ]] || ! jq -e '.active == true' "$response" >/dev/null 2>&1; then
    cat "$response" >&2 || true
    rm -f "$response"
    die "could not enable engine-managed canary (HTTP ${code:-none})"
  fi
  rm -f "$response"
  log "engine-managed canary enabled; routes will be generated for all engine-managed hosts"
}

for argument in "$@"; do
  case "$argument" in
    --check) MODE="check" ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown argument: $argument" ;;
  esac
done

run_checks

log "running the plugin preflight in a disposable container"
"$SCRIPT_DIR/preflight.sh"

if [[ "$MODE" == "check" ]]; then
  log "all checks passed; no production configuration or service was changed"
  SUCCESS=1
  exit 0
fi

backup_current_setup
prepare_state
start_collector

MUTATED=1
apply_configuration
recreate_traefik
enable_engine_canary

if ! wait_for_trap_response; then
  die "trap route did not return the signed decoy response"
fi
verify_callback

SUCCESS=1
cat <<EOF

Agent Canary is deployed.

  Target host:    https://$TARGET_HOST/
  Engine canary:  enabled through $CLOUD_LOCAL_URL (routes generated by the engine)
  Collector:      http://$COLLECTOR_BIND:$COLLECTOR_PORT
  State/secrets:  $STATE_DIR
  Rollback:       sudo $SCRIPT_DIR/rollback.sh
  Snapshot:       $BACKUP_DIR
  Report:         sudo $SCRIPT_DIR/report.sh

One synthetic trap request and one callback were recorded during verification.
EOF
exit 0
