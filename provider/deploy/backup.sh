#!/bin/sh
# Nightly backup of the backend: the database (pg_dump), the package
# repository and the signing key. Runs as the switchboard user from
# mell0z-switchboard-backup.timer. Keeps the newest 14 of each.
#
# By hand, run it as that user too:
#
#   sudo runuser -u switchboard -- /opt/mell0z-switchboard/backup.sh
#
# As root it stops at pg_dump with 'role "root" does not exist' and leaves
# an empty db-<stamp>.dump behind. Delete that file: it is not a backup,
# and it counts as one of the 14 kept.
set -eu
DIR=/var/lib/mell0z-switchboard/backups
STAMP=$(date -u +%Y-%m-%dT%H%M%SZ)
umask 077
pg_dump -Fc -h /var/run/postgresql -d switchboard -f "$DIR/db-$STAMP.dump"
tar -C /var/lib/mell0z-switchboard -czf "$DIR/files-$STAMP.tar.gz" repo gnupg
for kind in db files; do
  ls -1 "$DIR"/$kind-* 2>/dev/null | sort | head -n -14 | while read -r old; do rm -f "$old"; done
done
echo "backed up: db-$STAMP.dump, files-$STAMP.tar.gz"
