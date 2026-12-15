apt-get update
apt-get install -y docker.io curl ca-certificates
systemctl enable --now docker
for _ in $(seq 1 60); do
  if docker info >/dev/null 2>&1; then break; fi
  sleep 1
done
ADMIN_PASS=$(openssl rand -hex 12)
docker rm -f cj-gitea >/dev/null 2>&1 || true
docker run -d --name cj-gitea --restart unless-stopped -p 80:3000 -v cj-gitea-data:/data -e GITEA__database__DB_TYPE=sqlite3 -e GITEA__security__INSTALL_LOCK=true -e GITEA__server__DOMAIN="$CJ_HOSTNAME" -e GITEA__server__ROOT_URL="https://$CJ_HOSTNAME/" -e GITEA__server__HTTP_PORT=3000 -e GITEA__server__SSH_DOMAIN="$CJ_HOSTNAME" gitea/gitea:latest
for _ in $(seq 1 90); do
  if curl -fsS http://127.0.0.1/api/v1/version >/dev/null 2>&1; then break; fi
  sleep 2
done
docker exec -u git cj-gitea gitea admin user create --username admin --password "$ADMIN_PASS" --email "admin@$CJ_HOSTNAME" --admin --must-change-password=false || true
cat > "$USAGE_FILE" <<EOF
URL: https://$CJ_HOSTNAME/
Username: admin
Password: $ADMIN_PASS
EOF
