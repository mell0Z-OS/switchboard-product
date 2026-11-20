#!/bin/sh
# Turn a fresh Raspberry Pi 5 into a Wardroom hub ready to box and ship.
# Run on your own machine; it works on the Pi over SSH.
#
#   packaging/provision-pi.sh <user>@<pi address> https://<hubs hostname> [--keep-ssh]
#
# The Pi must run 64-bit Raspberry Pi OS Lite (Debian 13), reachable by SSH
# with a key and passwordless sudo, as Raspberry Pi Imager sets it up.
#
# What it does:
#   1. checks it really is a Pi 5 on 64-bit Raspberry Pi OS, with no Wardroom yet
#   2. names it 'wardroom', so the customer finds it at wardroom.local
#   3. installs the hub from the backend, without enrolling it
#   4. makes a setup link that works for 30 days
#   5. removes this SSH key and turns SSH off: you keep no way into the
#      customer's hub (--keep-ssh skips this, for testing only)
#   6. writes a card for the box to packaging/cards/ (it holds the setup link:
#      print it, put it in the box, delete the file)
#
# The customer then plugs in power and a network cable, opens the link on the
# card, and enters the install code they were sent for their tenant.
set -eu

TARGET="${1:?usage: provision-pi.sh <user>@<pi address> https://<hubs hostname> [--keep-ssh]}"
BACKEND="${2:?usage: provision-pi.sh <user>@<pi address> https://<hubs hostname> [--keep-ssh]}"
KEEP_SSH=""
[ "${3:-}" = "--keep-ssh" ] && KEEP_SSH=1
BACKEND=${BACKEND%/}
case "$BACKEND" in https://*) ;; http://*) echo "WARNING: $BACKEND is plain http; use this only for testing." ;; *) echo "the backend must be an http(s) address" >&2; exit 2 ;; esac

HERE=$(CDPATH= cd -- "$(dirname "$0")" && pwd)
mkdir -p "$HERE/cards"
pi() { ssh -o BatchMode=yes -o ConnectTimeout=10 "$TARGET" "$@"; }

echo "== Checking the Pi"
CHECK=$(pi 'set -e
  model=$(tr -d "\0" < /proc/device-tree/model 2>/dev/null || true)
  echo "model=$model"
  echo "arch=$(dpkg --print-architecture)"
  . /etc/os-release; echo "os=$PRETTY_NAME"
  echo "serial=$(tr -d "\0" < /proc/device-tree/serial-number 2>/dev/null || hostname)"
  if dpkg-query -W wardroom >/dev/null 2>&1; then echo "wardroom=installed"; else echo "wardroom=none"; fi
  sudo -n true && echo "sudo=ok" || echo "sudo=no"')
echo "$CHECK" | sed 's/^/   /'
get() { echo "$CHECK" | sed -n "s/^$1=//p"; }
case "$(get model)" in "Raspberry Pi 5"*) ;; *) echo "not a Raspberry Pi 5" >&2; exit 1 ;; esac
[ "$(get arch)" = arm64 ] || { echo "needs 64-bit Raspberry Pi OS" >&2; exit 1; }
[ "$(get wardroom)" = none ] || { echo "Wardroom is already on this Pi; start from a fresh card" >&2; exit 1; }
[ "$(get sudo)" = ok ] || { echo "the SSH user needs passwordless sudo" >&2; exit 1; }
SERIAL=$(get serial)

echo "== Naming it wardroom"
pi 'set -e
  # /etc/hosts first, so sudo can still resolve the machine once it is renamed.
  if grep -q "^127.0.1.1" /etc/hosts; then sudo sed -i "s/^127.0.1.1.*/127.0.1.1\twardroom/" /etc/hosts; else echo "127.0.1.1	wardroom" | sudo tee -a /etc/hosts >/dev/null; fi
  sudo hostnamectl set-hostname wardroom
  # Raspberry Pi OS resets the name from cloud-init at boot unless told too.
  if [ -f /boot/firmware/user-data ] && grep -q "^hostname:" /boot/firmware/user-data; then sudo sed -i "s/^hostname:.*/hostname: wardroom/" /boot/firmware/user-data; fi
  sudo systemctl restart avahi-daemon 2>/dev/null || true'

echo "== Installing the hub"
pi "curl -fsSL '$BACKEND/install.sh' | sudo sh -s -- hub" | sed 's/^/   /' | grep -v "Open this link\|/setup#"
pi 'echo http://wardroom.local:7420 | sudo tee /etc/wardroom/hub-url >/dev/null'

echo "== Setup link for the card (30 days)"
LINK=$(pi 'sudo wardroom-hub setup-link --host wardroom.local --days 30' | sed -n 's/^ *\(http[^ ]*setup#[^ ]*\)$/\1/p')
[ -n "$LINK" ] || { echo "no setup link came back" >&2; exit 1; }
UNTIL=$(date -d '+30 days' +%Y-%m-%d)

CARD="$HERE/cards/wardroom-$SERIAL.txt"
umask 077
cat > "$CARD" <<EOF
WARDROOM HUB                                   serial $SERIAL

Setting it up

1. Plug this box into your router with the network cable, then into power.
2. Wait two minutes.
3. On a computer on the same network, open this link (it works once, until $UNTIL):

   $LINK

4. Enter the install code from your welcome email, then create your account.

If the link does not open, try http://wardroom.local:7420 and ask us for a new
link. We cannot sign in to your hub: only you can, and only you can let us help.
EOF
echo "   card written: $CARD (print it for the box, then delete the file)"

if [ -z "$KEEP_SSH" ]; then
  echo "== Removing our way in"
  pi 'rm -f ~/.ssh/authorized_keys; sudo systemctl disable --now ssh.service ssh.socket 2>/dev/null || sudo systemctl disable --now ssh.service' || true
  echo "   SSH is off and this key is gone. To work on the Pi again, use a keyboard and screen."
else
  echo "== Keeping SSH (--keep-ssh): do not ship it like this"
fi
echo "Done. Serial $SERIAL is ready to box."
