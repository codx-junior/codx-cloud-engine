apt-get update
apt-get install -y docker.io curl ca-certificates
systemctl enable --now docker
for _ in $(seq 1 60); do
  if docker info >/dev/null 2>&1; then break; fi
  sleep 1
done
docker rm -f cj-n8n >/dev/null 2>&1 || true
docker run -d --name cj-n8n --restart unless-stopped -p 80:5678 -e N8N_HOST="$CJ_HOSTNAME" -e N8N_PROTOCOL=https -e WEBHOOK_URL="https://$CJ_HOSTNAME/" -e GENERIC_TIMEZONE=UTC -v cj-n8n-data:/home/node/.n8n n8nio/n8n:latest
for _ in $(seq 1 120); do
  if curl -fsS http://127.0.0.1/healthz >/dev/null 2>&1; then break; fi
  sleep 2
done
cat > "$USAGE_FILE" <<EOF
URL: https://$CJ_HOSTNAME/
Owner account: open the URL and create the n8n owner account on first visit.
EOF
