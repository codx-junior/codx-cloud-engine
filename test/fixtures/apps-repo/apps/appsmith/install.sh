apt-get update
apt-get install -y docker.io curl ca-certificates openssl
systemctl enable --now docker
for _ in $(seq 1 60); do
  if docker info >/dev/null 2>&1; then break; fi
  sleep 1
done
docker rm -f cj-appsmith >/dev/null 2>&1 || true
docker run -d --name cj-appsmith --restart unless-stopped \
  -p 80:80 \
  -v cj-appsmith-stacks:/appsmith-stacks \
  -e APPSMITH_ADMIN_EMAILS="admin@$CJ_HOSTNAME" \
  -e APPSMITH_DISABLE_TELEMETRY=true \
  appsmith/appsmith-ce:latest
ready=0
for _ in $(seq 1 180); do
  code=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1/ || true)
  if [ "$code" != "000" ] && [ "$code" != "502" ] && [ "$code" != "503" ]; then
    ready=1
    break
  fi
  sleep 2
done
if [ "$ready" -ne 1 ]; then echo "the Appsmith app did not start" >&2; exit 1; fi
cat > "$USAGE_FILE" <<EOF
URL: https://$CJ_HOSTNAME/
Setup: open the URL and complete the first-run form to create the administrator account.
Use admin@$CJ_HOSTNAME as the administrator email, then connect your database or API and build your app.
EOF
