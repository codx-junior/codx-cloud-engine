# Third-party notices

The project uses the following third-party software. Versions are pinned in
`package-lock.json`; the complete license text for each npm package is shipped
inside the package and is available under `node_modules/` after `npm ci`.

## Node packages

| Package | Version | License |
| --- | --- | --- |
| `@xterm/addon-fit` | 0.11.0 | MIT |
| `@xterm/xterm` | 6.0.0 | MIT |
| `asn1` | 0.2.6 | MIT |
| `bcrypt-pbkdf` | 1.0.2 | BSD-3-Clause |
| `mmdb-lib` | 3.0.5 | MIT |
| `safer-buffer` | 2.1.2 | MIT |
| `ssh2` | 1.17.0 | MIT |
| `tweetnacl` | 0.14.5 | Unlicense |
| `ws` | 8.23.2 | MIT |

`ssh2` declares optional native acceleration packages (`cpu-features`,
`buildcheck` and `nan`). They are not required for the browser console.

## Data and generated assets

- **DB-IP Lite** — IP geolocation by [DB-IP](https://db-ip.com), licensed under
  [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). The database is
  downloaded by the installer or `npm run geoip:update`; it is not committed to
  this repository. The console shows the attribution in the Analytics view.
- **Natural Earth** — the world-map geometry in `console/world-map.js` is
  generated from Natural Earth 110m Admin 0 Countries, public domain. Source:
  [naturalearthdata.com](https://www.naturalearthdata.com/).

## Icons and brand assets

The codx-junior and codx-cloud-engine names, logos and brand assets are
trademarks of their owner; see [TRADEMARKS.md](TRADEMARKS.md). Third-party marks
named in the documentation remain the property of their owners.

## Documentation site

The VitePress 2.0.0-alpha.21 documentation builder (MIT) and its dependencies are used only to build `docs/`. The generated static site includes their bundled client assets. Their license notices are shipped in the installed packages under `docs/node_modules/`.

## Application presets

The built-in application presets in `lib/apps.mjs` are installers that download
and run third-party software (for example WordPress, Nextcloud, Gitea, Grafana
and Prometheus) at deployment time from their upstream sources. This repository
does not redistribute those applications. Each application, image and mark
remains subject to its owner's license and terms; the operator is responsible
for reviewing and accepting them.
