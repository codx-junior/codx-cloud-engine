apt-get update
apt-get install -y docker.io curl ca-certificates
systemctl enable --now docker
for _ in $(seq 1 60); do
  if docker info >/dev/null 2>&1; then break; fi
  sleep 1
done
ADMIN_PASS=$(openssl rand -hex 12)
docker rm -f cj-code-server >/dev/null 2>&1 || true
docker run -d --name cj-code-server --restart unless-stopped -p 80:8080 -e PASSWORD="$ADMIN_PASS" -v cj-code-server-data:/home/coder/project codercom/code-server:latest
for _ in $(seq 1 120); do
  if curl -fsS http://127.0.0.1/healthz >/dev/null 2>&1; then break; fi
  sleep 2
done
cat > "$USAGE_FILE" <<EOF
URL: https://$CJ_HOSTNAME/
Password: $ADMIN_PASS
EOF
