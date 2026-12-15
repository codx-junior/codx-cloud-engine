apt-get update
apt-get install -y docker.io curl ca-certificates
systemctl enable --now docker
for _ in $(seq 1 60); do
  if docker info >/dev/null 2>&1; then break; fi
  sleep 1
done
DB_ROOT_PASS=$(openssl rand -hex 16)
DB_PASS=$(openssl rand -hex 16)
ADMIN_PASS=$(openssl rand -hex 12)
docker network inspect cj-nextcloud >/dev/null 2>&1 || docker network create cj-nextcloud
docker rm -f cj-nextcloud-db cj-nextcloud >/dev/null 2>&1 || true
docker run -d --name cj-nextcloud-db --restart unless-stopped --network cj-nextcloud -e MARIADB_ROOT_PASSWORD="$DB_ROOT_PASS" -e MARIADB_DATABASE=nextcloud -e MARIADB_USER=nextcloud -e MARIADB_PASSWORD="$DB_PASS" -v cj-nextcloud-db:/var/lib/mysql mariadb:11
for _ in $(seq 1 90); do
  if docker exec cj-nextcloud-db mariadb-admin ping -h 127.0.0.1 -u root -p"$DB_ROOT_PASS" --silent >/dev/null 2>&1; then break; fi
  sleep 2
done
docker run -d --name cj-nextcloud --restart unless-stopped --network cj-nextcloud -p 80:80 -e NEXTCLOUD_ADMIN_USER=admin -e NEXTCLOUD_ADMIN_PASSWORD="$ADMIN_PASS" -e NEXTCLOUD_TRUSTED_DOMAINS="$CJ_HOSTNAME" -e NEXTCLOUD_TRUSTED_PROXIES=10.201.0.1 -e MYSQL_HOST=cj-nextcloud-db -e MYSQL_DATABASE=nextcloud -e MYSQL_USER=nextcloud -e MYSQL_PASSWORD="$DB_PASS" -e OVERWRITECLIURL="https://$CJ_HOSTNAME" -e OVERWRITEPROTOCOL=https -v cj-nextcloud-data:/var/www/html nextcloud:latest
for _ in $(seq 1 120); do
  if curl -fsS http://127.0.0.1/status.php >/dev/null 2>&1; then break; fi
  sleep 2
done
cat > "$USAGE_FILE" <<EOF
URL: https://$CJ_HOSTNAME/
Username: admin
Password: $ADMIN_PASS
Database: nextcloud
Database user: nextcloud
Database password: $DB_PASS
EOF
