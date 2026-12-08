#!/bin/sh
# Turn a fresh Raspberry Pi 5 into a Switchboard hub ready to box and ship.
# Run on your own machine; it works on the Pi over SSH.
#
#   packaging/provision-pi.sh <user>@<pi address> https://<hubs hostname> \
#     --tls-host <customer hostname> --tls-cert <certificate> --tls-key <key> [--ship <token>] [--no-discovery]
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
#   5. sets up the I2C bus for the hub's screens (400 kHz, the screen
#      multiplexer's reset line held high, i2c-dev loaded) in config.txt and
#      /etc/modules; it takes effect at the customer's first boot
#   6. makes a setup link that works for 30 days
#   7. removes this SSH key and turns SSH off: you keep no way into the
#      customer's hub (--keep-ssh skips this, for testing only)
#   8. writes a card for the box to packaging/cards/ (it holds the setup link:
#      print it, put it in the box, delete the file)
#
# The customer then plugs in power and a network cable, opens the link on the
# card, and enters the install code they were sent for their tenant.
set -eu

TARGET=""
BACKEND=""
KEEP_SSH=""
SHIP=""
TLS_HOST=""
TLS_CERT=""
TLS_KEY=""
NO_DISCOVERY=""
INSECURE_HTTP=""
while [ $# -gt 0 ]; do
  case "$1" in
    --keep-ssh) KEEP_SSH=1; shift ;;
    --ship) SHIP="${2:?--ship needs the token from the tenant page}"; shift 2 ;;
    --tls-host) TLS_HOST="${2:?--tls-host needs a hostname}"; shift 2 ;;
    --tls-cert) TLS_CERT="${2:?--tls-cert needs a certificate file}"; shift 2 ;;
    --tls-key) TLS_KEY="${2:?--tls-key needs a private key file}"; shift 2 ;;
    --no-discovery) NO_DISCOVERY=1; shift ;;
    --insecure-http) INSECURE_HTTP=1; shift ;;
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
[ -n "$TARGET" ] && [ -n "$BACKEND" ] || { echo "usage: provision-pi.sh <user>@<pi address> https://<hubs hostname> --tls-host <hostname> --tls-cert <file> --tls-key <file> [--ship <token>] [--no-discovery]" >&2; exit 2; }
if [ -n "$INSECURE_HTTP" ]; then
  [ -n "$KEEP_SSH" ] && [ -z "$TLS_HOST$TLS_CERT$TLS_KEY" ] || { echo "--insecure-http is only for --keep-ssh testing without TLS options" >&2; exit 2; }
  TLS_HOST=switchboard.local
else
  [ -n "$TLS_HOST" ] && [ -n "$TLS_CERT" ] && [ -n "$TLS_KEY" ] || { echo "customer setup requires --tls-host, --tls-cert and --tls-key" >&2; exit 2; }
  case "$TLS_HOST" in *[!A-Za-z0-9.-]*|.*|-*|*.) echo "invalid TLS hostname" >&2; exit 2 ;; esac
  [ -r "$TLS_CERT" ] && [ -r "$TLS_KEY" ] || { echo "cannot read TLS certificate or key" >&2; exit 2; }
  openssl x509 -in "$TLS_CERT" -noout -checkend 0 >/dev/null || { echo "TLS certificate is invalid or expired" >&2; exit 2; }
  openssl x509 -in "$TLS_CERT" -noout -checkhost "$TLS_HOST" | grep -q 'does match certificate' || { echo "TLS certificate does not match hostname" >&2; exit 2; }
  CERT_PUB=$(openssl x509 -in "$TLS_CERT" -pubkey -noout)
  KEY_PUB=$(openssl pkey -in "$TLS_KEY" -pubout -passin pass: 2>/dev/null) || { echo "TLS key must be readable and unencrypted" >&2; exit 2; }
  [ "$CERT_PUB" = "$KEY_PUB" ] || { echo "TLS certificate and key do not match" >&2; exit 2; }
fi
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
if [ -z "$INSECURE_HTTP" ]; then
  echo "== Installing customer TLS certificate and key"
  pi 'sudo install -d -o switchboard -g switchboard -m 0700 /etc/switchboard/tls'
  pi 'sudo sh -c "umask 077; cat > /etc/switchboard/tls/cert.pem; chown switchboard:switchboard /etc/switchboard/tls/cert.pem"' < "$TLS_CERT"
  pi 'sudo sh -c "umask 077; cat > /etc/switchboard/tls/key.pem; chown switchboard:switchboard /etc/switchboard/tls/key.pem"' < "$TLS_KEY"
  pi 'printf "%s\n" "SWITCHBOARD_TLS_CERT=/etc/switchboard/tls/cert.pem" "SWITCHBOARD_TLS_KEY=/etc/switchboard/tls/key.pem" | sudo tee -a /etc/switchboard/hub.env >/dev/null'
  SCHEME=https
else
  SCHEME=http
fi
pi "echo '$SCHEME://$TLS_HOST:7420' | sudo tee /etc/switchboard/hub-url >/dev/null"
if [ -n "$NO_DISCOVERY" ]; then
  pi 'echo SWITCHBOARD_DISCOVERY=0 | sudo tee -a /etc/switchboard/hub.env >/dev/null'
fi

if [ -n "$SHIP" ]; then
  echo "== Box token, so the hub can email this tenant from first plug-in"
  pi "printf '%s\n' 'SWITCHBOARD_SHIP_TOKEN=$SHIP' | sudo tee -a /etc/switchboard/hub.env >/dev/null"
fi
pi 'sudo chown root:switchboard /etc/switchboard/hub.env && sudo chmod 0640 /etc/switchboard/hub.env'

echo "== Setting up the bus for the hub's screens"
pi 'sudo sh -s /boot/firmware/config.txt /etc/modules' <<'EOF'
set -eu
CONFIG=$1 MODULES=$2
[ -f "$CONFIG" ] || { echo "   no $CONFIG" >&2; exit 1; }
NEW=$(mktemp)
trap 'rm -f "$NEW"' EXIT
# A line in config.txt only applies where its section does: lines before the first
# [filter], and lines under [all], apply to every board; the rest only to the
# boards the filter names (an i2c_arm line under [pi4] is no use on a Pi 5).
# 400 kHz on the ARM I2C bus, replacing any i2c_arm line in an unconditional
# section. Lines under other filters are left alone.
BUS=dtparam=i2c_arm=on,i2c_arm_baudrate=400000
awk -v bus="$BUS" 'BEGIN { all = 1 }
  /^\[/ { h = $0; sub(/[ \t\r]+$/, "", h); all = (h == "[all]") }
  all && /^dtparam=i2c_arm=/ { print bus; next }
  { print }' "$CONFIG" > "$NEW"
present() { # is this exact line in an unconditional section of $NEW?
  awk -v want="$1" 'BEGIN { all = 1 }
    /^\[/ { h = $0; sub(/[ \t\r]+$/, "", h); all = (h == "[all]"); next }
    all && $0 == want { found = 1 }
    END { exit !found }' "$NEW"
}
add() { # a line at the end of the file, under [all] and not under whatever filter the file ends in
  present "$1" && return 0
  [ -z "$(tail -c1 "$NEW")" ] || echo >> "$NEW"
  [ "$(grep '^\[' "$NEW" | tail -n 1)" = "[all]" ] || echo "[all]" >> "$NEW"
  echo "$1" >> "$NEW"
}
add "$BUS"
# GPIO17 is the screen multiplexer's reset: an output, driven high from the start of boot.
add gpio=17=op,dh
if cmp -s "$CONFIG" "$NEW"; then
  echo "   $CONFIG is already set up"
else
  BACKUP="$CONFIG.bak-$(date +%F)-switchboard"
  [ -e "$BACKUP" ] || cp "$CONFIG" "$BACKUP"
  cat "$NEW" > "$CONFIG"
  echo "   $CONFIG updated (the old one is $BACKUP)"
fi
if [ -f "$MODULES" ] && grep -qx i2c-dev "$MODULES"; then
  echo "   $MODULES already loads i2c-dev"
else
  [ -z "$(tail -c1 "$MODULES" 2>/dev/null)" ] || echo >> "$MODULES"
  echo i2c-dev >> "$MODULES"
  echo "   $MODULES now loads i2c-dev"
fi
EOF

echo "== Clearing preparation-network observations"
pi 'sudo systemctl stop switchboard-hub.service && sudo switchboard-hub prepare-shipment'

echo "== Setup link for the card (30 days)"
LINK=$(pi "sudo switchboard-hub setup-link --host '$TLS_HOST' --days 30" | sed -n 's/^ *\(http[^ ]*setup#[^ ]*\)$/\1/p')
[ -n "$LINK" ] || { echo "no setup link came back" >&2; exit 1; }
UNTIL=$(date -d '+30 days' +%Y-%m-%d)

CARD="$HERE/cards/switchboard-$SERIAL.txt"
umask 077
cat > "$CARD" <<EOF
SWITCHBOARD HUB                                   serial $SERIAL

Setting it up

1. Connect the box to a compatible powered PoE switch or injector. Use only
   the power method allowed by the fitted PoE HAT's instructions.
2. Wait two minutes. If there is no sign of power, check the switch or
   injector, its PoE budget and the cable. The setup page opening means the
   hub is ready for you.
3. On a computer on the same network, open this link (it works once, until $UNTIL):

   $LINK

4. Enter the install code from your welcome email, then create your account.

Until that is done, Switchboard emails the address you gave us about what it found
and anything still in the way. Those messages stop once setup is finished.

If the link does not open, check that this computer can reach $TLS_HOST:7420,
your network resolves that hostname to this hub, and its certificate is trusted.
Your network administrator can find the hub's address in DHCP and correct DNS
for $TLS_HOST; do not replace the hostname with an IP that the certificate
does not cover.
Check with your network administrator if client isolation blocks access. If the
link expires, attach a screen and keyboard and run sudo switchboard-hub setup-link
--host $TLS_HOST, or contact support. Never share the link or bypass certificate
warnings. We cannot sign in to your hub without your permission.
EOF
if command -v qrencode >/dev/null 2>&1; then
  printf '\nSetup link QR code (keep private):\n\n' >> "$CARD"
  printf '%s' "$LINK" | qrencode -t UTF8 >> "$CARD"
else
  echo "   qrencode is not installed; the card has the link but no QR code" >&2
fi
echo "   card written: $CARD (print it for the box, then delete the file)"

if [ -z "$KEEP_SSH" ]; then
  echo "== Removing our way in"
  pi 'rm -f ~/.ssh/authorized_keys; sudo systemctl disable --now ssh.service ssh.socket 2>/dev/null || sudo systemctl disable --now ssh.service' || true
  echo "   SSH is off and this key is gone. To work on the Pi again, use a keyboard and screen."
else
  echo "== Keeping SSH (--keep-ssh): do not ship it like this"
fi
echo "Done. Serial $SERIAL is ready to box; the hub starts at its next boot."
