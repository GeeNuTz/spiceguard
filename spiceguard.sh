#!/usr/bin/env sh
# SpiceGuard launcher for Linux and macOS.
command -v node >/dev/null 2>&1 || { echo "SpiceGuard needs Node.js 20 or newer"; exit 1; }
exec node "$(dirname "$0")/src/spiceguard.mjs" "$@"
