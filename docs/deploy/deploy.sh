#!/usr/bin/env bash
# Build the docs image and (re)create the container behind the existing Traefik.
#
#   bash docs/deploy/deploy.sh
#
# Override DOCS_HOST, DOCS_TRAEFIK_NETWORK or DOCS_CERT_RESOLVER as needed.
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$DIR/../.." && pwd)"
cd "$ROOT"

docker build -f docs/Dockerfile -t codx-cloud-engine-docs:local docs
docker compose -f docs/deploy/compose.yaml up -d --no-build
