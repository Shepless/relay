#!/usr/bin/env bash
set -euo pipefail

# Automatic & manual rollback for relay-server.
# Triggered by systemd OnFailure=relay-rollback.service or manually via `sudo /opt/relay/scripts/relay-rollback.sh`.

BASE_DIR="${RELAY_INSTALL_BASE:-/opt/relay}"
CURRENT_LINK="${BASE_DIR}/current"
PREV_LINK="${BASE_DIR}/prev"
STAMP_FILE="${RELAY_ROLLBACK_STAMP:-/run/relay-rollback.stamp}"
COOLDOWN_SEC="${RELAY_ROLLBACK_COOLDOWN:-60}"

if [[ ! -L "${PREV_LINK}" ]]; then
  echo "[relay-rollback] no ${PREV_LINK} symlink found; cannot roll back." >&2
  exit 1
fi

PREV_TARGET="$(readlink -f "${PREV_LINK}")"
CUR_TARGET="$(readlink -f "${CURRENT_LINK}" 2>/dev/null || true)"

if [[ ! -d "${PREV_TARGET}" ]]; then
  echo "[relay-rollback] previous release directory missing: ${PREV_TARGET}" >&2
  exit 1
fi

if [[ "${PREV_TARGET}" == "${CUR_TARGET}" ]]; then
  echo "[relay-rollback] current already points to ${PREV_TARGET}; skipping loop." >&2
  exit 0
fi

# Prevent rapid rollback loops if both releases are broken
if [[ -f "${STAMP_FILE}" ]]; then
  last_ts="$(cat "${STAMP_FILE}" 2>/dev/null || echo 0)"
  now_ts="$(date +%s)"
  if (( now_ts - last_ts < COOLDOWN_SEC )); then
    echo "[relay-rollback] rolled back $((now_ts - last_ts))s ago; refusing to loop." >&2
    exit 1
  fi
fi

date +%s > "${STAMP_FILE}" 2>/dev/null || true

TMP_LINK="${CURRENT_LINK}.rollback.$$"
ln -sfn "${PREV_TARGET}" "${TMP_LINK}"
mv -Tf "${TMP_LINK}" "${CURRENT_LINK}"

echo "[relay-rollback] restored ${CURRENT_LINK} -> ${PREV_TARGET}"

if command -v systemctl >/dev/null 2>&1 && [[ "${RELAY_SKIP_SYSTEMCTL:-0}" != "1" ]]; then
  systemctl reset-failed relay-server.service || true
  systemctl restart relay-server.service
fi
