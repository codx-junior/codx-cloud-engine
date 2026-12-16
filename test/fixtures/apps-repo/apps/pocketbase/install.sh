apt-get update
apt-get install -y docker.io curl ca-certificates openssl
systemctl enable --now docker
for _ in $(seq 1 60); do
  if docker info >/dev/null 2>&1; then break; fi
  sleep 1
done
ADMIN_PASS=$(openssl rand -hex 12)
docker rm -f cj-pocketbase >/dev/null 2>&1 || true
docker run -d --name cj-pocketbase --restart unless-stopped \
  -p 80:8090 \
  -v cj-pocketbase-data:/pb_data \
  -e PB_HOST=0.0.0.0 \
  -e PB_PORT=8090 \
  -e PB_ADMIN_EMAIL="admin@$CJ_HOSTNAME" \
  -e PB_ADMIN_PASSWORD="$ADMIN_PASS" \
  ghcr.io/muchobien/pocketbase:latest
ready=0
for _ in $(seq 1 90); do
  if curl -fsS -o /dev/null http://127.0.0.1/api/health >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 2
done
if [ "$ready" -ne 1 ]; then echo "the PocketBase app did not start" >&2; exit 1; fi
cat > "$USAGE_FILE" <<EOF
URL: https://$CJ_HOSTNAME/
Admin URL: https://$CJ_HOSTNAME/_/
Admin email: admin@$CJ_HOSTNAME
Admin password: $ADMIN_PASS
Setup: create collections in the admin and connect mobile apps to https://$CJ_HOSTNAME/api/.
EOF
