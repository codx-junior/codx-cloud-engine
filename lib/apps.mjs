// Built-in application catalog.
//
// An "app" is the Hetzner-Cloud-style deployment preset: it names a service the
// server should run (WordPress, codx-junior, DeepSeek Harness, ...) and carries
// the cloud-init installer that turns a fresh image into that service.
//
// Apps are not templates. A template picks the machine (CPU/RAM/disk/image),
// an app picks what runs on it. A server may use both: the template supplies
// the server type, the app supplies the workload and the usage output.
//
// The installer is shipped inside the NoCloud vendor-data, separate from the
// tenant's user-data, so it does not need to be requested by the caller and the
// 32 KiB user-data limit never truncates it. The script writes:
//
//   /var/lib/cj-app/state   running | done | failed
//   /var/lib/cj-app/usage   human-readable connection details
//   /var/lib/cj-app/install.log
//
// The control plane reads those files over qemu-guest-agent and keeps them in
// the server_app_deployments table, so the output survives reboots, restarts
// and even deletion of the server row.

import { db, now } from './db.mjs'

const APP_IMAGE = 'ubuntu-24.04'

// Every installer gets this preamble. It makes the log the single source of
// truth, records failures instead of silently leaving a half-installed app and
// frees port 80 from the landing page when the app owns the web front door.
function shellScript(app, server, body) {
  const prelude = app.port === 80
    ? 'systemctl disable --now cj-landing.service >/dev/null 2>&1 || true'
    : ': # this app does not take over port 80'
  return `#!/bin/bash
# cj-cloud app installer: ${app.id}
set -Eeuo pipefail
export DEBIAN_FRONTEND=noninteractive
APP_DIR=/var/lib/cj-app
STATE_FILE=$APP_DIR/state
USAGE_FILE=$APP_DIR/usage
LOG_FILE=$APP_DIR/install.log
CJ_HOSTNAME=${JSON.stringify(server.hostname || 'localhost')}
mkdir -p "$APP_DIR"
exec >>"$LOG_FILE" 2>&1
finish() {
  rc=$?
  if [ "$rc" -eq 0 ]; then
    printf 'done\\n' > "$STATE_FILE"
  else
    printf 'failed\\n' > "$STATE_FILE"
    echo "[cj-app] ${app.id} failed with exit code $rc"
  fi
}
trap finish EXIT
printf 'running\\n' > "$STATE_FILE"
echo "[cj-app] ${app.id} starting $(date -u +%FT%TZ)"
${prelude}
${body}
echo "[cj-app] ${app.id} finished $(date -u +%FT%TZ)"
`
}

// Shared Docker setup for the container-based apps. The stock Ubuntu package is
// intentionally used instead of get.docker.com: it is available offline in the
// image's package mirrors and has a predictable upgrade path.
const DOCKER_SETUP = `apt-get update
apt-get install -y docker.io curl ca-certificates
systemctl enable --now docker
for _ in $(seq 1 60); do
  if docker info >/dev/null 2>&1; then break; fi
  sleep 1
done`

const APPS = [
  {
    id: 'dsh',
    name: 'DeepSeek Harness (DSH)',
    category: 'AI',
    description:
      'DeepSeek Harness web UI behind nginx on port 80. DSH authenticates with its own process token and the usage output carries the tokenized launch URL.',
    image: APP_IMAGE,
    port: 80,
    defaults: { cpus: 2, memory: 4, disk: 40 },
    website: 'https://deepseek-harness.ai',
    documentation: 'https://github.com/deepseek-ai/deepseek-harness',
    script: `apt-get update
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
ExecStart=/usr/bin/dsh --profile web --no-open --host 127.0.0.1 --port 3080 --trusted-host $CJ_HOSTNAME --public-url https://$CJ_HOSTNAME/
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
  location / {
    proxy_pass http://127.0.0.1:3080;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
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
  LAUNCH_URL=$(journalctl -u cj-dsh --no-pager -o cat 2>/dev/null | sed -E 's/\\x1b\\[[0-9;]*[A-Za-z]//g' | grep -F 'dsh web:' | tail -n 1 | grep -oE 'https?://[^ ]+' || true)
  if [ -n "$LAUNCH_URL" ]; then break; fi
  sleep 2
done
cat > "$USAGE_FILE" <<EOF
URL: https://$CJ_HOSTNAME/
DSH launch URL (contains the one-time process token): $LAUNCH_URL
Open the DSH launch URL to sign in. DSH authenticates with its process token; nginx forwards directly to DSH with no HTTP basic auth.
The token changes when DSH restarts. If this URL stopped working: journalctl -u cj-dsh -n 200 --no-pager | grep 'dsh web:'
EOF`,
  },
  {
    id: 'wordpress',
    name: 'WordPress',
    category: 'CMS',
    description: 'WordPress with nginx, PHP-FPM and MariaDB. Installs the site and a generated admin account.',
    image: APP_IMAGE,
    port: 80,
    defaults: { cpus: 2, memory: 4, disk: 40 },
    website: 'https://wordpress.org',
    documentation: 'https://wordpress.org/documentation/',
    script: `apt-get update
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
wp core install --url="https://$CJ_HOSTNAME" --title="WordPress on $CJ_HOSTNAME" --admin_user=admin --admin_password="$ADMIN_PASS" --admin_email="admin@$CJ_HOSTNAME" --skip-email --allow-root
chown -R www-data:www-data /var/www/wordpress
PHP_VERSION=$(php -r 'echo PHP_MAJOR_VERSION.".".PHP_MINOR_VERSION;')
PHP_SOCK="/run/php/php$PHP_VERSION-fpm.sock"
cat > /etc/nginx/sites-available/cj-wordpress <<'NGINX'
server {
  listen 80 default_server;
  listen [::]:80 default_server;
  server_name _;
  root /var/www/wordpress;
  index index.php index.html;
  client_max_body_size 64m;
  location / { try_files $uri $uri/ /index.php?$args; }
  location ~ /\\.php$ {
    include snippets/fastcgi-php.conf;
    fastcgi_pass unix:__PHP_SOCK__;
  }
}
NGINX
sed -i "s|__PHP_SOCK__|$PHP_SOCK|" /etc/nginx/sites-available/cj-wordpress
rm -f /etc/nginx/sites-enabled/default
ln -sf /etc/nginx/sites-available/cj-wordpress /etc/nginx/sites-enabled/cj-wordpress
nginx -t
systemctl enable --now nginx "php$PHP_VERSION-fpm"
systemctl reload nginx
cat > "$USAGE_FILE" <<EOF
URL: https://$CJ_HOSTNAME/
Admin URL: https://$CJ_HOSTNAME/wp-admin/
Username: admin
Password: $ADMIN_PASS
Database: wordpress
Database user: wordpress
Database password: $DB_PASS
EOF`,
  },
  {
    id: 'codx-junior',
    name: 'codx-junior',
    category: 'AI',
    description: 'The codx-junior workspace from the published codxjuniorai/codx-junior image, served on port 80.',
    image: APP_IMAGE,
    port: 80,
    defaults: { cpus: 2, memory: 4, disk: 60 },
    website: 'https://codx-junior.ai',
    documentation: 'https://github.com/codx-junior/codx-junior',
    script: `apt-get update
apt-get install -y docker.io curl ca-certificates openssl
systemctl enable --now docker
for _ in $(seq 1 60); do
  if docker info >/dev/null 2>&1; then break; fi
  sleep 1
done
mkdir -p /etc/codx-junior /opt/codx-junior/projects
ADMIN_PASS=$(openssl rand -hex 12)
cat > /etc/codx-junior/settings.env <<EOF
CODX_JUNIOR_WEB_PORT=80
CODX_JUNIOR_PUBLIC_URL=https://$CJ_HOSTNAME
CODX_JUNIOR_ADMIN_USER=admin
CODX_JUNIOR_ADMIN_PASSWORD=$ADMIN_PASS
CODX_JUNIOR_ADMIN_EMAIL=admin@$CJ_HOSTNAME
CODX_JUNIOR_PROJECTS_PATH=/opt/codx-junior/projects
CODX_JUNIOR_IMAGE=codxjuniorai/codx-junior:latest
EOF
chmod 600 /etc/codx-junior/settings.env
curl -fsSL https://raw.githubusercontent.com/codx-junior/codx-junior/main/install.sh -o /usr/local/sbin/codx-junior-install.sh
chmod 755 /usr/local/sbin/codx-junior-install.sh
bash /usr/local/sbin/codx-junior-install.sh --env-file /etc/codx-junior/settings.env --ref main --non-interactive --no-ai --tls none
cat > "$USAGE_FILE" <<EOF
URL: https://$CJ_HOSTNAME/
Username: admin
Password: $ADMIN_PASS
EOF`,
  },
  {
    id: 'nextcloud',
    name: 'Nextcloud',
    category: 'Files',
    description: 'Nextcloud with MariaDB in the official containers. Creates the admin account and trusts the server hostname.',
    image: APP_IMAGE,
    port: 80,
    defaults: { cpus: 2, memory: 4, disk: 60 },
    website: 'https://nextcloud.com',
    documentation: 'https://docs.nextcloud.com/',
    script: `${DOCKER_SETUP}
DB_ROOT_PASS=$(openssl rand -hex 16)
DB_PASS=$(openssl rand -hex 16)
ADMIN_PASS=$(openssl rand -hex 12)
docker network inspect cj-nextcloud >/dev/null 2>&1 || docker network create cj-nextcloud
docker rm -f cj-nextcloud-db cj-nextcloud >/dev/null 2>&1 || true
docker run -d --name cj-nextcloud-db --restart unless-stopped --network cj-nextcloud -e MARIADB_ROOT_PASSWORD="$DB_ROOT_PASS" -e MARIADB_DATABASE=nextcloud -e MARIADB_USER=nextcloud -e MARIADB_PASSWORD="$DB_PASS" -v cj-nextcloud-db:/var/lib/mysql mariadb:11
for _ in $(seq 1 90); do
  if docker exec cj-nextcloud-db mariadb-admin ping -h 127.0.0.1 -u root -p"$DB_ROOT_PASS" --silent >/dev/null 2>&1; then break; fi
  sleep 2
done
docker run -d --name cj-nextcloud --restart unless-stopped --network cj-nextcloud -p 80:80 -e NEXTCLOUD_ADMIN_USER=admin -e NEXTCLOUD_ADMIN_PASSWORD="$ADMIN_PASS" -e NEXTCLOUD_TRUSTED_DOMAINS="$CJ_HOSTNAME" -e NEXTCLOUD_TRUSTED_PROXIES=10.201.0.1 -e MYSQL_HOST=cj-nextcloud-db -e MYSQL_DATABASE=nextcloud -e MYSQL_USER=nextcloud -e MYSQL_PASSWORD="$DB_PASS" -e OVERWRITECLIURL="https://$CJ_HOSTNAME" -e OVERWRITEPROTOCOL=https -v cj-nextcloud-data:/var/www/html nextcloud:latest
for _ in $(seq 1 120); do
  if curl -fsS http://127.0.0.1/status.php >/dev/null 2>&1; then break; fi
  sleep 2
done
cat > "$USAGE_FILE" <<EOF
URL: https://$CJ_HOSTNAME/
Username: admin
Password: $ADMIN_PASS
Database: nextcloud
Database user: nextcloud
Database password: $DB_PASS
EOF`,
  },
  {
    id: 'ghost',
    name: 'Ghost',
    category: 'CMS',
    description: 'Ghost publishing platform with MariaDB. Open the URL to create the owner account.',
    image: APP_IMAGE,
    port: 80,
    defaults: { cpus: 1, memory: 2, disk: 30 },
    website: 'https://ghost.org',
    documentation: 'https://ghost.org/docs/',
    script: `${DOCKER_SETUP}
DB_ROOT_PASS=$(openssl rand -hex 16)
DB_PASS=$(openssl rand -hex 16)
docker network inspect cj-ghost >/dev/null 2>&1 || docker network create cj-ghost
docker rm -f cj-ghost-db cj-ghost >/dev/null 2>&1 || true
docker run -d --name cj-ghost-db --restart unless-stopped --network cj-ghost -e MARIADB_ROOT_PASSWORD="$DB_ROOT_PASS" -e MARIADB_DATABASE=ghost -e MARIADB_USER=ghost -e MARIADB_PASSWORD="$DB_PASS" -v cj-ghost-db:/var/lib/mysql mariadb:11
for _ in $(seq 1 90); do
  if docker exec cj-ghost-db mariadb-admin ping -h 127.0.0.1 -u root -p"$DB_ROOT_PASS" --silent >/dev/null 2>&1; then break; fi
  sleep 2
done
docker run -d --name cj-ghost --restart unless-stopped --network cj-ghost -p 80:2368 -e url="https://$CJ_HOSTNAME" -e database__client=mysql -e database__connection__host=cj-ghost-db -e database__connection__user=ghost -e database__connection__password="$DB_PASS" -e database__connection__database=ghost -v cj-ghost-content:/var/lib/ghost/content ghost:5
for _ in $(seq 1 120); do
  if curl -fsS http://127.0.0.1/ >/dev/null 2>&1; then break; fi
  sleep 2
done
cat > "$USAGE_FILE" <<EOF
URL: https://$CJ_HOSTNAME/
Owner account: open the URL and create the Ghost owner account on first visit.
Admin URL: https://$CJ_HOSTNAME/ghost/
Database: ghost
Database user: ghost
Database password: $DB_PASS
EOF`,
  },
  {
    id: 'gitea',
    name: 'Gitea',
    category: 'Dev',
    description: 'Gitea Git hosting with SQLite. Creates an admin user and leaves the install lock enabled.',
    image: APP_IMAGE,
    port: 80,
    defaults: { cpus: 1, memory: 2, disk: 30 },
    website: 'https://gitea.com',
    documentation: 'https://docs.gitea.com/',
    script: `${DOCKER_SETUP}
ADMIN_PASS=$(openssl rand -hex 12)
docker rm -f cj-gitea >/dev/null 2>&1 || true
docker run -d --name cj-gitea --restart unless-stopped -p 80:3000 -v cj-gitea-data:/data -e GITEA__database__DB_TYPE=sqlite3 -e GITEA__security__INSTALL_LOCK=true -e GITEA__server__DOMAIN="$CJ_HOSTNAME" -e GITEA__server__ROOT_URL="https://$CJ_HOSTNAME/" -e GITEA__server__HTTP_PORT=3000 -e GITEA__server__SSH_DOMAIN="$CJ_HOSTNAME" gitea/gitea:latest
for _ in $(seq 1 90); do
  if curl -fsS http://127.0.0.1/api/v1/version >/dev/null 2>&1; then break; fi
  sleep 2
done
docker exec -u git cj-gitea gitea admin user create --username admin --password "$ADMIN_PASS" --email "admin@$CJ_HOSTNAME" --admin --must-change-password=false || true
cat > "$USAGE_FILE" <<EOF
URL: https://$CJ_HOSTNAME/
Username: admin
Password: $ADMIN_PASS
EOF`,
  },
  {
    id: 'gitlab',
    name: 'GitLab CE',
    category: 'Dev',
    description: 'GitLab Community Edition. Needs a large server (see the recommended size); sets the root password and external URL.',
    image: APP_IMAGE,
    port: 80,
    defaults: { cpus: 4, memory: 8, disk: 100 },
    website: 'https://about.gitlab.com',
    documentation: 'https://docs.gitlab.com/ee/install/docker.html',
    script: `${DOCKER_SETUP}
ROOT_PASS=$(openssl rand -hex 12)
docker rm -f cj-gitlab >/dev/null 2>&1 || true
docker run -d --name cj-gitlab --restart unless-stopped -p 80:80 -e GITLAB_ROOT_PASSWORD="$ROOT_PASS" -e GITLAB_ROOT_EMAIL="admin@$CJ_HOSTNAME" -e GITLAB_OMNIBUS_CONFIG="external_url 'https://$CJ_HOSTNAME'; nginx['listen_port'] = 80; nginx['listen_https'] = false;" --shm-size 256m -v cj-gitlab-config:/etc/gitlab -v cj-gitlab-logs:/var/log/gitlab -v cj-gitlab-data:/var/opt/gitlab gitlab/gitlab-ce:latest
for _ in $(seq 1 240); do
  if curl -fsS http://127.0.0.1/users/sign_in >/dev/null 2>&1; then break; fi
  sleep 5
done
cat > "$USAGE_FILE" <<EOF
URL: https://$CJ_HOSTNAME/
Username: root
Password: $ROOT_PASS
Note: GitLab CE needs several minutes to finish its first start; usage is ready when the page answers.
EOF`,
  },
  {
    id: 'grafana',
    name: 'Grafana',
    category: 'Monitoring',
    description: 'Grafana OSS with its data volume. Creates the admin account.',
    image: APP_IMAGE,
    port: 80,
    defaults: { cpus: 1, memory: 2, disk: 30 },
    website: 'https://grafana.com',
    documentation: 'https://grafana.com/docs/',
    script: `${DOCKER_SETUP}
ADMIN_PASS=$(openssl rand -hex 12)
docker rm -f cj-grafana >/dev/null 2>&1 || true
docker run -d --name cj-grafana --restart unless-stopped -p 80:3000 -e GF_SECURITY_ADMIN_USER=admin -e GF_SECURITY_ADMIN_PASSWORD="$ADMIN_PASS" -e GF_SERVER_ROOT_URL="https://$CJ_HOSTNAME/" -v cj-grafana-data:/var/lib/grafana grafana/grafana-oss:latest
for _ in $(seq 1 90); do
  if curl -fsS http://127.0.0.1/api/health >/dev/null 2>&1; then break; fi
  sleep 2
done
cat > "$USAGE_FILE" <<EOF
URL: https://$CJ_HOSTNAME/
Username: admin
Password: $ADMIN_PASS
EOF`,
  },
  {
    id: 'prometheus',
    name: 'Prometheus',
    category: 'Monitoring',
    description: 'Prometheus server with a self-scrape configuration and a persistent TSDB volume.',
    image: APP_IMAGE,
    port: 80,
    defaults: { cpus: 2, memory: 4, disk: 40 },
    website: 'https://prometheus.io',
    documentation: 'https://prometheus.io/docs/',
    script: `${DOCKER_SETUP}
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
EOF`,
  },
  {
    id: 'portainer',
    name: 'Portainer',
    category: 'Containers',
    description: 'Portainer CE for managing the server Docker daemon. Open it to create the first admin.',
    image: APP_IMAGE,
    port: 80,
    defaults: { cpus: 1, memory: 2, disk: 30 },
    website: 'https://www.portainer.io',
    documentation: 'https://docs.portainer.io',
    script: `${DOCKER_SETUP}
docker rm -f cj-portainer >/dev/null 2>&1 || true
docker run -d --name cj-portainer --restart unless-stopped -p 80:9000 -v /var/run/docker.sock:/var/run/docker.sock -v cj-portainer-data:/data portainer/portainer-ce:latest
for _ in $(seq 1 90); do
  if curl -fsS http://127.0.0.1/ >/dev/null 2>&1; then break; fi
  sleep 2
done
cat > "$USAGE_FILE" <<EOF
URL: https://$CJ_HOSTNAME/
Admin account: open the URL and create the Portainer admin on first visit.
EOF`,
  },
  {
    id: 'n8n',
    name: 'n8n',
    category: 'Automation',
    description: 'n8n workflow automation with persistent data. Creates the owner account in the browser on first visit.',
    image: APP_IMAGE,
    port: 80,
    defaults: { cpus: 2, memory: 4, disk: 40 },
    website: 'https://n8n.io',
    documentation: 'https://docs.n8n.io/',
    script: `${DOCKER_SETUP}
docker rm -f cj-n8n >/dev/null 2>&1 || true
docker run -d --name cj-n8n --restart unless-stopped -p 80:5678 -e N8N_HOST="$CJ_HOSTNAME" -e N8N_PROTOCOL=https -e WEBHOOK_URL="https://$CJ_HOSTNAME/" -e GENERIC_TIMEZONE=UTC -v cj-n8n-data:/home/node/.n8n n8nio/n8n:latest
for _ in $(seq 1 120); do
  if curl -fsS http://127.0.0.1/healthz >/dev/null 2>&1; then break; fi
  sleep 2
done
cat > "$USAGE_FILE" <<EOF
URL: https://$CJ_HOSTNAME/
Owner account: open the URL and create the n8n owner account on first visit.
EOF`,
  },
  {
    id: 'uptime-kuma',
    name: 'Uptime Kuma',
    category: 'Monitoring',
    description: 'Uptime Kuma self-hosted monitoring. Persists its SQLite data and asks for the admin on first visit.',
    image: APP_IMAGE,
    port: 80,
    defaults: { cpus: 1, memory: 2, disk: 20 },
    website: 'https://uptime.kuma.pet',
    documentation: 'https://github.com/louislam/uptime-kuma/wiki',
    script: `${DOCKER_SETUP}
docker rm -f cj-uptime-kuma >/dev/null 2>&1 || true
docker run -d --name cj-uptime-kuma --restart unless-stopped -p 80:3001 -v cj-uptime-kuma-data:/app/data louislam/uptime-kuma:1
for _ in $(seq 1 90); do
  if curl -fsS http://127.0.0.1/ >/dev/null 2>&1; then break; fi
  sleep 2
done
cat > "$USAGE_FILE" <<EOF
URL: https://$CJ_HOSTNAME/
Admin account: open the URL and create the admin on first visit.
EOF`,
  },
  {
    id: 'code-server',
    name: 'code-server',
    category: 'Dev',
    description: 'VS Code in the browser (code-server) with a generated password and a project volume.',
    image: APP_IMAGE,
    port: 80,
    defaults: { cpus: 2, memory: 4, disk: 40 },
    website: 'https://coder.com',
    documentation: 'https://coder.com/docs/code-server',
    script: `${DOCKER_SETUP}
ADMIN_PASS=$(openssl rand -hex 12)
docker rm -f cj-code-server >/dev/null 2>&1 || true
docker run -d --name cj-code-server --restart unless-stopped -p 80:8080 -e PASSWORD="$ADMIN_PASS" -v cj-code-server-data:/home/coder/project codercom/code-server:latest
for _ in $(seq 1 120); do
  if curl -fsS http://127.0.0.1/healthz >/dev/null 2>&1; then break; fi
  sleep 2
done
cat > "$USAGE_FILE" <<EOF
URL: https://$CJ_HOSTNAME/
Password: $ADMIN_PASS
EOF`,
  },
  {
    id: 'jupyter',
    name: 'Jupyter',
    category: 'AI',
    description: 'JupyterLab (base notebook) with a generated access token and a work volume.',
    image: APP_IMAGE,
    port: 80,
    defaults: { cpus: 2, memory: 4, disk: 40 },
    website: 'https://jupyter.org',
    documentation: 'https://jupyter-docker-stacks.readthedocs.io/',
    script: `${DOCKER_SETUP}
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
EOF`,
  },
  {
    id: 'static-website',
    name: 'Static website',
    category: 'Website',
    description: 'nginx serving a generated static page from /var/www/html on port 80.',
    image: APP_IMAGE,
    port: 80,
    defaults: { cpus: 1, memory: 1, disk: 20 },
    website: 'https://nginx.org',
    documentation: 'https://nginx.org/en/docs/',
    script: `apt-get update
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
EOF`,
  },
  {
    id: 'nodejs-website',
    name: 'Node.js website',
    category: 'Website',
    description: 'Node.js 24 application behind nginx, with a systemd service and an easy-to-replace app directory.',
    image: APP_IMAGE,
    port: 80,
    defaults: { cpus: 1, memory: 2, disk: 20 },
    website: 'https://nodejs.org',
    documentation: 'https://nodejs.org/docs/latest/api/',
    script: `apt-get update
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
EOF`,
  },
  {
    id: 'python-website',
    name: 'Python website',
    category: 'Website',
    description: 'Flask application served by Gunicorn on port 80, managed by systemd.',
    image: APP_IMAGE,
    port: 80,
    defaults: { cpus: 1, memory: 2, disk: 20 },
    website: 'https://flask.palletsprojects.com',
    documentation: 'https://flask.palletsprojects.com/en/stable/',
    script: `apt-get update
apt-get install -y python3-flask gunicorn curl
APP_DIR=/opt/cj-python-site
mkdir -p "$APP_DIR"
cat > "$APP_DIR/app.py" <<'PY'
import os
from flask import Flask

app = Flask(__name__)
hostname = os.environ.get("CJ_HOSTNAME", "localhost")

@app.get("/")
def index():
    return (
        "<!doctype html><html><head><meta charset='utf-8'><title>" + hostname + "</title></head>"
        "<body style='font-family:system-ui,sans-serif;max-width:760px;margin:4rem auto;padding:0 1rem'>"
        "<h1>It works</h1><p>Python website on <strong>" + hostname + "</strong>.</p>"
        "<p>Edit <code>/opt/cj-python-site/app.py</code> and restart <code>cj-python-site</code>.</p></body></html>"
    )
PY
cat > /etc/systemd/system/cj-python-site.service <<UNIT
[Unit]
Description=cj-python-site
After=network-online.target
Wants=network-online.target

[Service]
WorkingDirectory=$APP_DIR
Environment=CJ_HOSTNAME=$CJ_HOSTNAME
ExecStart=/usr/bin/gunicorn --bind 0.0.0.0:80 --workers 2 app:app
Restart=always

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable --now cj-python-site
for _ in $(seq 1 60); do
  if curl -fsS http://127.0.0.1/ >/dev/null 2>&1; then break; fi
  sleep 1
done
cat > "$USAGE_FILE" <<EOF
URL: https://$CJ_HOSTNAME/
Application directory: /opt/cj-python-site
Service: cj-python-site
EOF`,
  },
  {
    id: 'docker',
    name: 'Docker host',
    category: 'Containers',
    description: 'Docker Engine installed and enabled. No web front door; use the server SSH access to run containers.',
    image: APP_IMAGE,
    port: null,
    defaults: { cpus: 1, memory: 2, disk: 30 },
    website: 'https://docs.docker.com',
    documentation: 'https://docs.docker.com/engine/install/ubuntu/',
    script: `${DOCKER_SETUP}
VERSION=$(docker version --format '{{.Server.Version}}' 2>/dev/null || echo unknown)
cat > "$USAGE_FILE" <<EOF
Docker: installed and enabled
Docker server version: $VERSION
SSH: use the server SSH access and run: docker run --rm -p 80:80 nginx
EOF`,
  },
  {
    id: 'postgresql',
    name: 'PostgreSQL',
    category: 'Database',
    description: 'PostgreSQL with a generated superuser password and an app database. Listens on the VM loopback only.',
    image: APP_IMAGE,
    port: null,
    defaults: { cpus: 1, memory: 2, disk: 30 },
    website: 'https://www.postgresql.org',
    documentation: 'https://www.postgresql.org/docs/',
    script: `apt-get update
apt-get install -y postgresql openssl
systemctl enable --now postgresql
DB_PASS=$(openssl rand -hex 16)
runuser -u postgres -- psql <<SQL
ALTER USER postgres WITH PASSWORD '$DB_PASS';
CREATE DATABASE app;
SQL
cat > "$USAGE_FILE" <<EOF
Host: 127.0.0.1 (inside the VM; use an SSH tunnel from outside)
Port: 5432
Database: app
Username: postgres
Password: $DB_PASS
Connection string: postgresql://postgres:$DB_PASS@127.0.0.1:5432/app
EOF`,
  },
  {
    id: 'redis',
    name: 'Redis',
    category: 'Database',
    description: 'Redis with a generated requirepass, bound to loopback only.',
    image: APP_IMAGE,
    port: null,
    defaults: { cpus: 1, memory: 1, disk: 20 },
    website: 'https://redis.io',
    documentation: 'https://redis.io/docs/latest/',
    script: `apt-get update
apt-get install -y redis-server openssl
systemctl enable --now redis-server
REDIS_PASS=$(openssl rand -hex 16)
sed -i -E "s|^# requirepass .*|requirepass $REDIS_PASS|" /etc/redis/redis.conf
if ! grep -q "^requirepass " /etc/redis/redis.conf; then
  echo "requirepass $REDIS_PASS" >> /etc/redis/redis.conf
fi
systemctl restart redis-server
cat > "$USAGE_FILE" <<EOF
Host: 127.0.0.1 (inside the VM; use an SSH tunnel from outside)
Port: 6379
Password: $REDIS_PASS
Command: redis-cli -h 127.0.0.1 -a '$REDIS_PASS'
EOF`,
  },
]

export const APP_LIST = APPS
export const APP_COUNT = APPS.length

function slugify(value) {
  return String(value || '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

function rowToApp(row) {
  if (!row) return null
  return {
    id: row.id,
    name: row.name,
    category: row.category,
    description: row.description || '',
    image: row.image_name,
    port: row.port === null || row.port === undefined ? null : Number(row.port),
    defaults: { cpus: row.cpus, memory: row.memory, disk: row.disk },
    website: row.website || '',
    documentation: row.documentation || '',
    script: row.script || '',
    builtin: Boolean(row.builtin),
    created: row.created,
    updated: row.updated,
    deleted_at: row.deleted_at || null,
    deleted: Boolean(row.deleted_at),
  }
}

export function appJson(app) {
  return {
    id: app.id,
    name: app.name,
    category: app.category,
    description: app.description,
    image: { name: app.image },
    image_name: app.image,
    port: app.port ?? null,
    ports: app.port ? [app.port] : [],
    defaults: { ...app.defaults },
    recommended: { ...app.defaults },
    website: app.website || null,
    documentation: app.documentation || null,
    builtin: Boolean(app.builtin),
    created: app.created || null,
    updated: app.updated || null,
    deleted: Boolean(app.deleted),
  }
}

// Admin detail projection: the installer script is what the editor loads. The
// public list deliberately omits it so every server response stays small.
export function appDetailJson(app) {
  return { ...appJson(app), script: app.script || '' }
}

export function listApps({ includeDeleted = false } = {}) {
  const rows = db
    .prepare(`select * from apps ${includeDeleted ? '' : 'where deleted_at is null'} order by rowid`)
    .all()
  return rows.map(rowToApp)
}

// Find by id, exact name, or a name slug. Deleted apps are still found by
// default: servers, seed rewrites and deployment history must keep resolving
// them after an operator removes the app from the catalog.
export function findApp(value, { includeDeleted = true } = {}) {
  if (value === undefined || value === null || value === '') return null
  const text = String(value).trim().toLowerCase()
  const rows = db
    .prepare('select * from apps')
    .all()
    .filter((row) => includeDeleted || !row.deleted_at)
  const row =
    rows.find((item) => item.id.toLowerCase() === text) ||
    rows.find((item) => item.name.toLowerCase() === text) ||
    rows.find((item) => slugify(item.name) === text) ||
    null
  return rowToApp(row)
}

export function findActiveApp(value) {
  return findApp(value, { includeDeleted: false })
}

export function appIdExists(id) {
  return Boolean(db.prepare('select 1 from apps where lower(id) = lower(?)').get(String(id || '')))
}

export function appNameConflict(name, excludeId = null) {
  const rows = db
    .prepare('select id from apps where lower(name) = lower(?) and deleted_at is null')
    .all(String(name || ''))
  return rows.some((row) => String(row.id) !== String(excludeId))
}

export function appUsage(id) {
  return (
    db
      .prepare('select count(*) as n from servers where app_id = ? and deleted_at is null')
      .get(String(id))?.n || 0
  )
}

export function createApp({
  id,
  name,
  category = 'Custom',
  description = '',
  image,
  port = null,
  defaults = {},
  website = '',
  documentation = '',
  script = '',
  builtin = false,
}) {
  const at = now()
  db.prepare(
    `insert into apps
       (id, name, category, description, image_name, port, cpus, memory, disk, website, documentation, script, builtin, created, updated)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    String(id),
    String(name),
    String(category || 'Custom'),
    String(description || ''),
    String(image),
    port === null || port === undefined || port === '' ? null : Number(port),
    Number(defaults.cpus),
    Number(defaults.memory),
    Number(defaults.disk),
    String(website || ''),
    String(documentation || ''),
    String(script || ''),
    builtin ? 1 : 0,
    at,
    at
  )
  return findApp(id, { includeDeleted: true })
}

export function updateApp(
  id,
  {
    name,
    category = 'Custom',
    description = '',
    image,
    port = null,
    defaults = {},
    website = '',
    documentation = '',
    script = '',
  }
) {
  const at = now()
  const info = db
    .prepare(
      `update apps
          set name = ?, category = ?, description = ?, image_name = ?, port = ?, cpus = ?, memory = ?, disk = ?,
              website = ?, documentation = ?, script = ?, updated = ?
        where id = ? and deleted_at is null`
    )
    .run(
      String(name),
      String(category || 'Custom'),
      String(description || ''),
      String(image),
      port === null || port === undefined || port === '' ? null : Number(port),
      Number(defaults.cpus),
      Number(defaults.memory),
      Number(defaults.disk),
      String(website || ''),
      String(documentation || ''),
      String(script || ''),
      at,
      String(id)
    )
  if (!info.changes) return null
  return findApp(id, { includeDeleted: true })
}

export function deleteApp(id) {
  const at = now()
  const info = db
    .prepare('update apps set deleted_at = ?, updated = ? where id = ? and deleted_at is null')
    .run(at, at, String(id))
  if (!info.changes) return null
  return findApp(id, { includeDeleted: true })
}

export function installScript(app, server = {}) {
  return shellScript(app, server, app.script)
}

// The entries appended to the NoCloud vendor-data. Keeping this as data (not a
// rendered YAML string) lets the seed writer stay the only YAML emitter.
export function appCloudInit(app, server = {}) {
  const script = installScript(app, server)
  return {
    file: {
      path: '/usr/local/sbin/cj-app-install',
      permissions: '0755',
      encoding: 'b64',
      content: Buffer.from(script).toString('base64'),
    },
    run: ['/usr/local/sbin/cj-app-install'],
    script,
  }
}

// Seed the code-defined built-ins exactly once per database. Afterwards the
// apps table is operator-owned: edits, additions and deletes must survive
// restarts and code reloads. The marker lives in the existing meta table.
function seedBuiltinApps() {
  const seeded = db.prepare("select value from meta where key = 'apps_seeded'").get()
  if (seeded) return
  const insert = db.prepare(
    `insert or ignore into apps
       (id, name, category, description, image_name, port, cpus, memory, disk, website, documentation, script, builtin, created, updated)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
  )
  const at = now()
  for (const app of APPS) {
    insert.run(
      app.id,
      app.name,
      app.category,
      app.description,
      app.image,
      app.port,
      app.defaults.cpus,
      app.defaults.memory,
      app.defaults.disk,
      app.website || '',
      app.documentation || '',
      app.script,
      at,
      at
    )
  }
  db.prepare("insert or replace into meta (key, value) values ('apps_seeded', '1')").run()
}

seedBuiltinApps()
