#!/usr/bin/env bash
set -euo pipefail

# ~25-second local self-updater for relay-server inside the VM.
# Usage:
#   relay-update.sh [--repo /home/relay/projects/relay] [--skip-build] [--base /opt/relay] [--relay-home /home/relay/.relay]

REPO_DIR="${RELAY_REPO_DIR:-/home/relay/projects/relay}"
BASE_DIR="${RELAY_INSTALL_BASE:-/opt/relay}"
RELAY_HOME_DIR="${RELAY_HOME:-/home/relay/.relay}"
PORT="${RELAY_SERVER_PORT:-4170}"
SKIP_BUILD=0
KEEP_RELEASES=5

while [[ $# -gt 0 ]]; do
  case "$1" in
    --repo) REPO_DIR="$2"; shift 2 ;;
    --base) BASE_DIR="$2"; shift 2 ;;
    --relay-home) RELAY_HOME_DIR="$2"; shift 2 ;;
    --skip-build) SKIP_BUILD=1; shift ;;
    --keep) KEEP_RELEASES="$2"; shift 2 ;;
    -h|--help)
      echo "Usage: $0 [--repo DIR] [--base /opt/relay] [--relay-home DIR] [--skip-build] [--keep N]"
      exit 0
      ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
done

if [[ ! -d "${REPO_DIR}" ]]; then
  echo "[relay-update] repo directory does not exist: ${REPO_DIR}" >&2
  exit 1
fi

if [[ "${SKIP_BUILD}" -eq 0 ]]; then
  echo "[relay-update] building production bundles in ${REPO_DIR}..."
  (cd "${REPO_DIR}" && npm run -s package)
fi

if [[ ! -f "${REPO_DIR}/dist/relay-server.js" ]]; then
  echo "[relay-update] missing ${REPO_DIR}/dist/relay-server.js" >&2
  exit 1
fi

SHA="$(git -C "${REPO_DIR}" rev-parse --short HEAD 2>/dev/null || echo 'local')"
STAMP="$(date -u +%Y%m%d-%H%M%S)"
RELEASE_ID="${STAMP}-${SHA}"
RELEASE_DIR="${BASE_DIR}/releases/${RELEASE_ID}"

echo "[relay-update] staging ${RELEASE_ID} -> ${RELEASE_DIR}"
mkdir -p "${RELEASE_DIR}" "${BASE_DIR}/backups"
cp -a "${REPO_DIR}/dist" "${RELEASE_DIR}/dist"
if [[ -d "${REPO_DIR}/resources" ]]; then
  cp -a "${REPO_DIR}/resources" "${RELEASE_DIR}/resources"
fi
cp -a "${REPO_DIR}/package.json" "${RELEASE_DIR}/package.json"

echo "[relay-update] smoke-checking bundle..."
if ! node "${RELEASE_DIR}/dist/relay-server.js" --check; then
  echo "[relay-update] smoke-check failed; removing staged release." >&2
  rm -rf "${RELEASE_DIR}"
  exit 1
fi

# Back up every project's relay.db before flipping the symlink
BACKUP_DIR="${BASE_DIR}/backups/${STAMP}"
mkdir -p "${BACKUP_DIR}"
if [[ -d "${RELAY_HOME_DIR}/projects" ]]; then
  for proj in "${RELAY_HOME_DIR}/projects"/*; do
    if [[ -f "${proj}/relay.db" ]]; then
      pid="$(basename "${proj}")"
      mkdir -p "${BACKUP_DIR}/${pid}"
      cp -a "${proj}"/relay.db* "${BACKUP_DIR}/${pid}/" 2>/dev/null || true
    fi
  done
fi

# Atomically flip prev -> old current, current -> new release
CURRENT_LINK="${BASE_DIR}/current"
PREV_LINK="${BASE_DIR}/prev"
OLD_TARGET="$(readlink -f "${CURRENT_LINK}" 2>/dev/null || true)"
if [[ -n "${OLD_TARGET}" && -d "${OLD_TARGET}" && "${OLD_TARGET}" != "${RELEASE_DIR}" ]]; then
  TMP_PREV="${PREV_LINK}.tmp.$$"
  ln -sfn "${OLD_TARGET}" "${TMP_PREV}"
  mv -Tf "${TMP_PREV}" "${PREV_LINK}"
fi

TMP_CUR="${CURRENT_LINK}.tmp.$$"
ln -sfn "${RELEASE_DIR}" "${TMP_CUR}"
mv -Tf "${TMP_CUR}" "${CURRENT_LINK}"

if command -v chown >/dev/null 2>&1 && id relay >/dev/null 2>&1; then
  chown -R relay:relay "${RELEASE_DIR}" "${BACKUP_DIR}" || true
fi

if [[ "${RELAY_SKIP_SYSTEMCTL:-0}" != "1" ]] && command -v systemctl >/dev/null 2>&1; then
  echo "[relay-update] restarting relay-server.service..."
  if ! systemctl restart relay-server.service; then
    echo "[relay-update] restart failed; rolling back!" >&2
    "${BASE_DIR}/scripts/relay-rollback.sh" || true
    exit 1
  fi
  URL="http://127.0.0.1:${PORT}/api/health"
  if ! curl -fsS --max-time 3 "${URL}" | grep -q '"ok":true'; then
    echo "[relay-update] health probe failed at ${URL}; rolling back!" >&2
    "${BASE_DIR}/scripts/relay-rollback.sh" || true
    exit 1
  fi
fi

# Prune old releases (keep current, prev, and newest KEEP_RELEASES)
CUR_NAME="$(basename "$(readlink -f "${CURRENT_LINK}")")"
PREV_NAME="$(basename "$(readlink -f "${PREV_LINK}" 2>/dev/null || echo '__none__')")"
count=0
for dir in $(ls -1dt "${BASE_DIR}/releases"/* 2>/dev/null || true); do
  name="$(basename "${dir}")"
  count=$((count + 1))
  if (( count > KEEP_RELEASES )) && [[ "${name}" != "${CUR_NAME}" && "${name}" != "${PREV_NAME}" ]]; then
    rm -rf "${dir}"
  fi
done

echo "[relay-update] updated successfully to ${RELEASE_ID}"
