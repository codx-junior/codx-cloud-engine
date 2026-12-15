apt-get update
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
EOF
