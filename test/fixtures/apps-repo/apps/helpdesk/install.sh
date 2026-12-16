apt-get update
apt-get install -y docker.io curl ca-certificates openssl
systemctl enable --now docker
for _ in $(seq 1 60); do
  if docker info >/dev/null 2>&1; then break; fi
  sleep 1
done
docker network create cj-helpdesk >/dev/null 2>&1 || true
DB_PASS=$(openssl rand -hex 16)
DB_ROOT=$(openssl rand -hex 16)
ADMIN_PASS=$(openssl rand -hex 12)
docker rm -f cj-helpdesk-db cj-helpdesk >/dev/null 2>&1 || true
docker run -d --name cj-helpdesk-db --network cj-helpdesk --restart unless-stopped \
  -e MARIADB_ROOT_PASSWORD="$DB_ROOT" \
  -e MARIADB_DATABASE=freescout \
  -e MARIADB_USER=freescout \
  -e MARIADB_PASSWORD="$DB_PASS" \
  -v cj-helpdesk-db:/var/lib/mysql \
  mariadb:latest
ready=0
for _ in $(seq 1 60); do
  if docker exec cj-helpdesk-db mariadb-admin ping -h 127.0.0.1 -u root -p"$DB_ROOT" --silent >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 2
done
if [ "$ready" -ne 1 ]; then echo "the helpdesk database did not become ready" >&2; exit 1; fi
docker run -d --name cj-helpdesk --network cj-helpdesk --restart unless-stopped \
  -p 80:80 \
  -v cj-helpdesk-data:/data \
  -v cj-helpdesk-logs:/logs \
  -e SETUP_TYPE=AUTO \
  -e ADMIN_EMAIL="admin@$CJ_HOSTNAME" \
  -e ADMIN_FIRST_NAME=Admin \
  -e ADMIN_LAST_NAME=User \
  -e ADMIN_PASS="$ADMIN_PASS" \
  -e DB_TYPE=mariadb \
  -e DB_HOST=cj-helpdesk-db \
  -e DB_PORT=3306 \
  -e DB_NAME=freescout \
  -e DB_USER=freescout \
  -e DB_PASS="$DB_PASS" \
  -e APP_URL="https://$CJ_HOSTNAME" \
  -e SCHEDULER_TYPE=cron \
  nfrastack/freescout:latest
ready=0
for _ in $(seq 1 180); do
  code=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1/ || true)
  if [ "$code" != "000" ] && [ "$code" != "502" ] && [ "$code" != "503" ]; then
    ready=1
    break
  fi
  sleep 2
done
if [ "$ready" -ne 1 ]; then echo "the helpdesk app did not start" >&2; exit 1; fi
cat > "$USAGE_FILE" <<EOF
URL: https://$CJ_HOSTNAME/
Admin email: admin@$CJ_HOSTNAME
Admin password: $ADMIN_PASS
Setup: in Settings -> Mail, connect the mailbox that should receive support email.
Database password: $DB_PASS
EOF
