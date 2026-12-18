#!/usr/bin/env bash
#
# Daily copy of the OpenWA databases and settings; run by openwa-backup.timer.
# Keeps the last 3. The WhatsApp logins (browser profiles) are left out: a copy
# taken while the browser runs is not reliable, and scanning the QR replaces it.
set -euo pipefail
umask 077

DATA=/var/lib/docker/volumes/openwa_openwa-data/_data
DEST=/root/backups/openwa/daily
KEEP=3
MIN_FREE_KB=$((2 * 1024 * 1024))

mkdir -p "$DEST"
free=$(df --output=avail -k / | tail -1)
if [ "$free" -lt "$MIN_FREE_KB" ]; then
  echo "backup skipped: less than 2 GB free" >&2
  exit 1
fi

tmp=$(mktemp -d "$DEST/.tmp.XXXXXX")
trap 'rm -rf "$tmp"' EXIT

python3 -I - "$DATA" "$tmp" <<'PY'
import sqlite3, sys
data, out = sys.argv[1:]
for name in ("main.sqlite", "openwa.sqlite"):
    src = sqlite3.connect(f"file:{data}/{name}?mode=ro", uri=True, timeout=60)
    dst = sqlite3.connect(f"{out}/{name}")
    src.backup(dst)
    if dst.execute("pragma quick_check").fetchone()[0] != "ok":
        sys.exit(f"{name}: the copy failed its check")
    dst.close()
PY
cp -a "$DATA/.api-key" "$tmp/api-key"
cp -a /root/openwa/OpenWA/.env "$tmp/openwa.env"
cp -a /root/openwa/OpenWA/docker-compose.override.yml "$tmp/"

file="$DEST/openwa-$(date -u +%Y%m%d-%H%M%S).tar.gz"
tar -C "$tmp" -czf "$file.part" .
mv "$file.part" "$file"
ls -1t "$DEST"/openwa-*.tar.gz | tail -n +$((KEEP + 1)) | xargs -r rm --
echo "saved $file ($(du -h "$file" | cut -f1))"
