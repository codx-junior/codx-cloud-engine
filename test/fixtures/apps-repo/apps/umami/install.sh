apt-get update
apt-get install -y docker.io curl ca-certificates openssl
systemctl enable --now docker
for _ in $(seq 1 60); do
  if docker info >/dev/null 2>&1; then break; fi
  sleep 1
done
docker network create cj-umami >/dev/null 2>&1 || true
DB_PASS=$(openssl rand -hex 16)
APP_SECRET=$(openssl rand -hex 32)
TWO_FACTOR_KEY=$(openssl rand -hex 32)
docker rm -f cj-umami-db cj-umami >/dev/null 2>&1 || true
docker run -d --name cj-umami-db --network cj-umami --restart unless-stopped \
  -e POSTGRES_DB=umami \
  -e POSTGRES_USER=umami \
  -e POSTGRES_PASSWORD="$DB_PASS" \
  -v cj-umami-db:/var/lib/postgresql/data \
  postgres:15-alpine
ready=0
for _ in $(seq 1 60); do
  if docker exec cj-umami-db pg_isready -U umami -d umami >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 2
done
if [ "$ready" -ne 1 ]; then echo "the Umami database did not become ready" >&2; exit 1; fi
docker run -d --name cj-umami --network cj-umami --restart unless-stopped \
  -p 80:3000 \
  -e DATABASE_URL="postgresql://umami:$DB_PASS@cj-umami-db:5432/umami" \
  -e APP_SECRET="$APP_SECRET" \
  -e TWO_FACTOR_ENCRYPTION_KEY="$TWO_FACTOR_KEY" \
  -e DISABLE_TELEMETRY=1 \
  ghcr.io/umami-software/umami:latest
ready=0
for _ in $(seq 1 120); do
  if curl -fsS -o /dev/null http://127.0.0.1/api/heartbeat >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 2
done
if [ "$ready" -ne 1 ]; then echo "the Umami app did not start" >&2; exit 1; fi
cat > "$USAGE_FILE" <<EOF
URL: https://$CJ_HOSTNAME/
Default admin username: admin
Default admin password: umami
Security: sign in and change the default password immediately. Add your first website in Settings -> Websites.
Database password: $DB_PASS
EOF
