---
description: "Screenshots of the codx-cloud-engine operator console, including virtual server instances, application presets and edge routes."
---

# Screenshots

The screenshots below are from the reference deployment. Tenant names, domains and commercial catalog labels are anonymized.

<figure class="screenshot">
  <img src="/media/screenshots/console-servers.webp" alt="Operator console showing virtual server instances, resource usage and hostnames" loading="lazy">
  <figcaption><strong>Virtual server instances.</strong> Per-server CPU and guest memory, uptime, hostname and actions for every KVM guest.</figcaption>
</figure>

<figure class="screenshot">
  <img src="/media/screenshots/console-apps.webp" alt="Application presets listed in the operator console" loading="lazy">
  <figcaption><strong>Application presets.</strong> Twenty built-in cloud-init installers, with retained deployment logs and usage output.</figcaption>
</figure>

<figure class="screenshot">
  <img src="/media/screenshots/console-routes.webp" alt="Edge routes and hostname routing in the operator console" loading="lazy">
  <figcaption><strong>Edge routes.</strong> Automatic hostname routes plus custom hostname and path rules for the shared Traefik edge.</figcaption>
</figure>

The console is served at `/dashboard`. See [Getting started](/guide/getting-started) to install it, or read the [API reference](/api).
