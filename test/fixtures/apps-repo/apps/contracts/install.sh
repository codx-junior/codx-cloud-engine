apt-get update
apt-get install -y docker.io curl ca-certificates openssl
systemctl enable --now docker
for _ in $(seq 1 60); do
  if docker info >/dev/null 2>&1; then break; fi
  sleep 1
done
SECRET_KEY_BASE=$(openssl rand -hex 64)
ENCRYPTION_SECRET=$(openssl rand -hex 32)
mkdir -p /opt/cj-docuseal/data
docker rm -f cj-docuseal >/dev/null 2>&1 || true
docker run -d --name cj-docuseal --restart unless-stopped \
  -p 80:3000 \
  -v /opt/cj-docuseal/data:/data/docuseal \
  -e SECRET_KEY_BASE="$SECRET_KEY_BASE" \
  -e ENCRYPTION_SECRET="$ENCRYPTION_SECRET" \
  -e APP_URL="https://$CJ_HOSTNAME" \
  docuseal/docuseal:latest
ready=0
for _ in $(seq 1 90); do
  if curl -fsS -o /dev/null http://127.0.0.1/ >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 2
done
if [ "$ready" -ne 1 ]; then echo "the contracts app did not start" >&2; exit 1; fi
cat > "$USAGE_FILE" <<EOF
URL: https://$CJ_HOSTNAME/
First account: open the URL to create the first administrator account.
Setup: upload a PDF or DOCX template, add signature fields and send it for signing.
EOF
