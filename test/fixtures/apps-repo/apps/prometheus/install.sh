apt-get update
apt-get install -y docker.io curl ca-certificates
systemctl enable --now docker
for _ in $(seq 1 60); do
  if docker info >/dev/null 2>&1; then break; fi
  sleep 1
done
mkdir -p /opt/cj-prometheus
cat > /opt/cj-prometheus/prometheus.yml <<'YAML'
global:
  scrape_interval: 15s
scrape_configs:
  - job_name: prometheus
    static_configs:
      - targets: ['localhost:9090']
YAML
docker rm -f cj-prometheus >/dev/null 2>&1 || true
docker run -d --name cj-prometheus --restart unless-stopped -p 80:9090 -v /opt/cj-prometheus/prometheus.yml:/etc/prometheus/prometheus.yml:ro -v cj-prometheus-data:/prometheus prom/prometheus:latest --config.file=/etc/prometheus/prometheus.yml --storage.tsdb.path=/prometheus
for _ in $(seq 1 90); do
  if curl -fsS http://127.0.0.1/-/healthy >/dev/null 2>&1; then break; fi
  sleep 2
done
cat > "$USAGE_FILE" <<EOF
URL: https://$CJ_HOSTNAME/
No login is enabled by default.
Configuration: /opt/cj-prometheus/prometheus.yml
EOF
