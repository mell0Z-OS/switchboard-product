#!/bin/sh
# Build the adsumus Debian packages, one per architecture.
#
#   packaging/build.sh 0.2.0            -> packaging/dist/adsumus_0.2.0_{amd64,arm64}.deb
#                                          packaging/dist/wardroom_0.2.0_all.deb
#
# wardroom_<version>_all.deb is the transitional package: empty, it depends on
# adsumus at the same version. Machines installed before the rename (when the
# product was Wardroom) update by asking for wardroom=<version>, so it is what
# moves them onto adsumus. Add it with every release.
#
# Each package carries its own Node, so a customer installs nothing else. The
# Node builds are downloaded once from nodejs.org into packaging/.cache and
# checked against the hashes pinned below before use.
#
# Then add them to the repository on the backend server:
#   mell0z-adsumus release add packaging/dist/adsumus_0.2.0_amd64.deb   (and arm64, and wardroom_0.2.0_all.deb)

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
  APP="$STAGE/opt/adsumus/app"
  mkdir -p "$STAGE/DEBIAN" "$APP" "$STAGE/opt/adsumus/node/bin" "$STAGE/opt/adsumus/bin" "$STAGE/usr/bin" \
    "$STAGE/lib/systemd/system" "$STAGE/usr/lib/systemd/user" "$STAGE/usr/share/applications" "$STAGE/usr/share/doc/adsumus"

  # Node: the binary and its licence only.
  tar -xJf "$TARBALL" -C "$STAGE" "node-v$NODE_VERSION-linux-$NARCH/bin/node" "node-v$NODE_VERSION-linux-$NARCH/LICENSE"
  mv "$STAGE/node-v$NODE_VERSION-linux-$NARCH/bin/node" "$STAGE/opt/adsumus/node/bin/node"
  mv "$STAGE/node-v$NODE_VERSION-linux-$NARCH/LICENSE" "$STAGE/opt/adsumus/node/LICENSE"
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
    "$STAGE/opt/adsumus/node/bin/node" -e '
      const fs = require("fs"); const [file, v] = process.argv.slice(1);
      const p = JSON.parse(fs.readFileSync(file, "utf8")); p.version = v; fs.writeFileSync(file, JSON.stringify(p, null, 2) + "\n");
    ' "$APP/$pkg/package.json" "$VERSION" 2>/dev/null || sed -i "s/\"version\": \"[^\"]*\"/\"version\": \"$VERSION\"/" "$APP/$pkg/package.json"
  done

  # Commands, services, launcher.
  install -m 0755 "$HERE/files/adsumus-hub" "$STAGE/usr/bin/adsumus-hub"
  install -m 0755 "$HERE/files/adsumus-floor" "$STAGE/usr/bin/adsumus-floor"
  install -m 0755 "$HERE/files/adsumus-open" "$STAGE/usr/bin/adsumus-open"
  install -m 0755 "$HERE/files/adsumus-update" "$STAGE/opt/adsumus/bin/adsumus-update"
  install -m 0755 "$HERE/files/adsumus-migrate-from-wardroom" "$STAGE/opt/adsumus/bin/adsumus-migrate-from-wardroom"
  for unit in adsumus-hub.service adsumus-update.service adsumus-update.timer adsumus-backup.service adsumus-backup.timer; do
    install -m 0644 "$HERE/files/$unit" "$STAGE/lib/systemd/system/$unit"
  done
  install -m 0644 "$HERE/files/adsumus-floor.service" "$STAGE/usr/lib/systemd/user/adsumus-floor.service"
  install -m 0644 "$HERE/files/adsumus.desktop" "$STAGE/usr/share/applications/adsumus.desktop"
  install -D -m 0644 "$HERE/files/adsumus.svg" "$STAGE/usr/share/icons/hicolor/scalable/apps/adsumus.svg"
  install -m 0644 "$STAGE/opt/adsumus/node/LICENSE" "$STAGE/usr/share/doc/adsumus/node-LICENSE"

  for script in postinst prerm postrm; do install -m 0755 "$HERE/debian/$script" "$STAGE/DEBIAN/$script"; done
  # Every directory 0755, including the package root (mktemp makes it 0700).
  find "$STAGE" -type d -exec chmod 0755 {} +
  SIZE=$(du -sk --exclude=DEBIAN "$STAGE" | cut -f1)
  sed -e "s/@VERSION@/$VERSION/" -e "s/@ARCH@/$ARCH/" -e "s/@SIZE@/$SIZE/" "$HERE/debian/control" > "$STAGE/DEBIAN/control"

  OUT="$DIST/adsumus_${VERSION}_${ARCH}.deb"
  dpkg-deb --root-owner-group -Zxz --build "$STAGE" "$OUT" > /dev/null
  rm -rf "$STAGE"
  trap - EXIT
  echo "$OUT"
done

# The transitional wardroom package (see the top of this file).
STAGE=$(mktemp -d)
trap 'rm -rf "$STAGE"' EXIT
mkdir -p "$STAGE/DEBIAN" "$STAGE/usr/share/doc/wardroom"
printf 'Wardroom is now Adsumus. This package only moves a machine installed\nas wardroom onto the adsumus package; the next update removes it.\n' > "$STAGE/usr/share/doc/wardroom/README"
cat > "$STAGE/DEBIAN/control" <<CONTROL
Package: wardroom
Version: $VERSION
Architecture: all
Maintainer: mell0Z.adsumus <releases@adsumus.invalid>
Depends: adsumus (= $VERSION)
Section: oldlibs
Priority: optional
Description: transitional package: Wardroom is now Adsumus
 Wardroom was renamed Adsumus on 21 November 2026. This empty package moves
 a machine installed as wardroom onto the adsumus package, which carries its
 settings, data and services over. It can be removed afterwards.
CONTROL
find "$STAGE" -type d -exec chmod 0755 {} +
OUT="$DIST/wardroom_${VERSION}_all.deb"
dpkg-deb --root-owner-group -Zxz --build "$STAGE" "$OUT" > /dev/null
rm -rf "$STAGE"
trap - EXIT
echo "$OUT"
