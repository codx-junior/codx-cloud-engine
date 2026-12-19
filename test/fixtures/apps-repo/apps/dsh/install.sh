apt-get update
apt-get install -y nginx curl ca-certificates gnupg openssl sudo
curl -fsSL https://deb.nodesource.com/setup_24.x | bash -
apt-get install -y nodejs
npm install -g @deepseek-ai/dsh@latest
id -u dsh >/dev/null 2>&1 || useradd --system --create-home --home-dir /var/lib/dsh --shell /bin/bash dsh
install -d -o dsh -g dsh /var/lib/dsh /var/lib/dsh/.dsh
# DSH agents run shell commands as the dsh user; give that user passwordless
# sudo so they can install packages and manage services on the guest.
usermod -aG sudo dsh
cat > /etc/sudoers.d/cj-dsh <<'SUDOERS'
dsh ALL=(ALL:ALL) NOPASSWD:ALL
SUDOERS
chmod 0440 /etc/sudoers.d/cj-dsh
visudo -cf /etc/sudoers.d/cj-dsh
: "${CODX_JUNIOR_AI_URL:?CODX_JUNIOR_AI_URL is required}"
: "${CODX_JUNIOR_AI_KEY:?CODX_JUNIOR_AI_KEY is required}"
: "${CODX_JUNIOR_AI_MODEL:?CODX_JUNIOR_AI_MODEL is required}"
node - <<'NODE'
const fs = require('node:fs')
const path = require('node:path')
const home = '/var/lib/dsh/.dsh'
const url = String(process.env.CODX_JUNIOR_AI_URL || '')
const key = String(process.env.CODX_JUNIOR_AI_KEY || '')
const model = String(process.env.CODX_JUNIOR_AI_MODEL || '')
const quote = (value) => JSON.stringify(String(value))
if (!url || !key || !model) {
  console.error('CODX_JUNIOR_AI_URL, CODX_JUNIOR_AI_KEY and CODX_JUNIOR_AI_MODEL are required')
  process.exit(1)
}
// The wallet id is the gateway credential: keep it in DSH's credentials
// store, never in the provider configuration or the process environment.
fs.writeFileSync(
  path.join(home, '.credentials.yaml'),
  ['version: 1', 'refs:', `  CODX_JUNIOR_AI_KEY: ${quote(key)}`, ''].join('\n'),
  { mode: 0o600 }
)
// Register the codx-junior gateway as a pi-ai OpenAI-compatible provider and
// make its model the default for new DSH sessions.
fs.writeFileSync(
  path.join(home, 'cordis.patch.yml'),
  [
    '- insert:',
    '    - id: llm-pi-ai-codx-junior',
    "      name: '@deepseek-ai/dsh-llm-pi-ai/provider'",
    '      config:',
    '        provider: codx-junior',
    '        displayName: codx-junior AI',
    '        apiKeyEnv: CODX_JUNIOR_AI_KEY',
    '        api: openai-completions',
    `        baseURL: ${quote(url)}`,
    '        compat:',
    '          maxTokensField: max_tokens',
    '          supportsStore: false',
    '          supportsReasoningEffort: true',
    '          requiresReasoningContentOnAssistantMessages: true',
    '          thinkingFormat: deepseek',
    '        models:',
    `          - id: ${quote(model)}`,
    '            contextWindow: 65536',
    '            maxTokens: 8192',
    '            reasoningEfforts:',
    '              off:',
    '              low: low',
    '              high: high',
    '              max: max',
    '- id: agent-default-model',
    '  config:',
    '    provider: codx-junior',
    `    model: ${quote(model)}`,
    '',
  ].join('\n'),
  { mode: 0o644 }
)
NODE
chown -R dsh:dsh /var/lib/dsh/.dsh
chmod 700 /var/lib/dsh/.dsh
chmod 600 /var/lib/dsh/.dsh/.credentials.yaml
chmod 644 /var/lib/dsh/.dsh/cordis.patch.yml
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
# Agents manage the whole guest (packages, nginx, services) through sudo:
# full filesystem access with no sandbox escalation or approval prompts.
Environment=DSH_PERMISSION_MODE=danger-full-access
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
