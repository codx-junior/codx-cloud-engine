#!/usr/bin/env bash
# End-to-end smoke test against the local API: ssh key, server, action, volume,
# attach, detach, delete. Prints the created hostname so it can be curled.
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
API="${API:-http://127.0.0.1:8788}"
TOKEN="${CJ_CLOUD_TOKEN:-$(cat "$DIR/var/token")}"
ZONE="${CJ_CLOUD_EDGE_ZONE:-$(grep -E '^CJ_CLOUD_EDGE_ZONE=' "$DIR/.env" | tail -1 | cut -d= -f2-)}"
STAMP="$(date +%s)"
KEY_NAME="smoke-$STAMP"
NAME="smoke-$STAMP"
SSH_KEY="$(mktemp -d)/id_ed25519"

json() { python3 -c 'import json,sys; d=json.load(sys.stdin); print(eval(sys.argv[1], {"d": d}))' "$1"; }

wait_action() {
  local id="$1" action status
  for _ in $(seq 1 60); do
    action="$(api GET "/v1/actions/$id")"
    status="$(echo "$action" | json 'd["action"]["status"]')"
    [[ "$status" == "success" ]] && return 0
    [[ "$status" == "error" ]] && { echo "$action"; return 1; }
    sleep 1
  done
  return 1
}

api() {
  local method="$1" path="$2" body="${3:-}"
  if [[ -n "$body" ]]; then
    curl -fsS -X "$method" "$API$path" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d "$body"
  else
    curl -fsS -X "$method" "$API$path" -H "Authorization: Bearer $TOKEN"
  fi
}

echo "==> health"
api GET /healthz; echo

META="$(api GET /v1/meta)"
TYPE="$(echo "$META" | json 'next((t["name"] for t in d["server_types"] if t.get("available")), "")')"
LOCATION="$(echo "$META" | json 'next((t.get("location") for t in d["server_types"] if t.get("available") and t.get("location")), "")')"
if [[ -z "$TYPE" ]]; then
  echo "no available server type in the configured catalog" >&2
  exit 1
fi
if [[ -z "$LOCATION" ]]; then
  LOCATION="$(api GET /v1/locations | json 'd["locations"][0]["name"]')"
fi
IMAGE="$(api GET /v1/images | json 'd["images"][0]["name"]')"
if [[ -z "$ZONE" ]]; then
  echo "CJ_CLOUD_EDGE_ZONE is not set" >&2
  exit 1
fi

echo "==> ssh key"
ssh-keygen -q -t ed25519 -N '' -f "$SSH_KEY"
KEY_ID="$(api POST /v1/ssh_keys "$(python3 -c 'import json,sys; print(json.dumps({"name": sys.argv[1], "public_key": open(sys.argv[2]).read()}))' "$KEY_NAME" "$SSH_KEY.pub")" | json 'd["ssh_key"]["id"]')"
echo "key #$KEY_ID"

echo "==> create server ($NAME)"
CREATED="$(api POST /v1/servers "$(python3 -c 'import json,sys; print(json.dumps({"name": sys.argv[1], "server_type": sys.argv[2], "image": sys.argv[3], "location": sys.argv[4], "start_after_create": True, "ssh_keys": [int(sys.argv[5])]}))' "$NAME" "$TYPE" "$IMAGE" "$LOCATION" "$KEY_ID")")"
SERVER_ID="$(echo "$CREATED" | json 'd["server"]["id"]')"
ACTION_ID="$(echo "$CREATED" | json 'd["action"]["id"]')"
echo "server #$SERVER_ID action #$ACTION_ID"

echo "==> wait for the create action"
for _ in $(seq 1 90); do
  ACTION="$(api GET "/v1/actions/$ACTION_ID")"
  STATUS="$(echo "$ACTION" | json 'd["action"]["status"]')"
  PROGRESS="$(echo "$ACTION" | json 'd["action"]["progress"]')"
  printf '\r    %s %s%%   ' "$STATUS" "$PROGRESS"
  [[ "$STATUS" == "success" ]] && break
  [[ "$STATUS" == "error" ]] && { echo; echo "$ACTION"; exit 1; }
  sleep 2
done
echo

SERVER="$(api GET "/v1/servers/$SERVER_ID")"
echo "$SERVER" | python3 -m json.tool | head -40

echo "==> volume"
VOLUME="$(api POST /v1/volumes "$(python3 -c 'import json,sys; print(json.dumps({"name": "data-%s" % sys.argv[1], "size": 10, "location": sys.argv[2]}))' "$STAMP" "$LOCATION")")"
VOLUME_ID="$(echo "$VOLUME" | json 'd["volume"]["id"]')"
echo "volume #$VOLUME_ID"
ATTACH_ID="$(api POST "/v1/volumes/$VOLUME_ID/actions/attach" "{\"server\": $SERVER_ID}" | json 'd["action"]["id"]')"
wait_action "$ATTACH_ID"
DETACH_ID="$(api POST "/v1/volumes/$VOLUME_ID/actions/detach" | json 'd["action"]["id"]')"
wait_action "$DETACH_ID"
api DELETE "/v1/volumes/$VOLUME_ID" >/dev/null

echo "==> delete server"
api DELETE "/v1/servers/$SERVER_ID" >/dev/null
for _ in $(seq 1 30); do
  if ! api GET "/v1/servers/$SERVER_ID" >/dev/null 2>&1; then break; fi
  sleep 1
done
api DELETE "/v1/ssh_keys/$KEY_ID" >/dev/null

echo
echo "smoke test passed: https://${NAME}.${ZONE}/"
