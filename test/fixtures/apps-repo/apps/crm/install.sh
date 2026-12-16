apt-get update
apt-get install -y docker.io curl ca-certificates openssl
systemctl enable --now docker
for _ in $(seq 1 60); do
  if docker info >/dev/null 2>&1; then break; fi
  sleep 1
done
docker network create cj-crm >/dev/null 2>&1 || true
DB_PASS=$(openssl rand -hex 16)
DB_ROOT=$(openssl rand -hex 16)
ADMIN_PASS=$(openssl rand -hex 12)
docker rm -f cj-crm-db cj-crm cj-crm-daemon >/dev/null 2>&1 || true
docker run -d --name cj-crm-db --network cj-crm --restart unless-stopped \
  -e MARIADB_ROOT_PASSWORD="$DB_ROOT" \
  -e MARIADB_DATABASE=espocrm \
  -e MARIADB_USER=espocrm \
  -e MARIADB_PASSWORD="$DB_PASS" \
  -v cj-crm-db:/var/lib/mysql \
  mariadb:latest
ready=0
for _ in $(seq 1 60); do
  if docker exec cj-crm-db mariadb-admin ping -h 127.0.0.1 -u root -p"$DB_ROOT" --silent >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 2
done
if [ "$ready" -ne 1 ]; then echo "the CRM database did not become ready" >&2; exit 1; fi
docker run -d --name cj-crm --network cj-crm --restart unless-stopped \
  -p 80:80 \
  -e ESPOCRM_DATABASE_HOST=cj-crm-db \
  -e ESPOCRM_DATABASE_USER=espocrm \
  -e ESPOCRM_DATABASE_PASSWORD="$DB_PASS" \
  -e ESPOCRM_ADMIN_USERNAME=admin \
  -e ESPOCRM_ADMIN_PASSWORD="$ADMIN_PASS" \
  -e ESPOCRM_SITE_URL="https://$CJ_HOSTNAME" \
  -v cj-crm-data:/var/www/html/data \
  -v cj-crm-custom:/var/www/html/custom \
  -v cj-crm-custom-client:/var/www/html/client/custom \
  espocrm:latest
ready=0
for _ in $(seq 1 90); do
  if docker exec cj-crm bin/command app-check >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 2
done
docker run -d --name cj-crm-daemon --network cj-crm --restart unless-stopped \
  --volumes-from cj-crm \
  --entrypoint docker-daemon.sh \
  espocrm:latest
if [ "$ready" -ne 1 ]; then echo "the CRM app did not become ready" >&2; exit 1; fi
cat > "$USAGE_FILE" <<EOF
URL: https://$CJ_HOSTNAME/
Admin username: admin
Admin password: $ADMIN_PASS
Database password: $DB_PASS
EOF
