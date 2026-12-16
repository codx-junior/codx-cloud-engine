apt-get update
apt-get install -y docker.io curl ca-certificates openssl
systemctl enable --now docker
for _ in $(seq 1 60); do
  if docker info >/dev/null 2>&1; then break; fi
  sleep 1
done
docker network create cj-appointments >/dev/null 2>&1 || true
DB_PASS=$(openssl rand -hex 16)
docker rm -f cj-appointments-db cj-appointments >/dev/null 2>&1 || true
docker run -d --name cj-appointments-db --network cj-appointments --restart unless-stopped \
  -e MYSQL_ROOT_PASSWORD="$DB_PASS" \
  -e MYSQL_DATABASE=easyappointments \
  -e MYSQL_USER=easyappointments \
  -e MYSQL_PASSWORD="$DB_PASS" \
  -v cj-appointments-db:/var/lib/mysql \
  mysql:8.0
ready=0
for _ in $(seq 1 60); do
  if docker exec cj-appointments-db mysqladmin ping -h 127.0.0.1 -u root -p"$DB_PASS" --silent >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 2
done
if [ "$ready" -ne 1 ]; then echo "the appointments database did not become ready" >&2; exit 1; fi
docker run -d --name cj-appointments --network cj-appointments --restart unless-stopped \
  -p 80:80 \
  -e BASE_URL="https://$CJ_HOSTNAME" \
  -e DEBUG_MODE=FALSE \
  -e DB_HOST=cj-appointments-db \
  -e DB_NAME=easyappointments \
  -e DB_USERNAME=easyappointments \
  -e DB_PASSWORD="$DB_PASS" \
  alextselegidis/easyappointments:latest
ready=0
for _ in $(seq 1 90); do
  if curl -fsS -o /dev/null http://127.0.0.1/ >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 2
done
if [ "$ready" -ne 1 ]; then echo "the appointments app did not start" >&2; exit 1; fi
cat > "$USAGE_FILE" <<EOF
URL: https://$CJ_HOSTNAME/
Setup: open the URL to complete the Easy!Appointments setup wizard (admin account, services and working hours).
Database host: cj-appointments-db
Database name: easyappointments
Database user: easyappointments
Database password: $DB_PASS
EOF
