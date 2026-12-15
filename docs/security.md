---
description: "How to report vulnerabilities and the trust model, limitations and operator responsibilities of codx-cloud-engine."
---

# Security

## Reporting a vulnerability

Do not open a public issue for a security problem. Use the repository's private vulnerability reporting in the **Security** tab. Include the affected version, a minimal reproduction, impact and prerequisites. Do not include live credentials; revoke any credential that may have been exposed.

Only the latest published release line receives security fixes.

## Trust model

- The Node process is a privileged controller. It manages QEMU, disk images, host mounts and the edge route file.
- Traefik is the only public entry point; the API listens on a private bridge and loopback.
- The admin cookie is scoped to an admin-only domain. Tenant hostnames must stay outside it. The engine rejects tenant names inside that domain and narrows an unsafe parent-domain setting.
- API keys and the installation project token are bearer credentials. Protect them; per-tenant ownership is outside this repository.
- Application installers run inside guests and their connection details may contain generated credentials. Those records are stored in SQLite.
- The host kernel, QEMU, Traefik and container runtime are operator-maintained security boundaries.

## Current limitations

The admin console uses a password, not OIDC or MFA. There is no built-in HA, backup or disaster recovery. The engine is one project, not a multi-tenant control plane. See [SECURITY.md](https://github.com/codx-junior/codx-cloud-engine/blob/main/SECURITY.md) for the complete policy and deployment checklist.
