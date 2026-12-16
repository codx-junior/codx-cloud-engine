apt-get update
apt-get install -y docker.io curl ca-certificates openssl
systemctl enable --now docker
for _ in $(seq 1 60); do
  if docker info >/dev/null 2>&1; then break; fi
  sleep 1
done
JWT_SECRET=$(openssl rand -hex 32)
docker rm -f cj-nocodb >/dev/null 2>&1 || true
docker run -d --name cj-nocodb --restart unless-stopped \
  -p 80:8080 \
  -v cj-nocodb-data:/usr/app/data/ \
  -e NC_AUTH_JWT_SECRET="$JWT_SECRET" \
  -e NC_DISABLE_TELEMETRY=true \
  nocodb/nocodb:latest
ready=0
for _ in $(seq 1 120); do
  code=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1/ || true)
  if [ "$code" != "000" ] && [ "$code" != "502" ] && [ "$code" != "503" ]; then
    ready=1
    break
  fi
  sleep 2
done
if [ "$ready" -ne 1 ]; then echo "the NocoDB app did not start" >&2; exit 1; fi
cat > "$USAGE_FILE" <<EOF
URL: https://$CJ_HOSTNAME/
Setup: open the URL and create the first administrator account.
Then create a base and use its REST API or connect a mobile app to it.
EOF
