# Documentation

- [Architecture](architecture.md) — what runs where, the request and data paths, and the current boundaries.
- [Screenshots](screenshots.md) — the operator console with anonymized example data.
- [Operations](operations.md) — host layout, Traefik setup, installation, upgrades, backup and monitoring.
- [Apps](apps.md) — the seeded 20-app catalog, CRUD via the Apps page/admin API, the DSH token deployment and how usage and installer logs are retained.
- [DeepSeek Harness (MCP)](guide/mcp.md) — create a scoped API key, link servers and connect DSH to the MCP endpoint.
- [Security policy](../SECURITY.md) — reporting, trust model and limitations.
- API reference — served live at `/docs` (and `/api-docs`).

Published documentation: <https://cxj-cloud-engine.codx-junior.ai>. The API reference is part of the running console and reads the live server-type catalog from `/v1/meta`; it is not a separate build artifact.
