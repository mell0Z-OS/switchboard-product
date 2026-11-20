#!/bin/sh
# Build the wardroom Debian packages, one per architecture.
#
#   packaging/build.sh 0.2.0            -> packaging/dist/wardroom_0.2.0_{amd64,arm64}.deb
#
# Each package carries its own Node, so a customer installs nothing else. The
# Node builds are downloaded once from nodejs.org into packaging/.cache and
# checked against the hashes pinned below before use.
#
# Then add them to the repository on the backend server:
#   mell0z-wardroom release add packaging/dist/wardroom_0.2.0_amd64.deb   (and arm64)

set -eu
umask 022

VERSION="${1:?usage: packaging/build.sh <version, like 1.2.3>}"
echo "$VERSION" | grep -Eq '^[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,4}$' || { echo "version must look like 1.2.3" >&2; exit 2; }

NODE_VERSION=22.23.5
# From https://nodejs.org/dist/v22.23.5/SHASUMS256.txt. Change both together.
NODE_SHA_x64=cdeb8670a0c81f51b4dc4ac61919f9b1ad917b304bf8221eb939570663d240f8
NODE_SHA_arm64=2babb9eb5264860d540849f4b064a6fbdebcdc323657d9d382ce23d313fd5e09

HERE=$(CDPATH= cd -- "$(dirname "$0")" && pwd)
ROOT=$(dirname "$HERE")
CACHE="$HERE/.cache"
DIST="$HERE/dist"
mkdir -p "$CACHE" "$DIST"

node_tarball() { # $1 = x64 | arm64
  file="$CACHE/node-v$NODE_VERSION-linux-$1.tar.xz"
  if [ ! -f "$file" ]; then
    curl -fsSL --proto '=https' -o "$file.part" "https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-linux-$1.tar.xz"
    mv "$file.part" "$file"
  fi
  eval want=\$NODE_SHA_$1
  got=$(sha256sum "$file" | cut -d' ' -f1)
  if [ "$got" != "$want" ]; then
    rm -f "$file"
    echo "Node download for $1 does not match its pinned hash; removed it. Try again, or check the pin." >&2
    exit 1
  fi
  echo "$file"
}

for ARCH in amd64 arm64; do
  case "$ARCH" in amd64) NARCH=x64 ;; arm64) NARCH=arm64 ;; esac
  TARBALL=$(node_tarball "$NARCH")
  STAGE=$(mktemp -d)
  trap 'rm -rf "$STAGE"' EXIT
  APP="$STAGE/opt/wardroom/app"
  mkdir -p "$STAGE/DEBIAN" "$APP" "$STAGE/opt/wardroom/node/bin" "$STAGE/opt/wardroom/bin" "$STAGE/usr/bin" \
    "$STAGE/lib/systemd/system" "$STAGE/usr/lib/systemd/user" "$STAGE/usr/share/applications" "$STAGE/usr/share/doc/wardroom"

  # Node: the binary and its licence only.
  tar -xJf "$TARBALL" -C "$STAGE" "node-v$NODE_VERSION-linux-$NARCH/bin/node" "node-v$NODE_VERSION-linux-$NARCH/LICENSE"
  mv "$STAGE/node-v$NODE_VERSION-linux-$NARCH/bin/node" "$STAGE/opt/wardroom/node/bin/node"
  mv "$STAGE/node-v$NODE_VERSION-linux-$NARCH/LICENSE" "$STAGE/opt/wardroom/node/LICENSE"
  rm -rf "$STAGE/node-v$NODE_VERSION-linux-$NARCH"

  # The application: hub, floor and shared code, without tests or dev files.
  for part in hub floor shared; do
    mkdir -p "$APP/$part"
    (cd "$ROOT/$part" && find . -type f ! -path './test/*' ! -path './node_modules/*' ! -path './data/*' ! -name '*.service' -print) |
      while read -r f; do mkdir -p "$APP/$part/$(dirname "$f")"; cp "$ROOT/$part/$f" "$APP/$part/$f"; done
  done
  echo "$VERSION" > "$APP/VERSION"
  # Writable by root only, whatever the checkout's permissions were.
  chmod -R u=rwX,go=rX "$APP"
  for pkg in hub floor; do
    "$STAGE/opt/wardroom/node/bin/node" -e '
      const fs = require("fs"); const [file, v] = process.argv.slice(1);
      const p = JSON.parse(fs.readFileSync(file, "utf8")); p.version = v; fs.writeFileSync(file, JSON.stringify(p, null, 2) + "\n");
    ' "$APP/$pkg/package.json" "$VERSION" 2>/dev/null || sed -i "s/\"version\": \"[^\"]*\"/\"version\": \"$VERSION\"/" "$APP/$pkg/package.json"
  done

  # Commands, services, launcher.
  install -m 0755 "$HERE/files/wardroom-hub" "$STAGE/usr/bin/wardroom-hub"
  install -m 0755 "$HERE/files/wardroom-floor" "$STAGE/usr/bin/wardroom-floor"
  install -m 0755 "$HERE/files/wardroom-open" "$STAGE/usr/bin/wardroom-open"
  install -m 0755 "$HERE/files/wardroom-update" "$STAGE/opt/wardroom/bin/wardroom-update"
  for unit in wardroom-hub.service wardroom-update.service wardroom-update.timer wardroom-backup.service wardroom-backup.timer; do
    install -m 0644 "$HERE/files/$unit" "$STAGE/lib/systemd/system/$unit"
  done
  install -m 0644 "$HERE/files/wardroom-floor.service" "$STAGE/usr/lib/systemd/user/wardroom-floor.service"
  install -m 0644 "$HERE/files/wardroom.desktop" "$STAGE/usr/share/applications/wardroom.desktop"
  install -m 0644 "$STAGE/opt/wardroom/node/LICENSE" "$STAGE/usr/share/doc/wardroom/node-LICENSE"

  for script in postinst prerm postrm; do install -m 0755 "$HERE/debian/$script" "$STAGE/DEBIAN/$script"; done
  # Every directory 0755, including the package root (mktemp makes it 0700).
  find "$STAGE" -type d -exec chmod 0755 {} +
  SIZE=$(du -sk --exclude=DEBIAN "$STAGE" | cut -f1)
  sed -e "s/@VERSION@/$VERSION/" -e "s/@ARCH@/$ARCH/" -e "s/@SIZE@/$SIZE/" "$HERE/debian/control" > "$STAGE/DEBIAN/control"

  OUT="$DIST/wardroom_${VERSION}_${ARCH}.deb"
  dpkg-deb --root-owner-group -Zxz --build "$STAGE" "$OUT" > /dev/null
  rm -rf "$STAGE"
  trap - EXIT
  echo "$OUT"
done
