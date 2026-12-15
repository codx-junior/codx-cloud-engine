apt-get update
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
EOF
