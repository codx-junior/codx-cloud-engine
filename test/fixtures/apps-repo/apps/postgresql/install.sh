apt-get update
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
EOF
