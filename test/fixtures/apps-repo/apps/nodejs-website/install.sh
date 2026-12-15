apt-get update
apt-get install -y nginx curl ca-certificates gnupg
curl -fsSL https://deb.nodesource.com/setup_24.x | bash -
apt-get install -y nodejs
APP_DIR=/opt/cj-node-site
mkdir -p "$APP_DIR"
cat > "$APP_DIR/server.js" <<'JS'
const http = require('node:http')
const hostname = process.env.CJ_HOSTNAME || 'localhost'
const port = Number(process.env.PORT || 3000)
http.createServer((request, response) => {
  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  response.end('<!doctype html><html><head><meta charset="utf-8"><title>' + hostname + '</title></head><body style="font-family:system-ui,sans-serif;max-width:760px;margin:4rem auto;padding:0 1rem"><h1>It works</h1><p>Node.js website on <strong>' + hostname + '</strong>.</p><p>Edit <code>/opt/cj-node-site/server.js</code> and restart <code>cj-node-site</code>.</p></body></html>')
}).listen(port, '127.0.0.1', () => console.log('listening on ' + port))
JS
cat > /etc/systemd/system/cj-node-site.service <<UNIT
[Unit]
Description=cj-node-site
After=network-online.target
Wants=network-online.target

[Service]
User=www-data
Group=www-data
WorkingDirectory=$APP_DIR
Environment=CJ_HOSTNAME=$CJ_HOSTNAME
Environment=PORT=3000
ExecStart=/usr/bin/node $APP_DIR/server.js
Restart=always

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable --now cj-node-site
cat > /etc/nginx/sites-available/cj-node-site <<'NGINX'
server {
  listen 80 default_server;
  listen [::]:80 default_server;
  server_name _;
  location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
  }
}
NGINX
rm -f /etc/nginx/sites-enabled/default
ln -sf /etc/nginx/sites-available/cj-node-site /etc/nginx/sites-enabled/cj-node-site
nginx -t
systemctl enable --now nginx
systemctl reload nginx
cat > "$USAGE_FILE" <<EOF
URL: https://$CJ_HOSTNAME/
Application directory: /opt/cj-node-site
Service: cj-node-site
EOF
