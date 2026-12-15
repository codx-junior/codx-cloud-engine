apt-get update
apt-get install -y nginx curl ca-certificates gnupg openssl
curl -fsSL https://deb.nodesource.com/setup_24.x | bash -
apt-get install -y nodejs
npm install -g @deepseek-ai/dsh@latest
id -u dsh >/dev/null 2>&1 || useradd --system --create-home --home-dir /var/lib/dsh --shell /bin/bash dsh
install -d -o dsh -g dsh /var/lib/dsh /var/lib/dsh/.dsh
cat > /etc/systemd/system/cj-dsh.service <<UNIT
[Unit]
Description=DeepSeek Harness web UI
After=network-online.target
Wants=network-online.target

[Service]
User=dsh
Group=dsh
Environment=HOME=/var/lib/dsh
Environment=DSH_HOME=/var/lib/dsh/.dsh
WorkingDirectory=/var/lib/dsh
ExecStart=/usr/bin/dsh --profile web --no-open --host 127.0.0.1 --port 3080 --trusted-host $CJ_HOSTNAME --public-url https://$CJ_HOSTNAME/dsh/
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
UNIT
cat > /etc/nginx/sites-available/cj-dsh <<'NGINX'
server {
  listen 80 default_server;
  listen [::]:80 default_server;
  server_name _;
  client_max_body_size 100m;
  location = /dsh {
    return 301 /dsh/$is_args$args;
  }
  location = / {
    return 302 /dsh/;
  }
  location /dsh/ {
    proxy_pass http://127.0.0.1:3080/;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    # DSH serves from the listener root; this mount is its /dsh/ prefix.
    proxy_cookie_path / /dsh/;
    proxy_cookie_flags ~.* secure;
    proxy_read_timeout 3600s;
    proxy_send_timeout 3600s;
    proxy_buffering off;
  }
}
NGINX
rm -f /etc/nginx/sites-enabled/default
ln -sf /etc/nginx/sites-available/cj-dsh /etc/nginx/sites-enabled/cj-dsh
nginx -t
systemctl enable --now nginx
# The nginx package may already have started with its default site; reload so
# the generated DSH site actually replaces it.
systemctl reload nginx
systemctl daemon-reload
systemctl enable --now cj-dsh.service
LAUNCH_URL=""
for _ in $(seq 1 90); do
  LAUNCH_URL=$(journalctl -u cj-dsh --no-pager -o cat 2>/dev/null | sed -E 's/\x1b\[[0-9;]*[A-Za-z]//g' | grep -F 'dsh web:' | tail -n 1 | grep -oE 'https?://[^ ]+' || true)
  if [ -n "$LAUNCH_URL" ]; then break; fi
  sleep 2
done
cat > "$USAGE_FILE" <<EOF
URL: https://$CJ_HOSTNAME/dsh/
DSH launch URL (contains the one-time process token): $LAUNCH_URL
Open the DSH launch URL to sign in. DSH authenticates with its process token; nginx forwards directly to DSH with no HTTP basic auth.
The token changes when DSH restarts. If this URL stopped working: journalctl -u cj-dsh -n 200 --no-pager | grep 'dsh web:'
EOF
