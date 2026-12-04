#!/bin/sh
# Turn a fresh Raspberry Pi 5 into a Switchboard hub ready to box and ship.
# Run on your own machine; it works on the Pi over SSH.
#
#   packaging/provision-pi.sh <user>@<pi address> https://<hubs hostname> [--keep-ssh] [--ship <token>]
#
# The Pi must run 64-bit Raspberry Pi OS Lite (Debian 13), reachable by SSH
# with a key and passwordless sudo, as Raspberry Pi Imager sets it up.
#
# What it does:
#   1. checks it really is a Pi 5 on 64-bit Raspberry Pi OS, with no Switchboard yet
#   2. names it 'switchboard', so the customer finds it at switchboard.local
#   3. installs the hub from the backend, without enrolling it
#   4. with --ship, stores that tenant's box token so the hub can email them
#      from the moment it is plugged in
#   5. makes a setup link that works for 30 days
#   6. removes this SSH key and turns SSH off: you keep no way into the
#      customer's hub (--keep-ssh skips this, for testing only)
#   7. writes a card for the box to packaging/cards/ (it holds the setup link:
#      print it, put it in the box, delete the file)
#
# The customer then plugs in power and a network cable, opens the link on the
# card, and enters the install code they were sent for their tenant.
set -eu

TARGET=""
BACKEND=""
KEEP_SSH=""
SHIP=""
while [ $# -gt 0 ]; do
  case "$1" in
    --keep-ssh) KEEP_SSH=1; shift ;;
    --ship) SHIP="${2:?--ship needs the token from the tenant page}"; shift 2 ;;
    --) shift; break ;;
    -*) echo "unknown option: $1" >&2; exit 2 ;;
    *)
      if [ -z "$TARGET" ]; then TARGET=$1; shift
      elif [ -z "$BACKEND" ]; then BACKEND=$1; shift
      else echo "unexpected argument: $1" >&2; exit 2
      fi
      ;;
  esac
done
[ -n "$TARGET" ] && [ -n "$BACKEND" ] || { echo "usage: provision-pi.sh <user>@<pi address> https://<hubs hostname> [--keep-ssh] [--ship <token>]" >&2; exit 2; }
if [ -n "$SHIP" ]; then
  case "$SHIP" in
    *[!A-Za-z0-9_-]*|"") echo "--ship token is not a token from the tenant page" >&2; exit 2 ;;
  esac
  [ "${#SHIP}" -ge 20 ] && [ "${#SHIP}" -le 200 ] || { echo "--ship token is not a token from the tenant page" >&2; exit 2; }
fi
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
  if dpkg-query -W switchboard >/dev/null 2>&1; then echo "switchboard=installed"; else echo "switchboard=none"; fi
  sudo -n true && echo "sudo=ok" || echo "sudo=no"')
echo "$CHECK" | sed 's/^/   /'
get() { echo "$CHECK" | sed -n "s/^$1=//p"; }
case "$(get model)" in "Raspberry Pi 5"*) ;; *) echo "not a Raspberry Pi 5" >&2; exit 1 ;; esac
[ "$(get arch)" = arm64 ] || { echo "needs 64-bit Raspberry Pi OS" >&2; exit 1; }
[ "$(get switchboard)" = none ] || { echo "Switchboard is already on this Pi; start from a fresh card" >&2; exit 1; }
[ "$(get sudo)" = ok ] || { echo "the SSH user needs passwordless sudo" >&2; exit 1; }
SERIAL=$(get serial)

echo "== Naming it switchboard"
pi 'set -e
  # /etc/hosts first, so sudo can still resolve the machine once it is renamed.
  if grep -q "^127.0.1.1" /etc/hosts; then sudo sed -i "s/^127.0.1.1.*/127.0.1.1\tswitchboard/" /etc/hosts; else echo "127.0.1.1	switchboard" | sudo tee -a /etc/hosts >/dev/null; fi
  sudo hostnamectl set-hostname switchboard
  # Raspberry Pi OS resets the name from cloud-init at boot unless told too.
  if [ -f /boot/firmware/user-data ] && grep -q "^hostname:" /boot/firmware/user-data; then sudo sed -i "s/^hostname:.*/hostname: switchboard/" /boot/firmware/user-data; fi
  sudo systemctl restart avahi-daemon 2>/dev/null || true'

echo "== Installing the hub"
pi "curl -fsSL '$BACKEND/install.sh' | sudo sh -s -- hub" | sed 's/^/   /' | grep -v "Open this link\|/setup#"
pi 'echo http://switchboard.local:7420 | sudo tee /etc/switchboard/hub-url >/dev/null'

if [ -n "$SHIP" ]; then
  echo "== Box token, so the hub can email this tenant from first plug-in"
  pi "printf '%s\n' 'SWITCHBOARD_SHIP_TOKEN=$SHIP' | sudo tee -a /etc/switchboard/hub.env >/dev/null && sudo systemctl restart switchboard-hub.service"
fi

echo "== Setup link for the card (30 days)"
LINK=$(pi 'sudo switchboard-hub setup-link --host switchboard.local --days 30' | sed -n 's/^ *\(http[^ ]*setup#[^ ]*\)$/\1/p')
[ -n "$LINK" ] || { echo "no setup link came back" >&2; exit 1; }
UNTIL=$(date -d '+30 days' +%Y-%m-%d)

CARD="$HERE/cards/switchboard-$SERIAL.txt"
umask 077
cat > "$CARD" <<EOF
SWITCHBOARD HUB                                   serial $SERIAL

Setting it up

1. Plug this box into your router with the network cable, then into power.
2. Wait two minutes. It looks at the network on its own.
3. On a computer on the same network, open this link (it works once, until $UNTIL):

   $LINK

4. Enter the install code from your welcome email, then create your account.

Until that is done, Switchboard emails the address you gave us about what it found
and anything still in the way. Those messages stop once setup is finished.

If the link does not open, try http://switchboard.local:7420 and ask us for a new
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
