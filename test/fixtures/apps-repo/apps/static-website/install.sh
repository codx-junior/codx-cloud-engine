apt-get update
apt-get install -y nginx
mkdir -p /var/www/html
cat > /var/www/html/index.html <<HTML
<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>$CJ_HOSTNAME</title></head>
<body style="font-family:system-ui,sans-serif;max-width:760px;margin:4rem auto;padding:0 1rem">
<h1>It works</h1>
<p>This is the static website on <strong>$CJ_HOSTNAME</strong>.</p>
<p>Replace files in <code>/var/www/html</code> to publish your site.</p>
</body>
</html>
HTML
cat > /etc/nginx/sites-available/cj-static <<'NGINX'
server {
  listen 80 default_server;
  listen [::]:80 default_server;
  server_name _;
  root /var/www/html;
  index index.html;
  location / { try_files $uri $uri/ =404; }
}
NGINX
rm -f /etc/nginx/sites-enabled/default
ln -sf /etc/nginx/sites-available/cj-static /etc/nginx/sites-enabled/cj-static
nginx -t
systemctl enable --now nginx
systemctl reload nginx
cat > "$USAGE_FILE" <<EOF
URL: https://$CJ_HOSTNAME/
Document root: /var/www/html
EOF
