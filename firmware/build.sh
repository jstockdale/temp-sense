#!/usr/bin/env bash
# Builds the firmware for the Seeed XIAO nRF52840 and writes
# firmware/build/temp_sense.uf2 (drag-and-drop) and temp_sense.zip (USB upload).
#
#   firmware/build.sh            build
#   firmware/build.sh upload     build, then upload over USB to the first XIAO found
#
# Needs arduino-cli with the "Seeeduino:nrf52" core, and adafruit-nrfutil.
# See README.md, "Building the firmware".
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
sketch="$here/temp_sense"
out="$here/build"
fqbn="${FQBN:-Seeeduino:nrf52:xiaonRF52840}"

# The core's build recipes call `python` and `adafruit-nrfutil` by bare name.
# A virtualenv that holds adafruit-nrfutil provides both.
tools_venv="${TEMP_SENSE_VENV:-$HOME/.local/share/temp-sense-tools/venv}"
if [ -d "$tools_venv/bin" ]; then
  PATH="$tools_venv/bin:$PATH"
fi
PATH="$HOME/.local/bin:$PATH"

for tool in arduino-cli adafruit-nrfutil python; do
  if ! command -v "$tool" > /dev/null; then
    echo "error: $tool not found on PATH (see README.md, Building the firmware)" >&2
    exit 1
  fi
done

core_dir="$(ls -d "$HOME"/.arduino15/packages/Seeeduino/hardware/nrf52/*/ 2> /dev/null | sort -V | tail -1)"
if [ -z "$core_dir" ]; then
  echo "error: the Seeeduino:nrf52 core is not installed" >&2
  exit 1
fi

arduino-cli compile --fqbn "$fqbn" --warnings all --build-path "$out/work" \
  --output-dir "$out" "$sketch"

# The core only converts to UF2 for one of its other boards, so do it here.
# 0xADA52840 is the UF2 family id the XIAO's bootloader accepts.
python "$core_dir/tools/uf2conv/uf2conv.py" -f 0xADA52840 -c \
  -o "$out/temp_sense.uf2" "$out/temp_sense.ino.hex"
cp "$out/temp_sense.ino.zip" "$out/temp_sense.zip"

echo
echo "built: $out/temp_sense.uf2"

if [ "${1:-}" = "upload" ]; then
  port="${PORT:-$(arduino-cli board list | awk '/XIAO nRF52840|Seeeduino:nrf52/ {print $1; exit}')}"
  if [ -z "$port" ]; then
    echo "error: no XIAO found. Plug it in, or set PORT=/dev/ttyACM0" >&2
    exit 1
  fi
  arduino-cli upload --fqbn "$fqbn" --port "$port" --input-dir "$out"
fi
