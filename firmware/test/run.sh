#!/usr/bin/env bash
# Compiles and runs the firmware's protocol tests with the PC's own compiler.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
mkdir -p "$here/../build"
g++ -std=c++17 -Wall -Wextra -Werror -o "$here/../build/test_native" "$here/test_native.cpp"
"$here/../build/test_native"
