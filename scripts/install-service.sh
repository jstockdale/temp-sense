#!/usr/bin/env bash
# Installs the temp-sense hub as a systemd user service that starts at boot.
#
#   scripts/install-service.sh            install and start
#   scripts/install-service.sh remove     stop and remove the service
#                                         (leaves the app and the history in place)
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
unit="$HOME/.config/systemd/user/temp-sense.service"

if [ "${1:-}" = "remove" ]; then
  systemctl --user disable --now temp-sense.service 2> /dev/null || true
  rm -f "$unit"
  systemctl --user daemon-reload
  echo "service removed. The app and history are still in ~/.local/share/temp-sense"
  exit 0
fi

"$root/scripts/deploy.sh"
mkdir -p "$(dirname "$unit")" "$HOME/.local/share/temp-sense/data"
cp "$root/deploy/temp-sense.service" "$unit"
systemctl --user daemon-reload
systemctl --user enable --now temp-sense.service

# Without lingering, a user service only runs while you are logged in.
if [ "$(loginctl show-user "$USER" -p Linger --value 2> /dev/null)" != "yes" ]; then
  loginctl enable-linger "$USER" || echo "note: could not enable lingering; the hub will only run while you are logged in"
fi

systemctl --user --no-pager --lines=0 status temp-sense.service || true
