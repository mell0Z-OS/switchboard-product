#!/bin/sh
# Nightly backup of the backend: the database (pg_dump), the package
# repository and the signing key. Runs as the adsumus user from
# mell0z-adsumus-backup.timer. Keeps the newest 14 of each.
set -eu
DIR=/var/lib/mell0z-adsumus/backups
STAMP=$(date -u +%Y-%m-%dT%H%M%SZ)
umask 077
pg_dump -Fc -h /var/run/postgresql -d adsumus -f "$DIR/db-$STAMP.dump"
tar -C /var/lib/mell0z-adsumus -czf "$DIR/files-$STAMP.tar.gz" repo gnupg
for kind in db files; do
  ls -1 "$DIR"/$kind-* 2>/dev/null | sort | head -n -14 | while read -r old; do rm -f "$old"; done
done
echo "backed up: db-$STAMP.dump, files-$STAMP.tar.gz"
