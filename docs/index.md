---
layout: home
description: "A single-host KVM cloud engine with a Hetzner-compatible API, operator console and 40 application presets."
hero:
  name: codx-cloud-engine
  text: KVM cloud in a box
  tagline: A single-host KVM virtualization engine with a Hetzner-compatible API, an operator console and app presets.
  image:
    src: /logo.webp
    alt: codx-cloud-engine
  actions:
    - theme: brand
      text: Get started
      link: /guide/getting-started
    - theme: alt
      text: Architecture
      link: /architecture
    - theme: alt
      text: GitHub
      link: https://github.com/codx-junior/codx-cloud-engine
features:
  - title: Real KVM guests
    details: One QEMU process per server, private overlays, cloud-init seeds, volumes and SSH access. Not a container runtime.
  - title: Hetzner-compatible API
    details: A curated subset of the Hetzner Cloud v1 surface for Terraform, hcloud and existing automation.
  - title: Operator console
    details: Monitoring, volumes, routes, traffic analytics, security rules, API keys and a browser SSH terminal.
  - title: Edge routing
    details: One shared public IP, hostname routing and TLS at Traefik, with no per-server public address.
  - title: App presets
    details: Twenty cloud-init installers, from WordPress and Nextcloud to Grafana, Postgres and DeepSeek Harness.
  - title: Boring operations
    details: SQLite state, generated systemd unit, checksum-verified base images and a committed dependency lockfile.
---

::: tip Status
codx-cloud-engine is a single-host MVP. It has no multi-node scheduler, automatic failover or customer portal. The hosting control layer and accounts live outside this repository.
:::

## Quick install

```bash
git clone https://github.com/codx-junior/codx-cloud-engine.git
cd codx-cloud-engine
cp .env.example .env
sudo bash deploy/install.sh
```

Fill in the required hostnames, edge address and Traefik route file in `.env` before running the installer. See [Getting started](/guide/getting-started) for the full host and DNS preparation.

## Screenshots

<div class="home-screenshots">
  <a href="/screenshots"><img src="/media/screenshots/console-servers.webp" alt="Operator console showing virtual server instances" loading="lazy"></a>
  <a href="/screenshots"><img src="/media/screenshots/console-apps.webp" alt="Application presets in the operator console" loading="lazy"></a>
</div>

[See all screenshots →](/screenshots)
