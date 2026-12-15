apt-get update
apt-get install -y docker.io curl ca-certificates
systemctl enable --now docker
for _ in $(seq 1 60); do
  if docker info >/dev/null 2>&1; then break; fi
  sleep 1
done
ADMIN_PASS=$(openssl rand -hex 12)
docker rm -f cj-grafana >/dev/null 2>&1 || true
docker run -d --name cj-grafana --restart unless-stopped -p 80:3000 -e GF_SECURITY_ADMIN_USER=admin -e GF_SECURITY_ADMIN_PASSWORD="$ADMIN_PASS" -e GF_SERVER_ROOT_URL="https://$CJ_HOSTNAME/" -v cj-grafana-data:/var/lib/grafana grafana/grafana-oss:latest
for _ in $(seq 1 90); do
  if curl -fsS http://127.0.0.1/api/health >/dev/null 2>&1; then break; fi
  sleep 2
done
cat > "$USAGE_FILE" <<EOF
URL: https://$CJ_HOSTNAME/
Username: admin
Password: $ADMIN_PASS
EOF
