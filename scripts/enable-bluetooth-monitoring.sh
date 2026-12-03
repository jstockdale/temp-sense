#!/usr/bin/env bash
# Lets the hub receive every Bluetooth broadcast, by switching on BlueZ's
# advertisement-monitor interface. Needs sudo; restarts the Bluetooth service,
# so connected Bluetooth devices drop for a few seconds.
#
#   scripts/enable-bluetooth-monitoring.sh           make the changes
#   scripts/enable-bluetooth-monitoring.sh undo      put the original file back
#
# It changes three lines of /etc/bluetooth/main.conf and keeps the original as
# main.conf.before-temp-sense:
#
#   [General] Experimental = true        exposes org.bluez.AdvertisementMonitorManager1
#   [LE] ScanIntervalAdvMonitor=96       the monitor's scan: every 60 ms ...
#   [LE] ScanWindowAdvMonitor=96         ... listening for all 60 ms of it
#
# The scan values are in units of 0.625 ms. BlueZ's own default listens for
# 30 ms in every 60; measured with a sensor sending a new reading every 2 s,
# that caught 91 of 93 readings, and listening continuously caught 153 of 153.
# bluetoothd 5.85 logs "Unknown key ScanIntervalAdvMonitor" for these two
# lines and applies them all the same (checked in the controller's scan
# parameters with btmon).
set -euo pipefail

conf=/etc/bluetooth/main.conf
backup=$conf.before-temp-sense

if [ "${1:-}" = "undo" ]; then
  if [ ! -e "$backup" ]; then
    echo "nothing to undo: $backup does not exist" >&2
    exit 1
  fi
  sudo cp -a "$backup" "$conf"
  sudo systemctl restart bluetooth
  echo "restored $conf and restarted bluetooth"
  exit 0
fi

[ -e "$backup" ] || sudo cp -a "$conf" "$backup"

# Each edit only touches the stock commented-out line, so a file someone has
# already customised is left alone and reported instead.
change() { # <stock line> <new line>
  if grep -qxF "$2" "$conf"; then
    return
  elif grep -qxF "$1" "$conf"; then
    sudo sed -i "s|^$1\$|$2|" "$conf"
  else
    echo "note: could not find '$1' in $conf; add '$2' by hand" >&2
  fi
}
change '#Experimental = false' 'Experimental = true'
change '#ScanIntervalAdvMonitor=' 'ScanIntervalAdvMonitor=96'
change '#ScanWindowAdvMonitor=' 'ScanWindowAdvMonitor=96'

sudo systemctl restart bluetooth
echo "changed (diff against the original):"
diff "$backup" "$conf" || true
