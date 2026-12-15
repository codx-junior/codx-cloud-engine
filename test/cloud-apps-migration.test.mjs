// A database seeded before the DSH app moved to /dsh/ keeps the old
// operator-owned row until the one-time built-in migration upgrades it.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cj-cloud-dsh-migration-'))
process.env.CJ_CLOUD_DATA = dataDir
process.env.CJ_CLOUD_TOKEN = 'cj_dsh_migration_test_token'

const { db, now } = await import('../lib/db.mjs')

const legacyScript = `apt-get update
apt-get install -y nginx
cat > /etc/systemd/system/cj-dsh.service <<UNIT
ExecStart=/usr/bin/dsh --profile web --no-open --host 127.0.0.1 --port 3080 --trusted-host $CJ_HOSTNAME --public-url https://$CJ_HOSTNAME/
UNIT
cat > /etc/nginx/sites-available/cj-dsh <<'NGINX'
server {
  listen 80 default_server;
  location / {
    proxy_pass http://127.0.0.1:3080;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_read_timeout 3600s;
  }
}
NGINX
cat > "$USAGE_FILE" <<EOF
URL: https://$CJ_HOSTNAME/
EOF`

const at = now()
db.prepare("insert into meta (key, value) values ('apps_seeded', '1')").run()
db.prepare(
  `insert into apps
     (id, name, category, description, image_name, port, cpus, memory, disk, website, documentation, tags, logo_url, script, builtin, created, updated)
   values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
).run(
  'dsh',
  'DeepSeek Harness (DSH)',
  'AI',
  'DeepSeek Harness web UI behind nginx on port 80. DSH authenticates with its own process token and the usage output carries the tokenized launch URL.',
  'ubuntu-24.04',
  80,
  2,
  4,
  40,
  'https://deepseek-harness.ai',
  'https://github.com/deepseek-ai/deepseek-harness',
  '[]',
  '',
  legacyScript,
  1,
  at,
  at
)

const apps = await import('../lib/apps.mjs')

test('the DSH built-in migration moves an existing row to /dsh/ once', (t) => {
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }))
  const dsh = apps.findApp('dsh')
  assert.match(dsh.description, /at \/dsh/)
  assert.match(dsh.script, /--public-url https:\/\/\$CJ_HOSTNAME\/dsh\//)
  assert.match(dsh.script, /location = \/dsh \{\s*return 301 \/dsh\/\$is_args\$args;/)
  assert.match(dsh.script, /location \/dsh\/ \{\s*proxy_pass http:\/\/127\.0\.0\.1:3080\/;/)
  assert.match(dsh.script, /proxy_cookie_path \/ \/dsh\/;/)
  assert.match(dsh.script, /proxy_cookie_flags ~\.\* secure;/)
  assert.match(dsh.script, /URL: https:\/\/\$CJ_HOSTNAME\/dsh\//)
  assert.doesNotMatch(dsh.script, /location \/ \{\n    proxy_pass/)
  assert.equal(db.prepare("select value from meta where key = 'apps_dsh_mount_v1'").get()?.value, '1')
})
