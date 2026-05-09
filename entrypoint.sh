#!/usr/bin/env bash
set -euo pipefail

# Persistent state directory (SQLite lands here in Phase 3)
mkdir -p /data

# X server + window manager
export DISPLAY="${DISPLAY:-:99}"
export HOME="${HOME:-/root}"

# Xvfb on :99, 1920x1080x24, no TCP listener, allow non-root clients
Xvfb "${DISPLAY}" -screen 0 1920x1080x24 -nolisten tcp -ac &
XVFB_PID=$!

# Wait until the display answers. xdpyinfo is in x11-utils.
for i in 1 2 3 4 5 6 7 8 9 10; do
  if xdpyinfo -display "${DISPLAY}" >/dev/null 2>&1; then
    break
  fi
  sleep 0.2
done

# Fail fast if Xvfb never came up
if ! xdpyinfo -display "${DISPLAY}" >/dev/null 2>&1; then
  echo "entrypoint: Xvfb failed to start on ${DISPLAY}" >&2
  kill "${XVFB_PID}" 2>/dev/null || true
  exit 1
fi

# Window manager — xdotool needs a real WM to be reliable (PROJECT.md key decision)
fluxbox >/dev/null 2>&1 &

# Hand control to the Node server. exec replaces the shell so the Node process
# becomes the direct child of dumb-init (PID 1 from the container's perspective).
exec node /app/src/server.js
