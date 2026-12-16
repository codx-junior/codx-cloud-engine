apt-get update
apt-get install -y docker.io curl ca-certificates openssl
systemctl enable --now docker
for _ in $(seq 1 60); do
  if docker info >/dev/null 2>&1; then break; fi
  sleep 1
done
docker network create cj-directus >/dev/null 2>&1 || true
DB_PASS=$(openssl rand -hex 16)
ADMIN_PASS=$(openssl rand -hex 12)
SECRET=$(openssl rand -hex 32)
docker rm -f cj-directus-db cj-directus >/dev/null 2>&1 || true
docker run -d --name cj-directus-db --network cj-directus --restart unless-stopped \
  -e POSTGRES_DB=directus \
  -e POSTGRES_USER=directus \
  -e POSTGRES_PASSWORD="$DB_PASS" \
  -v cj-directus-db:/var/lib/postgresql/data \
  postgres:16-alpine
ready=0
for _ in $(seq 1 60); do
  if docker exec cj-directus-db pg_isready -U directus -d directus >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 2
done
if [ "$ready" -ne 1 ]; then echo "the Directus database did not become ready" >&2; exit 1; fi
docker run -d --name cj-directus --network cj-directus --restart unless-stopped \
  -p 80:8055 \
  -v cj-directus-uploads:/directus/uploads \
  -v cj-directus-extensions:/directus/extensions \
  -e SECRET="$SECRET" \
  -e DB_CLIENT=pg \
  -e DB_HOST=cj-directus-db \
  -e DB_PORT=5432 \
  -e DB_DATABASE=directus \
  -e DB_USER=directus \
  -e DB_PASSWORD="$DB_PASS" \
  -e ADMIN_EMAIL="admin@$CJ_HOSTNAME" \
  -e ADMIN_PASSWORD="$ADMIN_PASS" \
  -e PUBLIC_URL="https://$CJ_HOSTNAME" \
  directus/directus:11
ready=0
for _ in $(seq 1 120); do
  if curl -fsS -o /dev/null http://127.0.0.1/server/ping >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 2
done
if [ "$ready" -ne 1 ]; then echo "the Directus app did not start" >&2; exit 1; fi
cat > "$USAGE_FILE" <<EOF
URL: https://$CJ_HOSTNAME/
Admin email: admin@$CJ_HOSTNAME
Admin password: $ADMIN_PASS
Setup: create collections in the Directus Studio. REST and GraphQL APIs are available under https://$CJ_HOSTNAME/items and /graphql.
Database password: $DB_PASS
EOF
