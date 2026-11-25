#!/bin/sh
# Build the backend bundle for a server: the backend, its dependencies, its
# own Node, and the setup files, in one tarball.
#
#   provider/deploy/bundle.sh            -> provider/deploy/dist/mell0z-switchboard-<version>-x64.tar.gz
#   provider/deploy/bundle.sh arm64      -> ...-arm64.tar.gz
#
# Copy it to the server and run setup-server.sh from inside it (see README).
set -eu
umask 022

NARCH="${1:-x64}"
case "$NARCH" in x64|arm64) ;; *) echo "architecture must be x64 or arm64" >&2; exit 2 ;; esac
HERE=$(CDPATH= cd -- "$(dirname "$0")" && pwd)
ROOT=$(dirname "$(dirname "$HERE")")
CACHE="$ROOT/packaging/.cache"
DIST="$HERE/dist"
mkdir -p "$CACHE" "$DIST"
. "$ROOT/packaging/node-pin.sh"

VERSION=$(sed -n 's/.*"version": "\([^"]*\)".*/\1/p' "$ROOT/provider/package.json" | head -1)
NAME="mell0z-switchboard-$VERSION-$NARCH"
STAGE=$(mktemp -d)
trap 'rm -rf "$STAGE"' EXIT
B="$STAGE/$NAME"
mkdir -p "$B/node/bin" "$B/app"

TARBALL=$(node_tarball "$NARCH")
tar -xJf "$TARBALL" -C "$STAGE" "node-v$NODE_VERSION-linux-$NARCH/bin/node" "node-v$NODE_VERSION-linux-$NARCH/LICENSE"
mv "$STAGE/node-v$NODE_VERSION-linux-$NARCH/bin/node" "$B/node/bin/node"
mv "$STAGE/node-v$NODE_VERSION-linux-$NARCH/LICENSE" "$B/node/LICENSE"

for part in provider shared; do
  (cd "$ROOT/$part" && find . -type f ! -path './test/*' ! -path './node_modules/*' ! -path './data/*' ! -path './deploy/dist/*' -print) |
    while read -r f; do mkdir -p "$B/app/$part/$(dirname "$f")"; cp "$ROOT/$part/$f" "$B/app/$part/$f"; done
done
# The production dependencies only (pg, nodemailer); PGlite is for development.
dep() { sed -n "s/.*\"$1\": \"\([^\"]*\)\".*/\1/p" "$ROOT/provider/package.json"; }
printf '{ "name": "mell0z-switchboard-server", "private": true, "type": "module", "dependencies": { "pg": "%s", "nodemailer": "%s" } }\n' \
  "$(dep pg)" "$(dep nodemailer)" > "$B/app/package.json"
(cd "$B/app" && npm install --omit=dev --no-audit --no-fund --loglevel=error > /dev/null)

cp "$HERE/setup-server.sh" "$HERE/backup.sh" "$HERE"/*.service "$HERE"/*.timer "$B/"
chmod 0755 "$B/setup-server.sh" "$B/backup.sh"
echo "$VERSION" > "$B/VERSION"
find "$B" -type d -exec chmod 0755 {} +
chmod -R u=rwX,go=rX "$B/app"

tar -C "$STAGE" -czf "$DIST/$NAME.tar.gz" "$NAME"
echo "$DIST/$NAME.tar.gz"
