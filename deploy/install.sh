#!/usr/bin/env bash
# Install codx-cloud-engine on this host: QEMU, base images, systemd service and
# the Traefik route file. Idempotent: safe to run again after an update.
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$DIR"

if [[ "$(id -u)" -ne 0 ]]; then
  echo "install.sh must run as root (it installs packages and a systemd unit)" >&2
  exit 1
fi

if ! command -v node >/dev/null 2>&1; then
  echo "Node.js >= 24 is required (node not found in PATH)" >&2
  exit 1
fi
if ! node -e "const [a,b]=process.versions.node.split('.').map(Number); process.exit(a>=24 ? 0 : 1)"; then
  echo "Node.js >= 24 is required (found $(node --version))" >&2
  exit 1
fi
if ! command -v npm >/dev/null 2>&1; then
  echo "npm is required to install the console dependencies" >&2
  exit 1
fi
if [[ ! -f package-lock.json ]]; then
  echo "package-lock.json is missing; install from a clean release checkout" >&2
  exit 1
fi

echo "==> packages"
if ! command -v qemu-system-x86_64 >/dev/null || ! command -v qemu-img >/dev/null || ! command -v git >/dev/null; then
  DEBIAN_FRONTEND=noninteractive apt-get update -qq
  DEBIAN_FRONTEND=noninteractive apt-get install -y qemu-system-x86 qemu-utils cloud-image-utils genisoimage openssl ca-certificates curl git
fi

download_verified() {
  local url="$1" manifest="$2" file="$3" algorithm="$4"
  local temporary="${file}.tmp" sums expected actual
  sums="$(curl -fsSL --retry 3 "$manifest")" || { echo "could not fetch checksum manifest: $manifest" >&2; return 1; }
  expected="$(printf '%s\n' "$sums" | awk -v f="$(basename "$file")" '{name=$2; sub(/^\*/,"",name)} name==f {print $1; exit}')"
  if [[ -z "$expected" ]]; then
    echo "no checksum for $(basename "$file") in $manifest" >&2
    return 1
  fi
  curl -fL --retry 3 -o "$temporary" "$url"
  actual="$("$algorithm" "$temporary" | awk '{print $1}')"
  if [[ "$actual" != "$expected" ]]; then
    echo "checksum mismatch for $(basename "$file"): expected $expected, got $actual" >&2
    rm -f "$temporary"
    return 1
  fi
  mv "$temporary" "$file"
}

echo "==> base images"
mkdir -p var/images
if [[ ! -s var/images/ubuntu-24.04-minimal-cloudimg-amd64.img ]]; then
  download_verified \
    https://cloud-images.ubuntu.com/minimal/releases/noble/release/ubuntu-24.04-minimal-cloudimg-amd64.img \
    https://cloud-images.ubuntu.com/minimal/releases/noble/release/SHA256SUMS \
    var/images/ubuntu-24.04-minimal-cloudimg-amd64.img \
    sha256sum
fi
if [[ ! -s var/images/debian-12-genericcloud-amd64.qcow2 ]]; then
  download_verified \
    https://cloud.debian.org/images/cloud/bookworm/latest/debian-12-genericcloud-amd64.qcow2 \
    https://cloud.debian.org/images/cloud/bookworm/latest/SHA512SUMS \
    var/images/debian-12-genericcloud-amd64.qcow2 \
    sha512sum
fi

echo "==> configuration"
if [[ ! -f .env ]]; then
  cp .env.example .env
  echo "Created .env from .env.example; it still needs the required hostnames and IP."
fi

ensure_secret() {
  local name="$1" bytes="$2" value
  if grep -qE "^${name}=.+" .env; then return; fi
  value="$(head -c "$bytes" /dev/urandom | base64 | tr '+/' '-_' | tr -d '=\n')"
  if grep -q "^${name}=" .env; then
    sed -i "s|^${name}=.*|${name}=${value}|" .env
  else
    printf '%s=%s\n' "$name" "$value" >> .env
  fi
}
ensure_secret CJ_ADMIN_PASSWORD 24
ensure_secret CJ_SESSION_SECRET 48
ensure_secret CJ_TRAFFIC_SALT 32
if ! grep -qE "^CJ_ADMIN_USER=.+" .env; then
  if grep -q "^CJ_ADMIN_USER=" .env; then
    sed -i "s|^CJ_ADMIN_USER=.*|CJ_ADMIN_USER=admin|" .env
  else
    printf 'CJ_ADMIN_USER=admin\n' >> .env
  fi
fi
chmod 600 .env

missing=0
for name in CJ_CLOUD_PUBLIC_IP CJ_CLOUD_EDGE_ZONE CJ_CLOUD_HOST CJ_TRAEFIK_HOST CJ_CLOUD_TRAEFIK_ROUTES; do
  if ! grep -qE "^${name}=.+" .env; then
    echo "  missing in .env: $name" >&2
    missing=1
  fi
done
if [[ "$missing" -ne 0 ]]; then
  cat >&2 <<'EOF'
Fill the required values in .env and run install.sh again. A safe layout is:
  CJ_CLOUD_EDGE_ZONE=vm.example.com
  CJ_CLOUD_HOST=cloud.example.com
  CJ_TRAEFIK_HOST=traefik.cloud.example.com
  CJ_COOKIE_DOMAIN=.cloud.example.com
  CJ_CLOUD_TRAEFIK_ROUTES=/etc/traefik/dynamic/codx-cloud-engine.yaml
Tenant hostnames must stay outside the admin cookie domain.
EOF
  exit 1
fi

echo "==> node dependencies"
if [[ ! -d node_modules ]] || [[ package-lock.json -nt node_modules/.package-lock.json ]]; then
  npm ci --omit=dev --no-audit --no-fund
fi

echo "==> GeoIP database (traffic-origin map)"
if [[ ! -s var/geoip/dbip-country-lite.mmdb ]]; then
  node scripts/geoip-update.mjs || echo "warning: country map will be empty until geoip:update runs" >&2
else
  # The updater is a no-op until the file is a month old; running it on every
  # install keeps the map current without a cron job.
  node scripts/geoip-update.mjs || echo "warning: could not refresh the GeoIP database; keeping the existing file" >&2
fi

echo "==> systemd"
NODE_BIN="$(command -v node)"
escaped_dir="${DIR//&/\\&}"
escaped_dir="${escaped_dir//|/\\|}"
escaped_node="${NODE_BIN//&/\\&}"
escaped_node="${escaped_node//|/\\|}"
unit_tmp="$(mktemp)"
sed -e "s|__INSTALL_DIR__|${escaped_dir}|g" -e "s|__NODE_BIN__|${escaped_node}|g" \
  deploy/codx-cloud-engine.service.in > "$unit_tmp"
install -m 0644 "$unit_tmp" /etc/systemd/system/codx-cloud-engine.service
rm -f "$unit_tmp"
# Older hosted installs used this unit name. Retire it before the new unit
# binds the same ports; KillMode=process keeps the VMs running.
if systemctl list-unit-files codx-junior-cloud.service --no-legend 2>/dev/null | grep -q .; then
  systemctl disable --now codx-junior-cloud.service || true
  rm -f /etc/systemd/system/codx-junior-cloud.service
fi
systemctl daemon-reload
systemctl enable codx-cloud-engine.service >/dev/null
systemctl restart codx-cloud-engine.service

# A large database can spend a while repairing state and syncing app
# repositories before it listens; allow up to a minute instead of 20 seconds.
for _ in $(seq 1 120); do
  if curl -fsS http://127.0.0.1:8788/healthz >/dev/null 2>&1; then break; fi
  sleep 0.5
done
curl -fsS http://127.0.0.1:8788/healthz >/dev/null || {
  echo "service did not become healthy; see: journalctl -u codx-cloud-engine -n 100" >&2
  exit 1
}

env_value() {
  grep -E "^$1=" .env | tail -1 | cut -d= -f2-
}
PUBLIC_HOST="$(env_value CJ_CLOUD_HOST)"
TRAEFIK_HOST="$(env_value CJ_TRAEFIK_HOST)"
TRAEFIK_URL="$(env_value CJ_TRAEFIK_DASHBOARD_URL)"
if [[ -z "$TRAEFIK_URL" ]]; then TRAEFIK_URL="https://${TRAEFIK_HOST}/dashboard/"; fi

echo
echo "codx-cloud-engine is running."
echo "  API:      https://${PUBLIC_HOST}/v1"
echo "  Admin:    https://${PUBLIC_HOST}/dashboard"
echo "  Traefik:  ${TRAEFIK_URL} (behind the admin session)"
echo "  Admin user: $(env_value CJ_ADMIN_USER 2>/dev/null || true) (first login changes the password and enrolls 2FA)"
echo "  Password: ${DIR}/.env (CJ_ADMIN_PASSWORD; mode 0600)"
echo "  Token:    ${DIR}/var/token"
echo "  Data:     ${DIR}/var"
echo "  Edge:     writes $(env_value CJ_CLOUD_TRAEFIK_ROUTES)"
echo
echo "Smoke test:  bash deploy/smoke.sh"
