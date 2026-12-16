apt-get update
apt-get install -y docker.io curl ca-certificates openssl
systemctl enable --now docker
for _ in $(seq 1 60); do
  if docker info >/dev/null 2>&1; then break; fi
  sleep 1
done
docker network create cj-castopod >/dev/null 2>&1 || true
DB_PASS=$(openssl rand -hex 16)
DB_ROOT=$(openssl rand -hex 16)
ANALYTICS_SALT=$(openssl rand -hex 16)
docker rm -f cj-castopod-db cj-castopod-redis cj-castopod >/dev/null 2>&1 || true
docker run -d --name cj-castopod-db --network cj-castopod --restart unless-stopped \
  -e MARIADB_ROOT_PASSWORD="$DB_ROOT" \
  -e MARIADB_DATABASE=castopod \
  -e MARIADB_USER=castopod \
  -e MARIADB_PASSWORD="$DB_PASS" \
  -v cj-castopod-db:/var/lib/mysql \
  mariadb:10.11
ready=0
for _ in $(seq 1 60); do
  if docker exec cj-castopod-db mariadb-admin ping -h 127.0.0.1 -u root -p"$DB_ROOT" --silent >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 2
done
if [ "$ready" -ne 1 ]; then echo "the Castopod database did not become ready" >&2; exit 1; fi
docker run -d --name cj-castopod-redis --network cj-castopod --restart unless-stopped \
  -v cj-castopod-redis:/data \
  redis:7-alpine
docker run -d --name cj-castopod --network cj-castopod --restart unless-stopped \
  -p 80:8000 \
  -v cj-castopod-media:/var/www/castopod/public/media \
  -e MYSQL_DATABASE=castopod \
  -e MYSQL_USER=castopod \
  -e MYSQL_PASSWORD="$DB_PASS" \
  -e CP_BASEURL="https://$CJ_HOSTNAME" \
  -e CP_ANALYTICS_SALT="$ANALYTICS_SALT" \
  -e CP_CACHE_HANDLER=redis \
  -e CP_REDIS_HOST=cj-castopod-redis \
  -e CP_DATABASE_HOSTNAME=cj-castopod-db \
  -e CP_DATABASE_NAME=castopod \
  -e CP_DATABASE_USERNAME=castopod \
  -e CP_DATABASE_PASSWORD="$DB_PASS" \
  -e CP_DISABLE_HTTPS=1 \
  castopod/app:latest
ready=0
for _ in $(seq 1 120); do
  code=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1/ || true)
  if [ "$code" != "000" ] && [ "$code" != "502" ] && [ "$code" != "503" ]; then
    ready=1
    break
  fi
  sleep 2
done
if [ "$ready" -ne 1 ]; then echo "the Castopod app did not start" >&2; exit 1; fi
cat > "$USAGE_FILE" <<EOF
URL: https://$CJ_HOSTNAME/
Setup: open https://$CJ_HOSTNAME/cp-install to create the admin account and podcast.
Database password: $DB_PASS
EOF
