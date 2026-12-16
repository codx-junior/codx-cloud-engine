apt-get update
apt-get install -y docker.io curl ca-certificates openssl
systemctl enable --now docker
for _ in $(seq 1 60); do
  if docker info >/dev/null 2>&1; then break; fi
  sleep 1
done
docker network create cj-nitropage >/dev/null 2>&1 || true
DB_PASS=$(openssl rand -hex 16)
NP_AUTH_SALT=$(openssl rand -hex 16)
NP_AUTH_PASSWORD=$(openssl rand -hex 32)
docker rm -f cj-nitropage-db cj-nitropage >/dev/null 2>&1 || true
docker run -d --name cj-nitropage-db --network cj-nitropage --restart unless-stopped \
  -e POSTGRES_USER=nitropage \
  -e POSTGRES_PASSWORD="$DB_PASS" \
  -e POSTGRES_DB=nitropage \
  -v cj-nitropage-db:/var/lib/postgresql/data \
  postgres:17-alpine
ready=0
for _ in $(seq 1 60); do
  if docker exec cj-nitropage-db pg_isready -U nitropage >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 2
done
if [ "$ready" -ne 1 ]; then echo "the Nitropage database did not become ready" >&2; exit 1; fi
docker run -d --name cj-nitropage --network cj-nitropage --restart unless-stopped \
  -p 80:3000 \
  -e DATABASE_URL="postgresql://nitropage:$DB_PASS@cj-nitropage-db:5432/nitropage" \
  -e PORT=3000 \
  -e NP_AUTH_SALT="$NP_AUTH_SALT" \
  -e NP_AUTH_PASSWORD="$NP_AUTH_PASSWORD" \
  nitropage/nitropage:latest
ready=0
for _ in $(seq 1 90); do
  code=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1/admin || true)
  if [ "$code" != "000" ] && [ "$code" != "502" ] && [ "$code" != "503" ]; then
    ready=1
    break
  fi
  sleep 2
done
if [ "$ready" -ne 1 ]; then echo "the Nitropage app did not start" >&2; exit 1; fi
cat > "$USAGE_FILE" <<EOF
URL: https://$CJ_HOSTNAME/admin
Setup: open the URL and create the first administration user in the form.
Then create your first project and use the visual editor to build a page.
Database password: $DB_PASS
EOF
