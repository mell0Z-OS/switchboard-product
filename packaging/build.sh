#!/bin/sh
# Build the switchboard Debian packages, one per architecture.
#
#   packaging/build.sh 0.2.0            -> packaging/dist/switchboard_0.2.0_{amd64,arm64}.deb
#
# Each package carries its own Node, so a customer installs nothing else. The
# Node builds are downloaded once from nodejs.org into packaging/.cache and
# checked against the hashes pinned below before use.
#
# Then add them to the repository on the backend server:
#   mell0z-switchboard release add packaging/dist/switchboard_0.2.0_amd64.deb   (and arm64)

set -eu
umask 022

VERSION="${1:?usage: packaging/build.sh <version, like 1.2.3>}"
echo "$VERSION" | grep -Eq '^[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,4}$' || { echo "version must look like 1.2.3" >&2; exit 2; }

HERE=$(CDPATH= cd -- "$(dirname "$0")" && pwd)
ROOT=$(dirname "$HERE")
CACHE="$HERE/.cache"
DIST="$HERE/dist"
mkdir -p "$CACHE" "$DIST"
. "$HERE/node-pin.sh"

for ARCH in amd64 arm64; do
  case "$ARCH" in amd64) NARCH=x64 ;; arm64) NARCH=arm64 ;; esac
  TARBALL=$(node_tarball "$NARCH")
  STAGE=$(mktemp -d)
  trap 'rm -rf "$STAGE"' EXIT
  APP="$STAGE/opt/switchboard/app"
  mkdir -p "$STAGE/DEBIAN" "$APP" "$STAGE/opt/switchboard/node/bin" "$STAGE/opt/switchboard/bin" "$STAGE/usr/bin" \
    "$STAGE/lib/systemd/system" "$STAGE/usr/lib/systemd/user" "$STAGE/usr/share/applications" "$STAGE/usr/share/doc/switchboard"

  # Node: the binary and its licence only.
  tar -xJf "$TARBALL" -C "$STAGE" "node-v$NODE_VERSION-linux-$NARCH/bin/node" "node-v$NODE_VERSION-linux-$NARCH/LICENSE"
  mv "$STAGE/node-v$NODE_VERSION-linux-$NARCH/bin/node" "$STAGE/opt/switchboard/node/bin/node"
  mv "$STAGE/node-v$NODE_VERSION-linux-$NARCH/LICENSE" "$STAGE/opt/switchboard/node/LICENSE"
  rm -rf "$STAGE/node-v$NODE_VERSION-linux-$NARCH"

  # The application: hub, floor and shared code, without tests or dev files.
  for part in hub floor shared; do
    mkdir -p "$APP/$part"
    (cd "$ROOT/$part" && find . -type f ! -path './test/*' ! -path './node_modules/*' ! -path './data/*' ! -name '*.service' -print) |
      while read -r f; do mkdir -p "$APP/$part/$(dirname "$f")"; cp "$ROOT/$part/$f" "$APP/$part/$f"; done
  done
  # The hub's screen service: Python, nothing to build. Its tests and bytecode stay behind.
  mkdir -p "$APP/display"
  (cd "$ROOT/display" && find . -type f ! -path './tests/*' ! -path '*/__pycache__/*' ! -name '*.pyc' -print) |
    while read -r f; do mkdir -p "$APP/display/$(dirname "$f")"; cp "$ROOT/display/$f" "$APP/display/$f"; done
  echo "$VERSION" > "$APP/VERSION"
  # Writable by root only, whatever the checkout's permissions were.
  chmod -R u=rwX,go=rX "$APP"
  for pkg in hub floor; do
    "$STAGE/opt/switchboard/node/bin/node" -e '
      const fs = require("fs"); const [file, v] = process.argv.slice(1);
      const p = JSON.parse(fs.readFileSync(file, "utf8")); p.version = v; fs.writeFileSync(file, JSON.stringify(p, null, 2) + "\n");
    ' "$APP/$pkg/package.json" "$VERSION" 2>/dev/null || sed -i "s/\"version\": \"[^\"]*\"/\"version\": \"$VERSION\"/" "$APP/$pkg/package.json"
  done
  # Commands, services, launcher.
  install -m 0755 "$HERE/files/switchboard-hub" "$STAGE/usr/bin/switchboard-hub"
  install -m 0755 "$HERE/files/switchboard-floor" "$STAGE/usr/bin/switchboard-floor"
  install -m 0755 "$HERE/files/switchboard-open" "$STAGE/usr/bin/switchboard-open"
  install -m 0755 "$HERE/files/switchboard-update" "$STAGE/opt/switchboard/bin/switchboard-update"
  for unit in switchboard-hub.service switchboard-display.service switchboard-update.service switchboard-update.timer switchboard-backup.service switchboard-backup.timer; do
    install -m 0644 "$HERE/files/$unit" "$STAGE/lib/systemd/system/$unit"
  done
  install -m 0644 "$HERE/files/switchboard-floor.service" "$STAGE/usr/lib/systemd/user/switchboard-floor.service"
  install -m 0644 "$HERE/files/switchboard.desktop" "$STAGE/usr/share/applications/switchboard.desktop"
  install -D -m 0644 "$HERE/files/switchboard.svg" "$STAGE/usr/share/icons/hicolor/scalable/apps/switchboard.svg"
  install -m 0644 "$STAGE/opt/switchboard/node/LICENSE" "$STAGE/usr/share/doc/switchboard/node-LICENSE"

  for script in postinst prerm postrm; do install -m 0755 "$HERE/debian/$script" "$STAGE/DEBIAN/$script"; done
  # Every directory 0755, including the package root (mktemp makes it 0700).
  find "$STAGE" -type d -exec chmod 0755 {} +
  SIZE=$(du -sk --exclude=DEBIAN "$STAGE" | cut -f1)
  sed -e "s/@VERSION@/$VERSION/" -e "s/@ARCH@/$ARCH/" -e "s/@SIZE@/$SIZE/" "$HERE/debian/control" > "$STAGE/DEBIAN/control"

  OUT="$DIST/switchboard_${VERSION}_${ARCH}.deb"
  dpkg-deb --root-owner-group -Zxz --build "$STAGE" "$OUT" > /dev/null
  rm -rf "$STAGE"
  trap - EXIT
  echo "$OUT"
done
