apt-get update
apt-get install -y docker.io curl ca-certificates openssl
systemctl enable --now docker
for _ in $(seq 1 60); do
  if docker info >/dev/null 2>&1; then break; fi
  sleep 1
done
mkdir -p /opt/cj-vikunja/files /opt/cj-vikunja/db
chown -R 1000:1000 /opt/cj-vikunja/files /opt/cj-vikunja/db
SECRET=$(openssl rand -hex 32)
docker rm -f cj-vikunja >/dev/null 2>&1 || true
docker run -d --name cj-vikunja --restart unless-stopped \
  -p 80:3456 \
  -e VIKUNJA_SERVICE_PUBLICURL="https://$CJ_HOSTNAME/" \
  -e VIKUNJA_SERVICE_SECRET="$SECRET" \
  -e VIKUNJA_DATABASE_TYPE=sqlite \
  -e VIKUNJA_DATABASE_PATH=/db/vikunja.db \
  -e VIKUNJA_SERVICE_ENABLEREGISTRATION=true \
  -v /opt/cj-vikunja/files:/app/vikunja/files \
  -v /opt/cj-vikunja/db:/db \
  vikunja/vikunja:latest
ready=0
for _ in $(seq 1 90); do
  if curl -fsS -o /dev/null http://127.0.0.1/ >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 2
done
if [ "$ready" -ne 1 ]; then echo "the project management app did not start" >&2; exit 1; fi
cat > "$USAGE_FILE" <<EOF
URL: https://$CJ_HOSTNAME/
First account: open the URL and create your account; registration is enabled for setup.
After setup: disable registration in Vikunja settings if the instance is only for your team.
EOF
