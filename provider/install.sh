#!/bin/sh
# Switchboard installer, served by mell0Z.switchboard at /install.sh.
#
# The hub, on the machine that will keep the staff list:
#   curl -fsSL @BACKEND@/install.sh | sudo sh -s -- hub --code XXXXX-XXXXX-XXXXX-XXXXX-XXXXX
#
# A floor, on every other machine (the Staff page prints this line with a code):
#   curl -fsSL @BACKEND@/install.sh | sudo sh -s -- floor --hub http://<hub>:7420 --code XXXXXXXX
#
# Adds the signed switchboard package source, installs the package, and sets this
# machine up in the role asked for. Nothing else on the machine is changed.
set -eu

BACKEND="@BACKEND@"
ROLE="${1:-}"
[ $# -gt 0 ] && shift
CODE=""; HUB=""; FOR_USER="${SUDO_USER:-}"
while [ $# -gt 0 ]; do
  case "$1" in
    --code) CODE="${2:-}"; shift 2 ;;
    --hub) HUB="${2:-}"; shift 2 ;;
    --user) FOR_USER="${2:-}"; shift 2 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

say() { printf '\n== %s\n' "$*"; }
die() { printf 'switchboard: %s\n' "$*" >&2; exit 1; }

case "$ROLE" in hub|floor) ;; *) die "say which role: hub or floor (see the top of this script)" ;; esac
[ "$(id -u)" = 0 ] || die "run it with sudo"
command -v apt-get > /dev/null || die "this installer needs a Debian-based system (Debian, Ubuntu, Mint, Raspberry Pi OS)"
[ -d /run/systemd/system ] || die "this installer needs systemd"
ARCH=$(dpkg --print-architecture)
case "$ARCH" in amd64|arm64) ;; *) die "no switchboard package for $ARCH yet (amd64 and arm64 only)" ;; esac
case "$BACKEND" in
  https://*) INSECURE="" ;;
  http://*) INSECURE=1; echo "switchboard: WARNING: $BACKEND is plain http. Use this only for testing." ;;
  *) die "installer was served without a backend address" ;;
esac

say "Adding the switchboard package source"
install -d -m 0755 /etc/apt/keyrings
curl -fsSL "$BACKEND/repo/switchboard.asc" -o /etc/apt/keyrings/switchboard.asc
chmod 0644 /etc/apt/keyrings/switchboard.asc
cat > /etc/apt/sources.list.d/switchboard.list <<EOF
deb [signed-by=/etc/apt/keyrings/switchboard.asc] $BACKEND/repo stable main
deb [signed-by=/etc/apt/keyrings/switchboard.asc] $BACKEND/repo pilot main
EOF
apt-get update -o Dir::Etc::sourcelist=/etc/apt/sources.list.d/switchboard.list -o Dir::Etc::sourceparts=- -o APT::Get::List-Cleanup=0 -qq

install -d -m 0755 /etc/switchboard

if [ "$ROLE" = hub ]; then
  say "Installing the hub"
  # Start on the stable release; the hub moves to its own channel's version on its first update.
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq -t stable switchboard
  echo hub > /etc/switchboard/role
  umask 022
  printf 'SWITCHBOARD_BACKEND=%s\nSWITCHBOARD_INSECURE_BACKEND=%s\n' "$BACKEND" "$INSECURE" > /etc/switchboard/hub.env
  if [ -n "$CODE" ]; then
    say "Enrolling with your provider"
    switchboard-hub enrol --backend "$BACKEND" --code "$CODE"
  fi
  systemctl enable --now switchboard-hub.service switchboard-update.timer switchboard-backup.timer
  # The hub's screens, where the i2c and gpio groups exist (Raspberry Pi OS); systemd will not start the unit without
  # them. On their own line, and allowed to fail: a screen fault must not stop the install before the setup link.
  if getent group i2c > /dev/null && getent group gpio > /dev/null; then systemctl enable --now switchboard-display.service || true; fi
  ADDR=$(hostname -I 2>/dev/null | awk '{print $1}')
  echo "http://${ADDR:-localhost}:7420" > /etc/switchboard/hub-url
  say "Finish setting up in your browser"
  switchboard-hub setup-link --host "${ADDR:-localhost}"
  exit 0
fi

# floor
[ -n "$HUB" ] && [ -n "$CODE" ] || die "a floor needs --hub and --code (copy the line from the Staff page)"
[ -n "$FOR_USER" ] && [ "$FOR_USER" != root ] || die "say whose agents this floor reports: --user <name> (not root)"
getent passwd "$FOR_USER" > /dev/null || die "no user named $FOR_USER"
HUB=${HUB%/}

say "Installing the floor service, on the hub's version"
VERSION=$(curl -fsS --max-time 10 "$HUB/_health" | sed -n 's/.*"version":"\([0-9.]*\)".*/\1/p')
[ -n "$VERSION" ] || die "could not reach the hub at $HUB"
# (apt-cache show exits 0 for a missing version, so look the version up in madison's list.)
apt-cache madison switchboard 2>/dev/null | awk -F'|' '{gsub(/ /, "", $2); print $2}' | grep -qxF "$VERSION" || die "no package published for the hub's version $VERSION"
DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --allow-downgrades "switchboard=$VERSION"
echo floor > /etc/switchboard/role
echo "$HUB" > /etc/switchboard/hub-url

say "Joining the hub as $FOR_USER"
runuser -u "$FOR_USER" -- env HOME="$(getent passwd "$FOR_USER" | cut -d: -f6)" switchboard-floor join --hub "$HUB" --code "$CODE"
loginctl enable-linger "$FOR_USER"
systemctl --user -M "$FOR_USER@" daemon-reload
systemctl --user -M "$FOR_USER@" enable switchboard-floor.service
# restart, not start: a machine joining again must pick up its new address and token.
systemctl --user -M "$FOR_USER@" restart switchboard-floor.service
systemctl enable --now switchboard-update.timer
say "Done. This machine is now a floor of $HUB. It appears on the Staff page within a minute."
