apt-get update
apt-get install -y docker.io curl ca-certificates
systemctl enable --now docker
for _ in $(seq 1 60); do
  if docker info >/dev/null 2>&1; then break; fi
  sleep 1
done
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
EOF
