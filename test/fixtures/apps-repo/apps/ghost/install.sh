apt-get update
apt-get install -y docker.io curl ca-certificates
systemctl enable --now docker
for _ in $(seq 1 60); do
  if docker info >/dev/null 2>&1; then break; fi
  sleep 1
done
DB_ROOT_PASS=$(openssl rand -hex 16)
DB_PASS=$(openssl rand -hex 16)
docker network inspect cj-ghost >/dev/null 2>&1 || docker network create cj-ghost
docker rm -f cj-ghost-db cj-ghost >/dev/null 2>&1 || true
docker run -d --name cj-ghost-db --restart unless-stopped --network cj-ghost -e MARIADB_ROOT_PASSWORD="$DB_ROOT_PASS" -e MARIADB_DATABASE=ghost -e MARIADB_USER=ghost -e MARIADB_PASSWORD="$DB_PASS" -v cj-ghost-db:/var/lib/mysql mariadb:11
for _ in $(seq 1 90); do
  if docker exec cj-ghost-db mariadb-admin ping -h 127.0.0.1 -u root -p"$DB_ROOT_PASS" --silent >/dev/null 2>&1; then break; fi
  sleep 2
done
docker run -d --name cj-ghost --restart unless-stopped --network cj-ghost -p 80:2368 -e url="https://$CJ_HOSTNAME" -e database__client=mysql -e database__connection__host=cj-ghost-db -e database__connection__user=ghost -e database__connection__password="$DB_PASS" -e database__connection__database=ghost -v cj-ghost-content:/var/lib/ghost/content ghost:5
for _ in $(seq 1 120); do
  if curl -fsS http://127.0.0.1/ >/dev/null 2>&1; then break; fi
  sleep 2
done
cat > "$USAGE_FILE" <<EOF
URL: https://$CJ_HOSTNAME/
Owner account: open the URL and create the Ghost owner account on first visit.
Admin URL: https://$CJ_HOSTNAME/ghost/
Database: ghost
Database user: ghost
Database password: $DB_PASS
EOF
