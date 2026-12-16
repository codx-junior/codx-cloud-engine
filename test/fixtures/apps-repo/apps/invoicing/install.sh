apt-get update
apt-get install -y docker.io curl ca-certificates openssl
systemctl enable --now docker
for _ in $(seq 1 60); do
  if docker info >/dev/null 2>&1; then break; fi
  sleep 1
done
docker network create cj-invoicing >/dev/null 2>&1 || true
DB_PASS=$(openssl rand -hex 16)
DB_ROOT=$(openssl rand -hex 16)
ADMIN_PASS=$(openssl rand -hex 12)
APP_KEY="base64:$(openssl rand -base64 32)"
mkdir -p /opt/cj-invoicing/public /opt/cj-invoicing/storage /opt/cj-invoicing/nginx
chown -R 1500:1500 /opt/cj-invoicing/public /opt/cj-invoicing/storage
cat > /opt/cj-invoicing/nginx/default.conf <<'NGINX'
types { text/javascript mjs; }
server {
  listen 80 default_server;
  listen [::]:80 default_server;
  server_name _;
  server_tokens off;
  client_max_body_size 100M;
  root /var/www/app/public/;
  index index.php;
  location / { try_files $uri $uri/ /index.php?$query_string; }
  location = /favicon.ico { access_log off; log_not_found off; }
  location = /robots.txt { access_log off; log_not_found off; }
  location ~* /storage/.*\.php$ { return 503; }
  location ~ \.php$ {
    fastcgi_split_path_info ^(.+\.php)(/.+)$;
    fastcgi_pass cj-invoicing-app:9000;
    fastcgi_index index.php;
    include fastcgi_params;
    fastcgi_param SCRIPT_FILENAME $document_root$fastcgi_script_name;
    fastcgi_intercept_errors off;
    fastcgi_buffer_size 16k;
    fastcgi_buffers 4 16k;
  }
}
NGINX
docker rm -f cj-invoicing-db cj-invoicing-app cj-invoicing-nginx >/dev/null 2>&1 || true
docker run -d --name cj-invoicing-db --network cj-invoicing --restart unless-stopped \
  -e MYSQL_ROOT_PASSWORD="$DB_ROOT" \
  -e MYSQL_DATABASE=ninja \
  -e MYSQL_USER=ninja \
  -e MYSQL_PASSWORD="$DB_PASS" \
  -v cj-invoicing-db:/var/lib/mysql \
  mysql:8
ready=0
for _ in $(seq 1 60); do
  if docker exec cj-invoicing-db mysqladmin ping -h 127.0.0.1 -u root -p"$DB_ROOT" --silent >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 2
done
if [ "$ready" -ne 1 ]; then echo "the invoicing database did not become ready" >&2; exit 1; fi
docker run -d --name cj-invoicing-app --network cj-invoicing --restart unless-stopped \
  -v /opt/cj-invoicing/public:/var/www/app/public \
  -v /opt/cj-invoicing/storage:/var/www/app/storage \
  -e APP_ENV=production \
  -e APP_KEY="$APP_KEY" \
  -e APP_URL="https://$CJ_HOSTNAME" \
  -e APP_DEBUG=false \
  -e REQUIRE_HTTPS=false \
  -e TRUSTED_PROXIES='*' \
  -e QUEUE_CONNECTION=database \
  -e DB_HOST=cj-invoicing-db \
  -e DB_PORT=3306 \
  -e DB_DATABASE=ninja \
  -e DB_USERNAME=ninja \
  -e DB_PASSWORD="$DB_PASS" \
  -e IN_USER_EMAIL="admin@$CJ_HOSTNAME" \
  -e IN_PASSWORD="$ADMIN_PASS" \
  -e IS_DOCKER=true \
  -e PDF_GENERATOR=snappdf \
  invoiceninja/invoiceninja:5
docker run -d --name cj-invoicing-nginx --network cj-invoicing --restart unless-stopped \
  -p 80:80 \
  -v /opt/cj-invoicing/nginx/default.conf:/etc/nginx/conf.d/default.conf:ro \
  -v /opt/cj-invoicing/public:/var/www/app/public:ro \
  nginx:alpine
ready=0
for _ in $(seq 1 120); do
  code=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1/ || true)
  if [ "$code" != "000" ] && [ "$code" != "502" ] && [ "$code" != "503" ]; then
    ready=1
    break
  fi
  sleep 2
done
if [ "$ready" -ne 1 ]; then echo "the invoicing app did not start" >&2; exit 1; fi
cat > "$USAGE_FILE" <<EOF
URL: https://$CJ_HOSTNAME/
Admin email: admin@$CJ_HOSTNAME
Admin password: $ADMIN_PASS
Database password: $DB_PASS
EOF
