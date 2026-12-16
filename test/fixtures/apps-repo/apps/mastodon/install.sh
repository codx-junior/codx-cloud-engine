apt-get update
apt-get install -y docker.io curl ca-certificates openssl
systemctl enable --now docker
for _ in $(seq 1 60); do
  if docker info >/dev/null 2>&1; then break; fi
  sleep 1
done
docker network create cj-mastodon >/dev/null 2>&1 || true
DB_PASS=$(openssl rand -hex 16)
SECRET_KEY_BASE=$(openssl rand -hex 64)
OTP_SECRET=$(openssl rand -hex 64)
AR_PRIMARY=$(openssl rand -base64 32)
AR_DETERMINISTIC=$(openssl rand -base64 32)
AR_SALT=$(openssl rand -base64 32)
VAPID_OUT=$(docker run --rm --entrypoint /bin/bash lscr.io/linuxserver/mastodon:latest generate-vapid 2>/dev/null || true)
VAPID_PRIVATE_KEY=$(printf '%s\n' "$VAPID_OUT" | sed -n 's/^VAPID_PRIVATE_KEY[[:space:]]*=[[:space:]]*//p' | head -1)
VAPID_PUBLIC_KEY=$(printf '%s\n' "$VAPID_OUT" | sed -n 's/^VAPID_PUBLIC_KEY[[:space:]]*=[[:space:]]*//p' | head -1)
if [ -z "$VAPID_PRIVATE_KEY" ] || [ -z "$VAPID_PUBLIC_KEY" ]; then
  echo "could not generate Mastodon VAPID keys" >&2
  exit 1
fi
docker rm -f cj-mastodon-db cj-mastodon-redis cj-mastodon >/dev/null 2>&1 || true
docker run -d --name cj-mastodon-db --network cj-mastodon --restart unless-stopped \
  -e POSTGRES_DB=mastodon \
  -e POSTGRES_USER=mastodon \
  -e POSTGRES_PASSWORD="$DB_PASS" \
  -v cj-mastodon-db:/var/lib/postgresql/data \
  postgres:16-alpine
ready=0
for _ in $(seq 1 60); do
  if docker exec cj-mastodon-db pg_isready -U mastodon >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 2
done
if [ "$ready" -ne 1 ]; then echo "the Mastodon database did not become ready" >&2; exit 1; fi
docker run -d --name cj-mastodon-redis --network cj-mastodon --restart unless-stopped \
  -v cj-mastodon-redis:/data \
  redis:7-alpine
docker run -d --name cj-mastodon --network cj-mastodon --restart unless-stopped \
  -p 80:80 \
  -v cj-mastodon-config:/config \
  -e PUID=1000 \
  -e PGID=1000 \
  -e TZ=Etc/UTC \
  -e LOCAL_DOMAIN="$CJ_HOSTNAME" \
  -e WEB_DOMAIN="$CJ_HOSTNAME" \
  -e REDIS_HOST=cj-mastodon-redis \
  -e REDIS_PORT=6379 \
  -e DB_HOST=cj-mastodon-db \
  -e DB_USER=mastodon \
  -e DB_NAME=mastodon \
  -e DB_PASS="$DB_PASS" \
  -e DB_PORT=5432 \
  -e ES_ENABLED=false \
  -e S3_ENABLED=false \
  -e ACTIVE_RECORD_ENCRYPTION_PRIMARY_KEY="$AR_PRIMARY" \
  -e ACTIVE_RECORD_ENCRYPTION_DETERMINISTIC_KEY="$AR_DETERMINISTIC" \
  -e ACTIVE_RECORD_ENCRYPTION_KEY_DERIVATION_SALT="$AR_SALT" \
  -e SECRET_KEY_BASE="$SECRET_KEY_BASE" \
  -e OTP_SECRET="$OTP_SECRET" \
  -e VAPID_PRIVATE_KEY="$VAPID_PRIVATE_KEY" \
  -e VAPID_PUBLIC_KEY="$VAPID_PUBLIC_KEY" \
  -e SMTP_SERVER=localhost \
  -e SMTP_PORT=25 \
  -e SMTP_FROM_ADDRESS="notifications@$CJ_HOSTNAME" \
  lscr.io/linuxserver/mastodon:latest
ready=0
for _ in $(seq 1 180); do
  code=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1/ || true)
  if [ "$code" != "000" ] && [ "$code" != "502" ] && [ "$code" != "503" ]; then
    ready=1
    break
  fi
  sleep 2
done
if [ "$ready" -ne 1 ]; then echo "the Mastodon app did not start" >&2; exit 1; fi
CREATE_OUT=$(docker exec cj-mastodon /tootctl accounts create admin --email "admin@$CJ_HOSTNAME" --confirmed --role Owner 2>&1 || true)
ADMIN_PASS=$(printf '%s\n' "$CREATE_OUT" | sed -n 's/^New password: //p' | head -1)
if [ -n "$ADMIN_PASS" ]; then
  cat > "$USAGE_FILE" <<EOF
URL: https://$CJ_HOSTNAME/
Admin username: admin
Admin password: $ADMIN_PASS
Setup: configure SMTP in the Mastodon admin settings for federated email and password resets.
EOF
else
  cat > "$USAGE_FILE" <<EOF
URL: https://$CJ_HOSTNAME/
Admin username: admin
Setup: create or reset the admin with:
  docker exec cj-mastodon /tootctl accounts create admin --email admin@$CJ_HOSTNAME --confirmed --role Owner
Configure SMTP in the Mastodon admin settings for federated email and password resets.
EOF
fi
