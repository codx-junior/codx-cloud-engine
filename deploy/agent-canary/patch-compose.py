#!/usr/bin/env python3
"""Add the Agent Canary plugin bind mount to the Traefik service.

This deliberately edits only the simple, short-syntax volume list used by the
codx-junior-cloud edge compose file. It refuses multi-line volume entries
instead of risking an invalid rewrite. The caller restores the file from the
rollback snapshot if anything goes wrong.
"""

from __future__ import annotations

import os
import stat
import sys
from pathlib import Path


def fail(message: str) -> None:
    print(f"patch-compose: {message}", file=sys.stderr)
    raise SystemExit(1)


def indent_of(line: str) -> int:
    return len(line) - len(line.lstrip(" "))


def main() -> None:
    if len(sys.argv) != 4:
        fail("usage: patch-compose.py <compose-file> <host-plugin-dir> <container-plugin-path>")

    compose_path = Path(sys.argv[1])
    host_plugin_dir = sys.argv[2]
    container_plugin_path = sys.argv[3]

    if not compose_path.is_file():
        fail(f"compose file not found: {compose_path}")

    original = compose_path.read_text(encoding="utf-8")
    if f":{container_plugin_path}:ro" in original:
        print("plugin mount already present")
        return
    if container_plugin_path in original:
        fail(f"plugin path {container_plugin_path} is already referenced by a different mount")

    lines = original.splitlines(keepends=True)

    service_start = None
    for index, line in enumerate(lines):
        if line.rstrip("\r\n") == "  traefik:":
            service_start = index
            break
    if service_start is None:
        fail("service 'traefik' not found")

    service_end = len(lines)
    for index in range(service_start + 1, len(lines)):
        line = lines[index]
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        if indent_of(line) <= 2:
            service_end = index
            break

    volumes_index = None
    for index in range(service_start + 1, service_end):
        if lines[index].strip() == "volumes:" and indent_of(lines[index]) == 4:
            volumes_index = index
            break
    if volumes_index is None:
        fail("service 'traefik' has no volumes list")

    last_item = None
    item_indent = None
    for index in range(volumes_index + 1, service_end):
        line = lines[index]
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        indent = indent_of(line)
        if indent <= 4:
            break
        if stripped.startswith("- "):
            last_item = index
            item_indent = indent
        elif last_item is not None and indent > item_indent:
            fail("multi-line volume entries are not supported; update the compose file manually")
    if last_item is None:
        fail("cannot find a volume entry under service 'traefik'")

    new_line = " " * item_indent + f'- "{host_plugin_dir}:{container_plugin_path}:ro"\n'
    lines.insert(last_item + 1, new_line)

    original_stat = compose_path.stat()
    temporary = compose_path.with_name(compose_path.name + ".agent-canary.tmp")
    temporary.write_text("".join(lines), encoding="utf-8")
    os.chmod(temporary, stat.S_IMODE(original_stat.st_mode))
    try:
        os.chown(temporary, original_stat.st_uid, original_stat.st_gid)
    except PermissionError:
        pass
    os.replace(temporary, compose_path)
    print(f"added {host_plugin_dir}:{container_plugin_path}:ro to {compose_path}")


if __name__ == "__main__":
    main()
