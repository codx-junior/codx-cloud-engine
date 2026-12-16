apt-get update
apt-get install -y docker.io curl ca-certificates openssl
systemctl enable --now docker
for _ in $(seq 1 60); do
  if docker info >/dev/null 2>&1; then break; fi
  sleep 1
done
docker network create cj-bookstack >/dev/null 2>&1 || true
DB_PASS=$(openssl rand -hex 16)
DB_ROOT=$(openssl rand -hex 16)
APP_KEY="base64:$(openssl rand -base64 32)"
docker rm -f cj-bookstack-db cj-bookstack >/dev/null 2>&1 || true
docker run -d --name cj-bookstack-db --network cj-bookstack --restart unless-stopped \
  -e MARIADB_ROOT_PASSWORD="$DB_ROOT" \
  -e MARIADB_DATABASE=bookstack \
  -e MARIADB_USER=bookstack \
  -e MARIADB_PASSWORD="$DB_PASS" \
  -v cj-bookstack-db:/var/lib/mysql \
  mariadb:latest
ready=0
for _ in $(seq 1 60); do
  if docker exec cj-bookstack-db mariadb-admin ping -h 127.0.0.1 -u root -p"$DB_ROOT" --silent >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 2
done
if [ "$ready" -ne 1 ]; then echo "the BookStack database did not become ready" >&2; exit 1; fi
docker run -d --name cj-bookstack --network cj-bookstack --restart unless-stopped \
  -p 80:80 \
  -v cj-bookstack-config:/config \
  -e PUID=1000 \
  -e PGID=1000 \
  -e TZ=Etc/UTC \
  -e APP_URL="https://$CJ_HOSTNAME" \
  -e APP_KEY="$APP_KEY" \
  -e DB_HOST=cj-bookstack-db \
  -e DB_PORT=3306 \
  -e DB_USERNAME=bookstack \
  -e DB_PASSWORD="$DB_PASS" \
  -e DB_DATABASE=bookstack \
  -e QUEUE_CONNECTION=database \
  lscr.io/linuxserver/bookstack:latest
ready=0
for _ in $(seq 1 120); do
  code=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1/ || true)
  if [ "$code" != "000" ] && [ "$code" != "502" ] && [ "$code" != "503" ]; then
    ready=1
    break
  fi
  sleep 2
done
if [ "$ready" -ne 1 ]; then echo "the BookStack app did not start" >&2; exit 1; fi
cat > "$USAGE_FILE" <<EOF
URL: https://$CJ_HOSTNAME/
Default admin email: admin@admin.com
Default admin password: password
Security: sign in and change the default password immediately.
Database password: $DB_PASS
EOF
