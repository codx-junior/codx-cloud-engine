apt-get update
apt-get install -y docker.io curl ca-certificates
systemctl enable --now docker
for _ in $(seq 1 60); do
  if docker info >/dev/null 2>&1; then break; fi
  sleep 1
done
docker rm -f cj-portainer >/dev/null 2>&1 || true
docker run -d --name cj-portainer --restart unless-stopped -p 80:9000 -v /var/run/docker.sock:/var/run/docker.sock -v cj-portainer-data:/data portainer/portainer-ce:latest
for _ in $(seq 1 90); do
  if curl -fsS http://127.0.0.1/ >/dev/null 2>&1; then break; fi
  sleep 2
done
cat > "$USAGE_FILE" <<EOF
URL: https://$CJ_HOSTNAME/
Admin account: open the URL and create the Portainer admin on first visit.
EOF
