apt-get update
apt-get install -y docker.io curl ca-certificates openssl
systemctl enable --now docker
for _ in $(seq 1 60); do
  if docker info >/dev/null 2>&1; then break; fi
  sleep 1
done
docker network create cj-peertube >/dev/null 2>&1 || true
DB_PASS=$(openssl rand -hex 16)
PEERTUBE_SECRET=$(openssl rand -hex 32)
docker rm -f cj-peertube-db cj-peertube-redis cj-peertube >/dev/null 2>&1 || true
docker run -d --name cj-peertube-db --network cj-peertube --restart unless-stopped \
  -e POSTGRES_DB=peertube \
  -e POSTGRES_USER=peertube \
  -e POSTGRES_PASSWORD="$DB_PASS" \
  -v cj-peertube-db:/var/lib/postgresql/data \
  postgres:17-alpine
ready=0
for _ in $(seq 1 60); do
  if docker exec cj-peertube-db pg_isready -U peertube >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 2
done
if [ "$ready" -ne 1 ]; then echo "the PeerTube database did not become ready" >&2; exit 1; fi
docker run -d --name cj-peertube-redis --network cj-peertube --restart unless-stopped \
  -v cj-peertube-redis:/data \
  redis:8-alpine
docker run -d --name cj-peertube --network cj-peertube --restart unless-stopped \
  -p 80:9000 \
  -v cj-peertube-data:/data \
  -v cj-peertube-config:/config \
  -e PEERTUBE_WEBSERVER_HOSTNAME="$CJ_HOSTNAME" \
  -e PEERTUBE_WEBSERVER_PORT=443 \
  -e PEERTUBE_WEBSERVER_HTTPS=true \
  -e PEERTUBE_LISTEN_PORT=9000 \
  -e PEERTUBE_DB_HOSTNAME=cj-peertube-db \
  -e PEERTUBE_DB_PORT=5432 \
  -e PEERTUBE_DB_NAME=peertube \
  -e PEERTUBE_DB_USERNAME=peertube \
  -e PEERTUBE_DB_PASSWORD="$DB_PASS" \
  -e PEERTUBE_DB_SSL=false \
  -e PEERTUBE_REDIS_HOSTNAME=cj-peertube-redis \
  -e PEERTUBE_REDIS_PORT=6379 \
  -e PEERTUBE_SECRET="$PEERTUBE_SECRET" \
  -e PEERTUBE_ADMIN_EMAIL="admin@$CJ_HOSTNAME" \
  -e PEERTUBE_SMTP_HOSTNAME=localhost \
  -e PEERTUBE_SMTP_PORT=25 \
  -e PEERTUBE_SMTP_FROM="noreply@$CJ_HOSTNAME" \
  -e PEERTUBE_SMTP_TLS=false \
  -e PEERTUBE_SMTP_DISABLE_STARTTLS=false \
  -e 'PEERTUBE_TRUST_PROXY=["127.0.0.1","loopback","10.0.0.0/8","172.16.0.0/12"]' \
  chocobozzz/peertube:production
ready=0
for _ in $(seq 1 180); do
  code=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1/ || true)
  if [ "$code" != "000" ] && [ "$code" != "502" ] && [ "$code" != "503" ]; then
    ready=1
    break
  fi
  sleep 2
done
if [ "$ready" -ne 1 ]; then echo "the PeerTube app did not start" >&2; exit 1; fi
ADMIN_PASS=$(docker logs cj-peertube 2>&1 | sed -n '/Username: root/{n;s/.*User password: //p;q}' | tr -d '\r' | xargs)
if [ -n "$ADMIN_PASS" ]; then
  cat > "$USAGE_FILE" <<EOF
URL: https://$CJ_HOSTNAME/
Admin username: root
Admin password: $ADMIN_PASS
Setup: upload the first video from the admin interface and configure email under Settings -> Configuration.
EOF
else
  cat > "$USAGE_FILE" <<EOF
URL: https://$CJ_HOSTNAME/
Admin username: root
Setup: get the root password with:
  docker logs cj-peertube 2>&1 | grep -A1 'Username: root'
Or reset it with:
  docker exec -u peertube cj-peertube npm run reset-password -- -u root
Configure email under Settings -> Configuration.
EOF
fi
