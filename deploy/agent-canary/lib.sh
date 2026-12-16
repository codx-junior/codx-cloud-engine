#!/usr/bin/env bash
# Shared settings and helpers for the Agent Canary edge deployment kit.
# Sourced by deploy.sh, rollback.sh, preflight.sh and report.sh.
# shellcheck shell=bash

DOCKER_DIR="${DOCKER_DIR:-/home/shared/codx-junior-cloud/docker}"
PLUGIN_DIR="${PLUGIN_DIR:-/home/shared/codx-junior-projects/codx-junior-traefik-ai-bot-honeypot}"
STATE_DIR="${STATE_DIR:-/var/lib/agent-canary}"
BACKUP_ROOT="${BACKUP_ROOT:-/var/backups/agent-canary}"

COMPOSE_FILE="${COMPOSE_FILE:-$DOCKER_DIR/docker-compose.yaml}"
TRAEFIK_CONFIG="${TRAEFIK_CONFIG:-$DOCKER_DIR/traefik/traefik.yaml}"
ROUTE_DIR="${ROUTE_DIR:-$DOCKER_DIR/traefik/routes}"
ROUTE_FILE="${ROUTE_FILE:-$ROUTE_DIR/agent-canary.yaml}"

CLOUD_DIR="${CLOUD_DIR:-/home/shared/codx-junior-projects/codx-junior-cloud/cloud}"
CLOUD_LOCAL_URL="${CLOUD_LOCAL_URL:-http://127.0.0.1:8788}"
CLOUD_TOKEN_FILE="${CLOUD_TOKEN_FILE:-$CLOUD_DIR/var/token}"

TRAEFIK_CONTAINER="${TRAEFIK_CONTAINER:-traefik}"
TRAEFIK_SERVICE="${TRAEFIK_SERVICE:-traefik}"
TRAEFIK_PROJECT="${TRAEFIK_PROJECT:-docker}"

COLLECTOR_IMAGE="${COLLECTOR_IMAGE:-node:24-alpine}"
COLLECTOR_PROJECT="${COLLECTOR_PROJECT:-agent-canary}"
COLLECTOR_CONTAINER="${COLLECTOR_CONTAINER:-agent-canary-collector}"
COLLECTOR_BIND="${COLLECTOR_BIND:-10.201.0.1}"
COLLECTOR_PORT="${COLLECTOR_PORT:-18790}"
COLLECTOR_CONTAINER_PORT="${COLLECTOR_CONTAINER_PORT:-8790}"
COLLECTOR_COMPOSE="${COLLECTOR_COMPOSE:-$STATE_DIR/collector-compose.yaml}"
COLLECTOR_ENV="${COLLECTOR_ENV:-$STATE_DIR/collector.env}"
COLLECTOR_SOURCE="${COLLECTOR_SOURCE:-$PLUGIN_DIR/collector}"
CALLBACK_LOG="${CALLBACK_LOG:-$STATE_DIR/callbacks.jsonl}"

PLUGIN_MODULE="${PLUGIN_MODULE:-github.com/codx-junior/codx-junior-traefik-ai-bot-honeypot}"
PLUGIN_CONTAINER_PATH="${PLUGIN_CONTAINER_PATH:-/plugins-local/src/$PLUGIN_MODULE}"

TARGET_HOST="${TARGET_HOST:-website.vm.codx-junior.ai}"
CANARY_HOST="${CANARY_HOST:-canary.vm.codx-junior.ai}"
CERT_RESOLVER="${CERT_RESOLVER:-myresolver}"
HEALTH_HOST="${HEALTH_HOST:-cloud.codx-junior.ai}"

TRAEFIK_WAIT_SECONDS="${TRAEFIK_WAIT_SECONDS:-30}"
COLLECTOR_WAIT_SECONDS="${COLLECTOR_WAIT_SECONDS:-20}"
ROUTE_WAIT_SECONDS="${ROUTE_WAIT_SECONDS:-20}"

log() { printf '[agent-canary] %s\n' "$*"; }
warn() { printf '[agent-canary] WARNING: %s\n' "$*" >&2; }
error() { printf '[agent-canary] ERROR: %s\n' "$*" >&2; }
die() { error "$*"; exit 1; }

require_root() {
  [[ "$(id -u)" -eq 0 ]] || die "must run as root"
}

require_commands() {
  local name
  for name in "$@"; do
    command -v "$name" >/dev/null 2>&1 || die "required command not found: $name"
  done
}

traefik_status() {
  docker inspect -f '{{.State.Status}}' "$TRAEFIK_CONTAINER" 2>/dev/null || true
}

traefik_running() {
  [[ "$(traefik_status)" == "running" ]]
}

traefik_image_id() {
  docker inspect -f '{{.Image}}' "$TRAEFIK_CONTAINER" 2>/dev/null || true
}

traefik_project_from_container() {
  docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' \
    "$TRAEFIK_CONTAINER" 2>/dev/null || true
}

traefik_compose() {
  ( cd "$DOCKER_DIR" && docker compose -p "$TRAEFIK_PROJECT" -f "$COMPOSE_FILE" --project-directory "$DOCKER_DIR" "$@" )
}

collector_compose() {
  ( cd "$STATE_DIR" && docker compose -p "$COLLECTOR_PROJECT" -f "$COLLECTOR_COMPOSE" "$@" )
}

# Probe the local edge over loopback. Any HTTP status proves Traefik answered;
# 000 means the connection or TLS handshake failed.
https_status() {
  local host="$1" path="${2:-/}"
  curl -ksS --connect-timeout 3 --max-time 10 \
    --resolve "$host:443:127.0.0.1" -o /dev/null -w '%{http_code}' \
    "https://$host$path" 2>/dev/null || true
}

wait_for_traefik() {
  local timeout="${1:-$TRAEFIK_WAIT_SECONDS}"
  local deadline=$(( SECONDS + timeout ))
  local bad=0 status code
  while (( SECONDS < deadline )); do
    status="$(traefik_status)"
    case "$status" in
      running)
        bad=0
        code="$(https_status "$HEALTH_HOST" /)"
        if [[ -n "$code" && "$code" != "000" ]]; then
          return 0
        fi
        ;;
      exited|dead|restarting)
        bad=$(( bad + 1 ))
        if (( bad >= 3 )); then
          return 1
        fi
        ;;
    esac
    sleep 1
  done
  return 1
}

# Remove only the collector container managed by this kit. It is never started
# if a pre-existing container with the same name was found.
stop_collector() {
  if [[ -f "$COLLECTOR_COMPOSE" ]]; then
    collector_compose down --remove-orphans --timeout 10 >/dev/null 2>&1 || true
  fi
  if docker inspect "$COLLECTOR_CONTAINER" >/dev/null 2>&1; then
    docker rm -f "$COLLECTOR_CONTAINER" >/dev/null 2>&1 || true
  fi
}

restore_file_atomically() {
  local source="$1" target="$2" temporary
  temporary="${target}.agent-canary-restore.$$"
  cp -a "$source" "$temporary"
  mv -f "$temporary" "$target"
}
