apt-get update
apt-get install -y docker.io curl ca-certificates
systemctl enable --now docker
for _ in $(seq 1 60); do
  if docker info >/dev/null 2>&1; then break; fi
  sleep 1
done
VERSION=$(docker version --format '{{.Server.Version}}' 2>/dev/null || echo unknown)
cat > "$USAGE_FILE" <<EOF
Docker: installed and enabled
Docker server version: $VERSION
SSH: use the server SSH access and run: docker run --rm -p 80:80 nginx
EOF
