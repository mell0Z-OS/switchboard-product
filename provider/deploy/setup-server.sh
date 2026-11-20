#!/bin/sh
# Set up (or upgrade) mell0Z.wardroom on a rented Debian 12/13 server.
# Run as root from inside the unpacked bundle:
#
#   sudo ./setup-server.sh \
#     --hubs-url https://hubs.example.com \
#     --operators you@example.com \
#     --access-team your-team.cloudflareaccess.com \
#     --access-aud <the console's Access application audience tag> \
#     [--tunnel-token <token from the Cloudflare dashboard>]
#
# It installs PostgreSQL, creates the 'wardroom' user and database, puts the
# backend in /opt/mell0z-wardroom, writes /etc/mell0z-wardroom/env, creates
# the release signing key, and starts the backend (on 127.0.0.1 only) and its
# nightly backup. With --tunnel-token it also installs cloudflared, which
# carries both public hostnames to the backend; no port is opened.
#
# Run again with a newer bundle to upgrade: settings, data and the signing
# key are kept. Settings given on the command line replace the stored ones.
set -eu

HERE=$(CDPATH= cd -- "$(dirname "$0")" && pwd)
HUBS_URL=""; OPERATORS=""; ACCESS_TEAM=""; ACCESS_AUD=""; TUNNEL_TOKEN=""
while [ $# -gt 0 ]; do
  case "$1" in
    --hubs-url) HUBS_URL="${2%/}"; shift 2 ;;
    --operators) OPERATORS="$2"; shift 2 ;;
    --access-team) ACCESS_TEAM="$2"; shift 2 ;;
    --access-aud) ACCESS_AUD="$2"; shift 2 ;;
    --tunnel-token) TUNNEL_TOKEN="$2"; shift 2 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

say() { printf '\n== %s\n' "$*"; }
die() { printf 'setup: %s\n' "$*" >&2; exit 1; }
[ "$(id -u)" = 0 ] || die "run it with sudo"
command -v apt-get > /dev/null || die "this needs Debian (12 or 13)"
[ -d /run/systemd/system ] || die "this needs systemd"
[ -x "$HERE/node/bin/node" ] && [ -f "$HERE/app/provider/bin/mell0z-wardroom.mjs" ] || die "run it from inside the unpacked bundle"
ENV=/etc/mell0z-wardroom/env
if [ ! -f "$ENV" ]; then
  [ -n "$HUBS_URL" ] && [ -n "$OPERATORS" ] && [ -n "$ACCESS_TEAM" ] && [ -n "$ACCESS_AUD" ] ||
    die "first setup needs --hubs-url, --operators, --access-team and --access-aud"
  case "$HUBS_URL" in https://*) ;; *) die "--hubs-url must be https://" ;; esac
fi

say "Packages: PostgreSQL and GnuPG"
apt-get update -qq
DEBIAN_FRONTEND=noninteractive apt-get install -y -qq postgresql gnupg ca-certificates curl > /dev/null

say "The wardroom user and its folders"
getent passwd wardroom > /dev/null || useradd --system --user-group --home-dir /var/lib/mell0z-wardroom --no-create-home --shell /usr/sbin/nologin wardroom
install -d -o wardroom -g wardroom -m 0700 /var/lib/mell0z-wardroom /var/lib/mell0z-wardroom/gnupg /var/lib/mell0z-wardroom/backups
install -d -o wardroom -g wardroom -m 0755 /var/lib/mell0z-wardroom/repo

say "Database: role and database 'wardroom' (local socket, no password)"
runuser -u postgres -- psql -qtAc "SELECT 1 FROM pg_roles WHERE rolname = 'wardroom'" | grep -q 1 || runuser -u postgres -- createuser wardroom
runuser -u postgres -- psql -qtAc "SELECT 1 FROM pg_database WHERE datname = 'wardroom'" | grep -q 1 || runuser -u postgres -- createdb -O wardroom wardroom

say "The backend in /opt/mell0z-wardroom"
NEW=/opt/mell0z-wardroom.new
rm -rf "$NEW"
mkdir -p "$NEW"
cp -a "$HERE/node" "$HERE/app" "$HERE/backup.sh" "$HERE/VERSION" "$NEW/"
chown -R root:root "$NEW"
WAS_RUNNING=""
systemctl is-active --quiet mell0z-wardroom.service && WAS_RUNNING=1 && systemctl stop mell0z-wardroom.service
[ -d /opt/mell0z-wardroom ] && rm -rf /opt/mell0z-wardroom.old && mv /opt/mell0z-wardroom /opt/mell0z-wardroom.old
mv "$NEW" /opt/mell0z-wardroom

say "Settings in $ENV"
install -d -m 0755 /etc/mell0z-wardroom
if [ ! -f "$ENV" ]; then
  cat > "$ENV" <<EOF
# mell0Z.wardroom settings. Readable by root and the wardroom user only.
# Values are quoted so both systemd and the shell read them the same way.
DATABASE_URL="postgres://wardroom@/wardroom?host=/var/run/postgresql"
PUBLIC_URL="$HUBS_URL"
ACCESS_TEAM_DOMAIN="$ACCESS_TEAM"
ACCESS_AUD="$ACCESS_AUD"
OPERATOR_EMAILS="$OPERATORS"
REPO_DIR="/var/lib/mell0z-wardroom/repo"
RELEASE_GNUPGHOME="/var/lib/mell0z-wardroom/gnupg"
INSTALL_CODE_DAYS="7"
QUIET_AFTER_MIN="10"
HOST="127.0.0.1"
PORT="7430"
EOF
else
  set_var() { [ -n "$2" ] || return 0; if grep -q "^$1=" "$ENV"; then sed -i "s|^$1=.*|$1=\"$2\"|" "$ENV"; else echo "$1=\"$2\"" >> "$ENV"; fi; }
  set_var PUBLIC_URL "$HUBS_URL"; set_var OPERATOR_EMAILS "$OPERATORS"; set_var ACCESS_TEAM_DOMAIN "$ACCESS_TEAM"; set_var ACCESS_AUD "$ACCESS_AUD"
fi
chown root:wardroom "$ENV"
chmod 0640 "$ENV"

run_as_wardroom() { runuser -u wardroom -- sh -c "set -a; . $ENV; set +a; exec /opt/mell0z-wardroom/node/bin/node /opt/mell0z-wardroom/app/provider/bin/mell0z-wardroom.mjs $*"; }

say "Database tables and the release signing key"
run_as_wardroom migrate
run_as_wardroom release key

say "Services"
install -m 0644 "$HERE/mell0z-wardroom.service" "$HERE/mell0z-wardroom-backup.service" "$HERE/mell0z-wardroom-backup.timer" /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now mell0z-wardroom.service mell0z-wardroom-backup.timer
sleep 2
curl -fsS --max-time 5 http://127.0.0.1:7430/_health > /dev/null || die "the backend did not start: journalctl -u mell0z-wardroom"
rm -rf /opt/mell0z-wardroom.old

if [ -n "$TUNNEL_TOKEN" ]; then
  say "Cloudflare Tunnel"
  if ! command -v cloudflared > /dev/null; then
    mkdir -p --mode=0755 /usr/share/keyrings
    curl -fsSL https://pkg.cloudflare.com/cloudflare-main.gpg -o /usr/share/keyrings/cloudflare-main.gpg
    echo 'deb [signed-by=/usr/share/keyrings/cloudflare-main.gpg] https://pkg.cloudflare.com/cloudflared any main' > /etc/apt/sources.list.d/cloudflared.list
    apt-get update -qq
    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq cloudflared > /dev/null
  fi
  systemctl is-enabled --quiet cloudflared.service 2>/dev/null || cloudflared service install "$TUNNEL_TOKEN"
fi

say "Done: mell0Z.wardroom $(cat /opt/mell0z-wardroom/VERSION) is running on 127.0.0.1:7430"
echo "Signing key and backups: /var/lib/mell0z-wardroom (copy gnupg/ somewhere safe once)."
echo "Next: add packages with"
echo "  sudo runuser -u wardroom -- sh -c 'set -a; . $ENV; set +a; /opt/mell0z-wardroom/node/bin/node /opt/mell0z-wardroom/app/provider/bin/mell0z-wardroom.mjs release add <file.deb>'"
[ -n "$WAS_RUNNING" ] && echo "(Upgraded: the backend was restarted on the new version.)"
exit 0
