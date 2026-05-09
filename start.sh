#!/usr/bin/env bash
# start.sh — one-liner launcher for selfclaude on macOS.
#
# Extracts Claude subscription token from macOS Keychain (Claude Code app),
# writes it to ~/.selfclaude-creds.json with mode 0600, and starts the
# container with the credentials file volume-mounted so the agent chat
# panel works without manually pasting an API key.
#
# Usage:  ./start.sh
# Stop:   docker rm -f selfclaude
set -euo pipefail

CREDS_FILE="$HOME/.selfclaude-creds.json"
IMAGE="selfclaude:latest"
CONTAINER="selfclaude"

# 1. Extract Claude OAuth token from macOS Keychain into a host file
if security find-generic-password -s "Claude Code-credentials" -w > "$CREDS_FILE" 2>/dev/null; then
  chmod 600 "$CREDS_FILE"
  echo "[start] extracted Claude subscription token → $CREDS_FILE"
else
  echo "[start] no Claude Code keychain entry found — running without auto-auth"
  echo "[start] you can still paste a key in the header at http://localhost:8080"
  CREDS_FILE=""
fi

# 2. Stop any previous run
docker rm -f "$CONTAINER" >/dev/null 2>&1 || true

# 3. Run with optional credentials mount
DOCKER_ARGS=(
  run -d --rm
  --name "$CONTAINER"
  -p 8080:8080
  -p 8090:8090
)
if [ -n "$CREDS_FILE" ] && [ -f "$CREDS_FILE" ]; then
  DOCKER_ARGS+=( -v "$CREDS_FILE:/root/.claude/.credentials.json:ro" )
fi
DOCKER_ARGS+=( "$IMAGE" )

docker "${DOCKER_ARGS[@]}"

# 4. Wait for ready + show URL
for i in 1 2 3 4 5 6 7 8 9 10; do
  if curl -fsS -m 1 http://localhost:8080/health >/dev/null 2>&1; then
    echo "[start] ready at http://localhost:8080  (MCP at http://localhost:8090/mcp)"
    open http://localhost:8080 2>/dev/null || true
    exit 0
  fi
  sleep 1
done
echo "[start] container started but /health did not respond in 10s — check 'docker logs $CONTAINER'"
exit 1
