#!/usr/bin/env python3
"""Keeps the OpenWA gateway healthy; run every 5 minutes by openwa-watch.timer.

- Restarts the container after three failed health checks in a row. Docker marks
  a container unhealthy but never restarts it for that.
- Stops a session whose QR nobody has scanned for 15 minutes. It holds a whole
  browser (about 300 MB) and makes a new QR every 20 seconds for as long as it
  runs; pressing "connect" on the WhatsApp page starts it again.
- Warns in the journal when the disk is nearly full.
"""
import json
import shutil
import subprocess
import time
import urllib.request
from pathlib import Path

API = "http://127.0.0.1:2785"
CONTAINER = "openwa-api"
KEY_FILE = Path("/var/lib/docker/volumes/openwa_openwa-data/_data/.api-key")
STATE = Path("/var/lib/openwa-watch/state.json")
QR_IDLE_SECONDS = 15 * 60
UNHEALTHY_LIMIT = 3


def call(path, method="GET"):
    req = urllib.request.Request(API + path, method=method, headers={"X-API-Key": KEY_FILE.read_text().strip()})
    with urllib.request.urlopen(req, timeout=60) as res:
        body = res.read()
    return json.loads(body) if body else None


def health():
    out = subprocess.run(
        ["docker", "inspect", "-f", "{{.State.Status}} {{.State.Health.Status}}", CONTAINER],
        capture_output=True, text=True,
    )
    return out.stdout.strip()


def main():
    try:
        state = json.loads(STATE.read_text())
    except (OSError, ValueError):
        state = {}

    disk = shutil.disk_usage("/")
    if disk.used / disk.total > 0.9:
        print(f"WARNING disk {disk.used * 100 // disk.total}% full")

    status = health()
    # Only a running container that fails its checks: one stopped on purpose stays stopped.
    bad = state.get("unhealthy", 0) + 1 if status == "running unhealthy" else 0
    if bad >= UNHEALTHY_LIMIT:
        print("restarting openwa-api: unhealthy for", bad, "checks")
        subprocess.run(["docker", "restart", CONTAINER], check=True)
        bad = 0

    waiting = {}
    if status == "running healthy":
        now = time.time()
        for s in call("/api/sessions"):
            if s["status"] != "qr_ready":
                continue
            since = state.get("qr", {}).get(s["id"], now)
            if now - since >= QR_IDLE_SECONDS:
                print("stopping", s["name"], "- its QR was not scanned")
                call(f"/api/sessions/{s['id']}/stop", "POST")
            else:
                waiting[s["id"]] = since

    STATE.parent.mkdir(parents=True, exist_ok=True)
    STATE.write_text(json.dumps({"unhealthy": bad, "qr": waiting}))


if __name__ == "__main__":
    main()
