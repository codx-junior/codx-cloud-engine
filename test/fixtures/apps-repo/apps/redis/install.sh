apt-get update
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
EOF
