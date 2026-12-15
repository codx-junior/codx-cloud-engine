apt-get update
apt-get install -y docker.io curl ca-certificates
systemctl enable --now docker
for _ in $(seq 1 60); do
  if docker info >/dev/null 2>&1; then break; fi
  sleep 1
done
TOKEN=$(openssl rand -hex 24)
docker rm -f cj-jupyter >/dev/null 2>&1 || true
docker run -d --name cj-jupyter --restart unless-stopped -p 80:8888 -e JUPYTER_TOKEN="$TOKEN" -v cj-jupyter-work:/home/jovyan/work jupyter/base-notebook:latest
for _ in $(seq 1 120); do
  if curl -fsS http://127.0.0.1/ >/dev/null 2>&1; then break; fi
  sleep 2
done
cat > "$USAGE_FILE" <<EOF
URL: https://$CJ_HOSTNAME/lab
Token: $TOKEN
Login URL: https://$CJ_HOSTNAME/login?token=$TOKEN
EOF
