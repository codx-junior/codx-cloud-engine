---
description: "Requirements, host layout and installation steps for a single-host codx-cloud-engine deployment."
---

# Getting started

codx-cloud-engine turns one Linux host into a small KVM cloud. The API speaks a Hetzner Cloud v1-compatible subset, Traefik is the public edge, and an operator console manages the host and its guests.

## Requirements

- Linux x86-64 with KVM and root access.
- Node.js 24 or newer and npm.
- QEMU, `cloud-image-utils` or `genisoimage`, OpenSSL, curl and CA certificates.
- Traefik with a file provider, an HTTPS entrypoint and a certificate resolver.
- A public edge address plus DNS for the admin host, the Traefik dashboard host and the tenant hostname zone.
- Docker and netdata for the default traffic-log and host-monitoring integrations.

## A safe host layout

The admin host and the Traefik host must live under an **admin-only cookie domain**. Tenant hostnames must stay outside it.

```text
admin cookie domain  .cloud.example.com
admin host           cloud.example.com
Traefik host         traefik.cloud.example.com
tenant hostnames     *.vm.example.com
```

Do not set the cookie domain to the registrable domain shared with tenants.

## Install

```bash
git clone https://github.com/codx-junior/codx-cloud-engine.git
cd codx-cloud-engine
cp .env.example .env
$EDITOR .env
sudo bash deploy/install.sh
```

Fill in the required public IP, hostnames and Traefik route path before running the installer. The installer must run as root because it installs packages, base images and the `codx-cloud-engine.service` unit.

The installer verifies the base images against the vendor checksum manifests, installs QEMU and the Node dependencies, generates missing secrets, installs a systemd unit and starts the service. It refuses to start while required `.env` values are missing.

Set `CJ_CLOUD_TRAEFIK_ROUTES` to a file watched by your Traefik file provider. The repository supplies no Traefik installation; see [Operations](/operations) for a minimal static configuration.

## Verify

With the admin host from `.env` (shown here as `cloud.example.com`):

```bash
systemctl status codx-cloud-engine.service
curl -fsS https://cloud.example.com/healthz
curl -fsS https://cloud.example.com/v1/meta
```

The first local health check can also be run without DNS or TLS:

```bash
curl -fsS http://127.0.0.1:8788/healthz
```

## API and console

The engine serves `/v1/*` for automation, `/docs` for the public API reference
and `/dashboard` for the operator console, protected by a username, password
and TOTP 2FA. Sign in with `CJ_ADMIN_USER` / `CJ_ADMIN_PASSWORD` from `.env`;
the first sign-in forces a password change and enrollment of an authenticator
app from a QR code. The installation project token is generated once at
`var/token` (mode `0600`).

## Project documentation

- [Architecture](/architecture) — processes, request paths, guests and state.
- [Operations](/operations) — Traefik, installation, backup and monitoring.
- [Apps](/apps) — built-in app installers and deployment logs.
- [API](/api) — API entry points and authentication.
- [DeepSeek Harness (MCP)](/guide/mcp) — create a scoped API key, link servers and connect DSH.
- [Security](/security) — reporting, trust model and limitations.

## Source

The source is at [github.com/codx-junior/codx-cloud-engine](https://github.com/codx-junior/codx-cloud-engine), licensed under AGPL-3.0-or-later.
