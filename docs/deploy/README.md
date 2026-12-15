# Documentation deployment

The VitePress site is built from this directory and served by a small nginx
container behind the existing Traefik edge.

```bash
bash docs/deploy/deploy.sh
```

It builds the image directly and then starts the container without a second
compose build, which also works on hosts where buildx cannot access its cache.
The container is recreated only when the image or labels change.

The compose file uses these defaults:

- host: `cxj-cloud-engine.codx-junior.ai`
- Traefik network: `docker_default`
- certificate resolver: `myresolver`

Override them with `DOCS_HOST`, `DOCS_TRAEFIK_NETWORK` and
`DOCS_CERT_RESOLVER`. The host must resolve to the Traefik edge and the
certificate resolver must be configured in Traefik.

For local authoring:

```bash
cd docs
npm ci
npm run dev
npm run build
```
