#!/usr/bin/env bash
# Builds the hub and page, copies the result to where the service runs from,
# and restarts the service if it is installed.
#
#   scripts/deploy.sh
#
# The service runs ~/.local/share/temp-sense/app, a copy, so that work on the
# source (including `npm run build`) never changes the running hub half-way.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
app="${TEMP_SENSE_APP:-$HOME/.local/share/temp-sense/app}"

cd "$root"
npm run build

mkdir -p "$app"
rsync -a --delete dist/ "$app/dist/"

# Runtime packages are copied from the source checkout, then trimmed to the
# ones the hub needs, and only when the lock file has changed. Copying keeps
# the compiled parts (SQLite, serial port) exactly as built and tested here;
# a fresh `npm ci` in the app folder was tried and failed to compile
# better-sqlite3, because without the development packages an old node-gyp
# gets picked up.
if ! cmp -s package-lock.json "$app/package-lock.json" || [ ! -d "$app/node_modules" ]; then
  if [ ! -d node_modules ]; then
    echo "error: run npm install in $root first" >&2
    exit 1
  fi
  rsync -a --delete node_modules/ "$app/node_modules/"
  cp package.json package-lock.json "$app/"
  (cd "$app" && npm prune --omit=dev --ignore-scripts --no-fund --no-audit > /dev/null)
else
  cp package.json "$app/"
fi

git -C "$root" rev-parse --short HEAD > "$app/VERSION" 2> /dev/null || true
if ! git -C "$root" diff --quiet 2> /dev/null; then echo "plus uncommitted changes" >> "$app/VERSION"; fi

# The unit file is part of what is deployed.
unit="$HOME/.config/systemd/user/temp-sense.service"
if [ -f "$unit" ] && ! cmp -s "$root/deploy/temp-sense.service" "$unit"; then
  cp "$root/deploy/temp-sense.service" "$unit"
  systemctl --user daemon-reload
fi

if [ -n "${TEMP_SENSE_NO_RESTART:-}" ]; then
  echo "deployed to $app; not restarted (TEMP_SENSE_NO_RESTART is set)"
elif systemctl --user cat temp-sense.service > /dev/null 2>&1; then
  systemctl --user restart temp-sense.service
  echo "deployed to $app and restarted the service"
else
  echo "deployed to $app (service not installed: scripts/install-service.sh)"
fi
