apt-get update
apt-get install -y docker.io curl ca-certificates openssl
systemctl enable --now docker
for _ in $(seq 1 60); do
  if docker info >/dev/null 2>&1; then break; fi
  sleep 1
done
docker network create cj-odoo >/dev/null 2>&1 || true
DB_PASS=$(openssl rand -hex 16)
ADMIN_PASS=$(openssl rand -hex 12)
mkdir -p /opt/cj-odoo
cat > /opt/cj-odoo/odoo.conf <<EOF
[options]
addons_path = /mnt/extra-addons
data_dir = /var/lib/odoo
admin_passwd = $ADMIN_PASS
db_name = odoo
dbfilter = ^odoo$
proxy_mode = True
EOF
chmod 0644 /opt/cj-odoo/odoo.conf
docker rm -f cj-odoo-db cj-odoo >/dev/null 2>&1 || true
docker run -d --name cj-odoo-db --network cj-odoo --restart unless-stopped \
  -e POSTGRES_USER=odoo \
  -e POSTGRES_PASSWORD="$DB_PASS" \
  -e POSTGRES_DB=postgres \
  -v cj-odoo-db:/var/lib/postgresql/data \
  postgres:16-alpine
ready=0
for _ in $(seq 1 60); do
  if docker exec cj-odoo-db pg_isready -U odoo >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 2
done
if [ "$ready" -ne 1 ]; then echo "the Odoo database did not become ready" >&2; exit 1; fi
docker run --rm --network cj-odoo \
  -v cj-odoo-data:/var/lib/odoo \
  -v /opt/cj-odoo/odoo.conf:/etc/odoo/odoo.conf:ro \
  -e HOST=cj-odoo-db \
  -e USER=odoo \
  -e PASSWORD="$DB_PASS" \
  odoo:18.0 odoo -d odoo -i base --without-demo=all --stop-after-init
docker run -d --name cj-odoo --network cj-odoo --restart unless-stopped \
  -p 80:8069 \
  -v cj-odoo-data:/var/lib/odoo \
  -v /opt/cj-odoo/odoo.conf:/etc/odoo/odoo.conf:ro \
  -e HOST=cj-odoo-db \
  -e USER=odoo \
  -e PASSWORD="$DB_PASS" \
  odoo:18.0 odoo -d odoo
ready=0
for _ in $(seq 1 120); do
  code=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1/web/login || true)
  if [ "$code" != "000" ] && [ "$code" != "502" ] && [ "$code" != "503" ]; then
    ready=1
    break
  fi
  sleep 2
done
if [ "$ready" -ne 1 ]; then echo "the Odoo app did not start" >&2; exit 1; fi
ADMIN_SET=0
if docker exec -i cj-odoo odoo shell -d odoo \
  --db_host=cj-odoo-db --db_user=odoo --db_password="$DB_PASS" --no-http <<PY
env['res.users'].browse(2).write({'password': '$ADMIN_PASS'})
env['ir.config_parameter'].sudo().set_param('web.base.url', 'https://$CJ_HOSTNAME')
env['ir.config_parameter'].sudo().set_param('web.base.url.freeze', 'True')
env.cr.commit()
PY
then
  ADMIN_SET=1
fi
if [ "$ADMIN_SET" -eq 1 ]; then
  cat > "$USAGE_FILE" <<EOF
URL: https://$CJ_HOSTNAME/
Admin username: admin
Admin password: $ADMIN_PASS
Setup: open the URL and use the Apps menu to enable CRM, Sales, Invoicing, Accounting or Inventory.
Database password: $DB_PASS
EOF
else
  cat > "$USAGE_FILE" <<EOF
URL: https://$CJ_HOSTNAME/
Admin username: admin
Admin password: admin (temporary default; change it immediately in Settings -> Users)
Setup: open the URL and use the Apps menu to enable CRM, Sales, Invoicing, Accounting or Inventory.
Database password: $DB_PASS
EOF
fi
