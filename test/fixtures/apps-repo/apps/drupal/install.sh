apt-get update
apt-get install -y docker.io curl ca-certificates openssl
systemctl enable --now docker
for _ in $(seq 1 60); do
  if docker info >/dev/null 2>&1; then break; fi
  sleep 1
done
docker network create cj-drupal >/dev/null 2>&1 || true
DB_PASS=$(openssl rand -hex 16)
DB_ROOT=$(openssl rand -hex 16)
docker rm -f cj-drupal-db cj-drupal >/dev/null 2>&1 || true
docker run -d --name cj-drupal-db --network cj-drupal --restart unless-stopped \
  -e MYSQL_ROOT_PASSWORD="$DB_ROOT" \
  -e MYSQL_DATABASE=drupal \
  -e MYSQL_USER=drupal \
  -e MYSQL_PASSWORD="$DB_PASS" \
  -v cj-drupal-db:/var/lib/mysql \
  mysql:8.0
ready=0
for _ in $(seq 1 60); do
  if docker exec cj-drupal-db mysqladmin ping -h 127.0.0.1 -u root -p"$DB_ROOT" --silent >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 2
done
if [ "$ready" -ne 1 ]; then echo "the Drupal database did not become ready" >&2; exit 1; fi
docker run -d --name cj-drupal --network cj-drupal --restart unless-stopped \
  -p 80:80 \
  -v cj-drupal-modules:/var/www/html/modules \
  -v cj-drupal-profiles:/var/www/html/profiles \
  -v cj-drupal-themes:/var/www/html/themes \
  -v cj-drupal-sites:/var/www/html/sites \
  drupal:11-apache
ready=0
for _ in $(seq 1 90); do
  code=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1/ || true)
  if [ "$code" != "000" ] && [ "$code" != "502" ] && [ "$code" != "503" ]; then
    ready=1
    break
  fi
  sleep 2
done
if [ "$ready" -ne 1 ]; then echo "the Drupal app did not start" >&2; exit 1; fi
cat > "$USAGE_FILE" <<EOF
URL: https://$CJ_HOSTNAME/
Setup: open the URL and complete the Drupal setup wizard to create the site and admin account.
Database type: MySQL
Database host: cj-drupal-db
Database name: drupal
Database user: drupal
Database password: $DB_PASS
EOF
