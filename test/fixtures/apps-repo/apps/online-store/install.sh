apt-get update
apt-get install -y nginx mariadb-server php-fpm php-cli php-mysql php-curl php-gd php-mbstring php-xml php-zip unzip curl ca-certificates openssl
systemctl enable --now mariadb
for _ in $(seq 1 60); do
  if mysqladmin ping --silent >/dev/null 2>&1; then break; fi
  sleep 1
done
DB_PASS=$(openssl rand -hex 16)
ADMIN_PASS=$(openssl rand -hex 12)
mysql <<SQL
CREATE DATABASE IF NOT EXISTS wordpress CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER IF NOT EXISTS 'wordpress'@'localhost' IDENTIFIED BY '$DB_PASS';
ALTER USER 'wordpress'@'localhost' IDENTIFIED BY '$DB_PASS';
GRANT ALL PRIVILEGES ON wordpress.* TO 'wordpress'@'localhost';
FLUSH PRIVILEGES;
SQL
mkdir -p /var/www/wordpress
curl -fsSL https://wordpress.org/latest.tar.gz -o /tmp/wordpress.tar.gz
tar -xzf /tmp/wordpress.tar.gz -C /var/www/wordpress --strip-components=1
curl -fsSL https://raw.githubusercontent.com/wp-cli/builds/gh-pages/phar/wp-cli.phar -o /usr/local/bin/wp
chmod +x /usr/local/bin/wp
cd /var/www/wordpress
wp config create --dbname=wordpress --dbuser=wordpress --dbpass="$DB_PASS" --dbhost=127.0.0.1 --skip-check --allow-root
wp core install --url="https://$CJ_HOSTNAME" --title="Online Store on $CJ_HOSTNAME" --admin_user=admin --admin_password="$ADMIN_PASS" --admin_email="admin@$CJ_HOSTNAME" --skip-email --allow-root
wp plugin install woocommerce --activate --allow-root
wp theme install storefront --activate --allow-root
chown -R www-data:www-data /var/www/wordpress
PHP_VERSION=$(php -r 'echo PHP_MAJOR_VERSION.".".PHP_MINOR_VERSION;')
PHP_SOCK="/run/php/php$PHP_VERSION-fpm.sock"
cat > /etc/nginx/sites-available/cj-online-store <<'NGINX'
server {
  listen 80 default_server;
  listen [::]:80 default_server;
  server_name _;
  root /var/www/wordpress;
  index index.php index.html;
  client_max_body_size 64m;
  location / { try_files $uri $uri/ /index.php?$args; }
  location ~ /\.php$ {
    include snippets/fastcgi-php.conf;
    fastcgi_pass unix:__PHP_SOCK__;
  }
}
NGINX
sed -i "s|__PHP_SOCK__|$PHP_SOCK|" /etc/nginx/sites-available/cj-online-store
rm -f /etc/nginx/sites-enabled/default
ln -sf /etc/nginx/sites-available/cj-online-store /etc/nginx/sites-enabled/cj-online-store
nginx -t
systemctl enable --now nginx "php$PHP_VERSION-fpm"
systemctl reload nginx
cat > "$USAGE_FILE" <<EOF
URL: https://$CJ_HOSTNAME/
Admin URL: https://$CJ_HOSTNAME/wp-admin/
Username: admin
Password: $ADMIN_PASS
Store setup: WooCommerce is active. Follow the WooCommerce setup wizard in the admin to add products and payments.
Database: wordpress
Database user: wordpress
Database password: $DB_PASS
EOF
