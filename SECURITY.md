# Security policy

## Reporting a vulnerability

Do not open a public issue for a security problem. Use the repository's private vulnerability reporting (the **Security** tab → **Report a vulnerability**) so maintainers can investigate and coordinate a fix. Include the affected version, a minimal reproduction, impact, and any prerequisites. Do not include live credentials; revoke any credential that may have been exposed.

Only the latest published release line is supported for security fixes.

## Scope and assumptions

This is a privileged, single-host system. A deployment is expected to have:

- the Node process reachable only from a private bridge and loopback;
- TLS terminated by the edge (Traefik), not by this process;
- the admin host and Traefik dashboard host inside an admin-only cookie domain;
- tenant hostnames outside that cookie domain;
- `CJ_ADMIN_PASSWORD` and `CJ_SESSION_SECRET` set to independent random values;
- `var/`, `.env` and the SQLite database readable only by the service account;
- host and QEMU patches managed by the operator;
- a trusted Traefik, container runtime, netdata and host network.

The engine is not a firewall, host-hardening tool, backup service or multi-tenant control plane.

## Security model in the current engine

- **Admin authentication:** password login; the session is an HttpOnly, SameSite=Lax cookie signed with a key derived from `CJ_SESSION_SECRET` and the current `CJ_ADMIN_PASSWORD`. Changing either value invalidates existing sessions. There is no OIDC, MFA, short idle timeout or server-side session revocation list.
- **Admin cookie scope:** the cookie is issued for an admin-specific domain, not the registrable domain shared with tenant servers. The service rejects new tenant hostnames inside that domain and refuses to start when existing rows do. An unsafe broader value is narrowed to the admin host with a warning; any old parent-domain cookie is cleared at login/logout.
- **API authentication:** the installation project token and named API keys are random, stored as SHA-256 hashes, and usable only as bearer tokens. Read-only keys cannot mutate. Only a browser session can mint or revoke API keys. A project token or an admin API key can control the whole host.
- **Guest access:** the platform management private key is generated on the host and enrolled in new servers. It can be used by the browser SSH console. New servers do not persist their initial root password in the SQLite row; legacy rows may still carry one for console fallback. The NoCloud seed under `var/servers/` contains the initial boot credential and must remain root-only.
- **Secrets:** `.env` is expected to be mode `0600`; `var/` and the database are restricted to the service user. The project token is not logged at startup. The installer does not print secret values.
- **Traffic and analytics:** raw client IPs are stored for the traffic retention window by default; set `CJ_TRAFFIC_STORE_IP=0` to disable that. User agents and cookies are not stored. Visitor identifiers are salted hashes.
- **Application deployments:** an optional app preset runs an installer inside the guest and captures its connection details and installer log tail. Those outputs can contain generated application passwords, database passwords or one-time URLs. They are stored in SQLite (including after a server is deleted) and readable by the admin API and console; protect `var/` and restrict operator access accordingly.
- **Edge:** Traefik is the only public entry point. The service's admin API and browser SSH WebSocket require an admin session; the WebSocket also checks Origin and cannot authenticate with an API key.

## Known limitations

- One host is a single point of failure; there is no automatic evacuation or HA control plane.
- The engine implements one project. API keys share control of that project; it does not implement per-tenant ownership or authorization.
- There is no built-in backup, restore, snapshot or disaster-recovery workflow.
- The admin console is password-only and is not intended to be exposed without a TLS edge and an admin-only domain.
- The browser console's host-key check trusts the loopback QEMU forwarding path. This assumes the host itself is trusted.
- A compromised host, root user, Hypervisor/QEMU process or Traefik instance is outside the protection boundary.
- `var/` contains disks, seeds and credentials; losing or exposing it is a security incident.
- The default base-image downloads are verified against vendor checksum manifests, not detached vendor signatures.

## Good deployment checklist

1. Keep the admin cookie domain on a dedicated admin subtree and keep tenant hostnames outside it.
2. Use a strong, unique admin password and session secret. Rotate both after any suspected exposure.
3. Firewall the host; expose only the edge's web ports and your management path.
4. Do not share the project token with tenants or untrusted services.
5. Back up `var/cloud.db` and the host-share data, and test a restore.
6. Patch the host kernel, QEMU and container images.
7. Review API keys and the security audit view regularly.
8. Run the service as a dedicated operating-system account where your deployment permits it; the supplied systemd unit runs as root because it manages QEMU and host mounts.
