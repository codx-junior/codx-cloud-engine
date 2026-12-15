apt-get update
apt-get install -y docker.io curl ca-certificates
systemctl enable --now docker
for _ in $(seq 1 60); do
  if docker info >/dev/null 2>&1; then break; fi
  sleep 1
done
docker rm -f cj-uptime-kuma >/dev/null 2>&1 || true
docker run -d --name cj-uptime-kuma --restart unless-stopped -p 80:3001 -v cj-uptime-kuma-data:/app/data louislam/uptime-kuma:1
for _ in $(seq 1 90); do
  if curl -fsS http://127.0.0.1/ >/dev/null 2>&1; then break; fi
  sleep 2
done
cat > "$USAGE_FILE" <<EOF
URL: https://$CJ_HOSTNAME/
Admin account: open the URL and create the admin on first visit.
EOF
