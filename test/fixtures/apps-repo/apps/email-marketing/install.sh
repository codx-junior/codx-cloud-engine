apt-get update
apt-get install -y docker.io curl ca-certificates openssl
systemctl enable --now docker
for _ in $(seq 1 60); do
  if docker info >/dev/null 2>&1; then break; fi
  sleep 1
done
docker network create cj-listmonk >/dev/null 2>&1 || true
DB_PASS=$(openssl rand -hex 16)
ADMIN_PASS=$(openssl rand -hex 12)
docker rm -f cj-listmonk-db cj-listmonk >/dev/null 2>&1 || true
docker run -d --name cj-listmonk-db --network cj-listmonk --restart unless-stopped \
  -e POSTGRES_USER=listmonk \
  -e POSTGRES_PASSWORD="$DB_PASS" \
  -e POSTGRES_DB=listmonk \
  -v cj-listmonk-db:/var/lib/postgresql/data \
  postgres:17-alpine
ready=0
for _ in $(seq 1 60); do
  if docker exec cj-listmonk-db pg_isready -U listmonk >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 2
done
if [ "$ready" -ne 1 ]; then echo "the email marketing database did not become ready" >&2; exit 1; fi
docker run -d --name cj-listmonk --network cj-listmonk --restart unless-stopped \
  -p 80:9000 \
  -v cj-listmonk-uploads:/listmonk/uploads \
  -e LISTMONK_app__address=0.0.0.0:9000 \
  -e LISTMONK_db__user=listmonk \
  -e LISTMONK_db__password="$DB_PASS" \
  -e LISTMONK_db__database=listmonk \
  -e LISTMONK_db__host=cj-listmonk-db \
  -e LISTMONK_db__port=5432 \
  -e LISTMONK_db__ssl_mode=disable \
  -e LISTMONK_ADMIN_USER=admin \
  -e LISTMONK_ADMIN_PASSWORD="$ADMIN_PASS" \
  -e TZ=Etc/UTC \
  listmonk/listmonk:latest \
  sh -c './listmonk --install --idempotent --yes --config "" && ./listmonk --upgrade --yes --config "" && ./listmonk --config ""'
ready=0
for _ in $(seq 1 90); do
  if curl -fsS -o /dev/null http://127.0.0.1/admin >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 2
done
if [ "$ready" -ne 1 ]; then echo "the email marketing app did not start" >&2; exit 1; fi
cat > "$USAGE_FILE" <<EOF
URL: https://$CJ_HOSTNAME/admin
Admin username: admin
Admin password: $ADMIN_PASS
Setup: open Settings -> SMTP in the admin to connect your sending provider.
Database password: $DB_PASS
EOF
