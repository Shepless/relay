#!/usr/bin/env bash
set -euo pipefail

PORT="${RELAY_SERVER_PORT:-4170}"
URL="http://127.0.0.1:${PORT}/api/health"
TIMEOUT="${RELAY_HEALTH_TIMEOUT:-25}"

deadline=$((SECONDS + TIMEOUT))
while (( SECONDS < deadline )); do
  if curl -fsS --max-time 2 "${URL}" | grep -q '"ok":true'; then
    exit 0
  fi
  sleep 0.5
done

echo "[relay-health] timed out waiting for ${URL} after ${TIMEOUT}s" >&2
exit 1
