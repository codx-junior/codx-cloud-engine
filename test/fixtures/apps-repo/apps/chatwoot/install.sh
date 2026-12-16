apt-get update
apt-get install -y docker.io curl ca-certificates openssl
systemctl enable --now docker
for _ in $(seq 1 60); do
  if docker info >/dev/null 2>&1; then break; fi
  sleep 1
done
docker network create cj-chatwoot >/dev/null 2>&1 || true
DB_PASS=$(openssl rand -hex 16)
REDIS_PASS=$(openssl rand -hex 16)
SECRET_KEY_BASE=$(openssl rand -hex 64)
docker rm -f cj-chatwoot-db cj-chatwoot-redis cj-chatwoot-sidekiq cj-chatwoot >/dev/null 2>&1 || true
docker run -d --name cj-chatwoot-db --network cj-chatwoot --restart unless-stopped \
  -e POSTGRES_DB=chatwoot \
  -e POSTGRES_USER=postgres \
  -e POSTGRES_PASSWORD="$DB_PASS" \
  -v cj-chatwoot-db:/var/lib/postgresql/data \
  pgvector/pgvector:pg16
ready=0
for _ in $(seq 1 60); do
  if docker exec cj-chatwoot-db pg_isready -U postgres >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 2
done
if [ "$ready" -ne 1 ]; then echo "the Chatwoot database did not become ready" >&2; exit 1; fi
docker run -d --name cj-chatwoot-redis --network cj-chatwoot --restart unless-stopped \
  -v cj-chatwoot-redis:/data \
  redis:alpine \
  sh -c "redis-server --requirepass '$REDIS_PASS'"
ready=0
for _ in $(seq 1 60); do
  if docker exec cj-chatwoot-redis redis-cli -a "$REDIS_PASS" ping >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 2
done
if [ "$ready" -ne 1 ]; then echo "the Chatwoot Redis did not become ready" >&2; exit 1; fi
CHATWOOT_ENV=(
  -e NODE_ENV=production
  -e RAILS_ENV=production
  -e INSTALLATION_ENV=docker
  -e SECRET_KEY_BASE="$SECRET_KEY_BASE"
  -e FRONTEND_URL="https://$CJ_HOSTNAME"
  -e DEFAULT_LOCALE=en
  -e FORCE_SSL=false
  -e ENABLE_ACCOUNT_SIGNUP=true
  -e POSTGRES_HOST=cj-chatwoot-db
  -e POSTGRES_PORT=5432
  -e POSTGRES_USERNAME=postgres
  -e POSTGRES_PASSWORD="$DB_PASS"
  -e POSTGRES_DATABASE=chatwoot
  -e REDIS_URL="redis://:$REDIS_PASS@cj-chatwoot-redis:6379"
  -e REDIS_PASSWORD="$REDIS_PASS"
  -e RAILS_LOG_TO_STDOUT=true
  -e ACTIVE_STORAGE_SERVICE=local
  -e ENABLE_PUSH_RELAY_SERVER=false
)
docker run --rm --network cj-chatwoot \
  -v cj-chatwoot-storage:/app/storage \
  "${CHATWOOT_ENV[@]}" \
  --entrypoint docker/entrypoints/rails.sh \
  chatwoot/chatwoot:latest \
  bundle exec rails db:chatwoot_prepare
docker run -d --name cj-chatwoot --network cj-chatwoot --restart unless-stopped \
  -p 80:3000 \
  -v cj-chatwoot-storage:/app/storage \
  "${CHATWOOT_ENV[@]}" \
  --entrypoint docker/entrypoints/rails.sh \
  chatwoot/chatwoot:latest \
  bundle exec rails s -p 3000 -b 0.0.0.0
docker run -d --name cj-chatwoot-sidekiq --network cj-chatwoot --restart unless-stopped \
  -v cj-chatwoot-storage:/app/storage \
  "${CHATWOOT_ENV[@]}" \
  --entrypoint docker/entrypoints/rails.sh \
  chatwoot/chatwoot:latest \
  bundle exec sidekiq -C config/sidekiq.yml
ready=0
for _ in $(seq 1 180); do
  code=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1/ || true)
  if [ "$code" != "000" ] && [ "$code" != "502" ] && [ "$code" != "503" ]; then
    ready=1
    break
  fi
  sleep 2
done
if [ "$ready" -ne 1 ]; then echo "the Chatwoot app did not start" >&2; exit 1; fi
cat > "$USAGE_FILE" <<EOF
URL: https://$CJ_HOSTNAME/
Setup: open the URL and complete the first-run setup to create the super admin account.
Security: disable public signups in Super Admin -> Settings after the first account exists.
Database password: $DB_PASS
EOF
