apt-get update
apt-get install -y docker.io curl ca-certificates openssl
systemctl enable --now docker
for _ in $(seq 1 60); do
  if docker info >/dev/null 2>&1; then break; fi
  sleep 1
done
docker network create cj-prestashop >/dev/null 2>&1 || true
DB_PASS=$(openssl rand -hex 16)
DB_ROOT=$(openssl rand -hex 16)
ADMIN_PASS=$(openssl rand -hex 12)
docker rm -f cj-prestashop-db cj-prestashop >/dev/null 2>&1 || true
docker run -d --name cj-prestashop-db --network cj-prestashop --restart unless-stopped \
  -e MYSQL_ROOT_PASSWORD="$DB_ROOT" \
  -e MYSQL_DATABASE=prestashop \
  -e MYSQL_USER=prestashop \
  -e MYSQL_PASSWORD="$DB_PASS" \
  -v cj-prestashop-db:/var/lib/mysql \
  mysql:8.0
ready=0
for _ in $(seq 1 60); do
  if docker exec cj-prestashop-db mysqladmin ping -h 127.0.0.1 -u root -p"$DB_ROOT" --silent >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 2
done
if [ "$ready" -ne 1 ]; then echo "the PrestaShop database did not become ready" >&2; exit 1; fi
docker run -d --name cj-prestashop --network cj-prestashop --restart unless-stopped \
  -p 80:80 \
  -v cj-prestashop-data:/var/www/html \
  -e DB_SERVER=cj-prestashop-db \
  -e DB_NAME=prestashop \
  -e DB_USER=prestashop \
  -e DB_PASSWD="$DB_PASS" \
  -e PS_INSTALL_AUTO=1 \
  -e PS_DOMAIN="$CJ_HOSTNAME" \
  -e PS_ENABLE_SSL=1 \
  -e PS_LANGUAGE=en \
  -e PS_COUNTRY=us \
  -e PS_FOLDER_ADMIN=admin \
  -e PS_FOLDER_INSTALL=install \
  -e ADMIN_MAIL="admin@$CJ_HOSTNAME" \
  -e ADMIN_PASSWD="$ADMIN_PASS" \
  prestashop/prestashop:latest
ready=0
for _ in $(seq 1 180); do
  code=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1/ || true)
  if [ "$code" != "000" ] && [ "$code" != "502" ] && [ "$code" != "503" ]; then
    ready=1
    break
  fi
  sleep 2
done
if [ "$ready" -ne 1 ]; then echo "the PrestaShop app did not start" >&2; exit 1; fi
cat > "$USAGE_FILE" <<EOF
URL: https://$CJ_HOSTNAME/
Admin URL: https://$CJ_HOSTNAME/admin
Admin email: admin@$CJ_HOSTNAME
Admin password: $ADMIN_PASS
Database password: $DB_PASS
EOF
