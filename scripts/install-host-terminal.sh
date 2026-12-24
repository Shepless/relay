#!/usr/bin/env bash
set -euo pipefail

# Installs the isolated raw-host terminal on the physical host (NOT inside the Relay VM/container):
#   1. ttyd (non-root user, writable, persistent tmux session, Unix domain socket 0600 only)
#   2. host-terminal-proxy.py (Cloudflare Access RS256 JWT verification on cloudflare-net gateway IP)
#
# Preserves strict Relay VM/container isolation:
#   - cloudflared routes /terminal* directly to http://<cloudflare-net-gw>:7681 on the host
#   - the Relay VM/container has ZERO route, key, or token to reach this service.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROXY_SRC="${SCRIPT_DIR}/server/host-terminal-proxy.py"

CF_TEAM_DOMAIN=""
CF_AUDIENCE=""
CF_EMAILS=""
TERM_USER="${SUDO_USER:-$(id -un)}"
BIND_HOST=""
BIND_PORT="7681"
ALLOW_CIDR=""
DOCKER_NET="cloudflare-net"
TMUX_SESSION="host"
PUBLIC_HOSTNAME="<your-relay-hostname>"
SERVICE_PREFIX="homeserver-terminal"
DRY_RUN_DIR=""

usage() {
  cat <<EOF
Usage: sudo $0 --cf-team-domain <domain> --cf-audience <aud> [options]

Required:
  --cf-team-domain <domain>   Cloudflare Access team domain (e.g. <your-team>.cloudflareaccess.com)
  --cf-audience <aud>         Cloudflare Access Application Audience (AUD) tag

Optional:
  --cf-emails <csv>           Comma-separated allowed email addresses
  --user <username>           Non-root Linux user for the shell (default: \$SUDO_USER)
  --bind <ip>                 Bind IP (default: auto-detect gateway of Docker network '$DOCKER_NET', else 127.0.0.1)
  --port <port>               Bind port (default: 7681)
  --allow-cidr <cidr>         Source IP CIDR allowlist (default: subnet of '$DOCKER_NET' when auto-detected)
  --docker-net <name>         Docker network where cloudflared runs (default: cloudflare-net)
  --tmux-session <name>       Persistent tmux session name (default: host)
  --hostname <host>           Public hostname shown in the Cloudflare route hint (default: <your-relay-hostname>)
  --service-prefix <prefix>   Prefix for systemd units and the runtime dir/socket (default: homeserver-terminal)
  --dry-run <dir>             Render config & systemd units to <dir> without modifying host
EOF
  exit 1
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --cf-team-domain) CF_TEAM_DOMAIN="$2"; shift 2 ;;
    --cf-audience)    CF_AUDIENCE="$2"; shift 2 ;;
    --cf-emails)      CF_EMAILS="$2"; shift 2 ;;
    --user)           TERM_USER="$2"; shift 2 ;;
    --bind)           BIND_HOST="$2"; shift 2 ;;
    --port)           BIND_PORT="$2"; shift 2 ;;
    --allow-cidr)     ALLOW_CIDR="$2"; shift 2 ;;
    --docker-net)     DOCKER_NET="$2"; shift 2 ;;
    --tmux-session)   TMUX_SESSION="$2"; shift 2 ;;
    --hostname)       PUBLIC_HOSTNAME="$2"; shift 2 ;;
    --service-prefix) SERVICE_PREFIX="$2"; shift 2 ;;
    --dry-run)        DRY_RUN_DIR="$2"; shift 2 ;;
    -h|--help)        usage ;;
    *)                echo "Unknown argument: $1" >&2; usage ;;
  esac
done

if [[ -z "$CF_TEAM_DOMAIN" || -z "$CF_AUDIENCE" ]]; then
  echo "Error: --cf-team-domain and --cf-audience are required." >&2
  usage
fi

if [[ "$TERM_USER" == "root" ]]; then
  echo "Error: refusing to run terminal shell as root. Pass --user <non-root-user>." >&2
  exit 1
fi

if [[ -z "$BIND_HOST" ]]; then
  if [[ -z "$DRY_RUN_DIR" ]] && command -v docker >/dev/null 2>&1; then
    BIND_HOST="$(docker network inspect "$DOCKER_NET" --format '{{range .IPAM.Config}}{{.Gateway}}{{end}}' 2>/dev/null || true)"
    if [[ -z "$ALLOW_CIDR" ]]; then
      ALLOW_CIDR="$(docker network inspect "$DOCKER_NET" --format '{{range .IPAM.Config}}{{.Subnet}}{{end}}' 2>/dev/null || true)"
    fi
  fi
  BIND_HOST="${BIND_HOST:-127.0.0.1}"
fi

if [[ "$BIND_HOST" == "0.0.0.0" || "$BIND_HOST" == "::" ]]; then
  echo "Error: refusing to bind host terminal proxy to wildcard address." >&2
  exit 1
fi

TTYD_BIN="/usr/bin/ttyd"
TMUX_BIN="/usr/bin/tmux"
if [[ -z "$DRY_RUN_DIR" ]]; then
  if [[ "$(id -u)" -ne 0 ]]; then
    echo "Error: run this installer with sudo." >&2
    exit 1
  fi
  if [[ ! -f "$PROXY_SRC" ]]; then
    echo "Error: missing proxy script at ${PROXY_SRC}" >&2
    exit 1
  fi
  echo "==> Installing ttyd, tmux, and python3-cryptography (if missing)..."
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq
  apt-get install -y -qq ttyd tmux python3-cryptography
  TTYD_BIN="$(command -v ttyd)"
  TMUX_BIN="$(command -v tmux)"
fi

SOCKET_PATH="/run/${SERVICE_PREFIX}/ttyd.sock"
ENV_CONTENT="$(cat <<EOF
TERMINAL_BIND_HOST=${BIND_HOST}
TERMINAL_BIND_PORT=${BIND_PORT}
TERMINAL_SOCKET=${SOCKET_PATH}
TERMINAL_BASE_PATH=/terminal
TERMINAL_ALLOW_CIDR=${ALLOW_CIDR}
TERMINAL_TMUX_SESSION=${TMUX_SESSION}
TERMINAL_CF_TEAM_DOMAIN=${CF_TEAM_DOMAIN}
TERMINAL_CF_AUDIENCE=${CF_AUDIENCE}
TERMINAL_CF_ALLOWED_EMAILS=${CF_EMAILS}
EOF
)"

TTYD_UNIT="$(cat <<EOF
[Unit]
Description=Raw-host ttyd backend (Unix socket only)
After=network-online.target

[Service]
Type=simple
User=${TERM_USER}
Group=${TERM_USER}
WorkingDirectory=/home/${TERM_USER}
RuntimeDirectory=${SERVICE_PREFIX}
RuntimeDirectoryMode=0700
RuntimeDirectoryPreserve=yes
ExecStartPre=/bin/rm -f ${SOCKET_PATH}
ExecStart=${TTYD_BIN} -W -i ${SOCKET_PATH} -b /terminal -t fontSize=14 -t cursorBlink=true -t 'theme={"background":"#141416","foreground":"#e6e6eb","cursor":"#8b8cf8"}' ${TMUX_BIN} new-session -A -s ${TMUX_SESSION}
ExecStopPost=/bin/rm -f ${SOCKET_PATH}
Restart=on-failure
RestartSec=2

[Install]
WantedBy=multi-user.target
EOF
)"

PROXY_UNIT="$(cat <<EOF
[Unit]
Description=Raw-host terminal Cloudflare Access proxy
After=network-online.target docker.service ${SERVICE_PREFIX}-ttyd.service
Requires=${SERVICE_PREFIX}-ttyd.service

[Service]
Type=simple
User=${TERM_USER}
Group=${TERM_USER}
EnvironmentFile=/etc/relay-host-terminal/env
ExecStartPre=/bin/sh -c 'for i in \$(seq 1 30); do ip -4 addr show | grep -q " ${BIND_HOST}/" && exit 0; sleep 1; done; exit 1'
ExecStart=/usr/bin/python3 /usr/local/lib/relay-host-terminal/proxy.py
Restart=on-failure
RestartSec=2
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
EOF
)"

if [[ -n "$DRY_RUN_DIR" ]]; then
  mkdir -p "$DRY_RUN_DIR"
  printf '%s\n' "$ENV_CONTENT" > "${DRY_RUN_DIR}/env"
  printf '%s\n' "$TTYD_UNIT" > "${DRY_RUN_DIR}/${SERVICE_PREFIX}-ttyd.service"
  printf '%s\n' "$PROXY_UNIT" > "${DRY_RUN_DIR}/${SERVICE_PREFIX}-proxy.service"
  echo "Dry-run rendered files into ${DRY_RUN_DIR}"
  exit 0
fi

echo "==> Installing host-terminal proxy and config..."
install -d -m 0755 /usr/local/lib/relay-host-terminal
install -m 0755 "$PROXY_SRC" /usr/local/lib/relay-host-terminal/proxy.py
# Root-owned: the shell account must not be able to rewrite who may reach it. systemd reads the env file as root.
# `install` also re-owns an earlier directory and replaces (never follows) whatever sits at the env path.
install -d -m 0755 -o root -g root /etc/relay-host-terminal
printf '%s\n' "$ENV_CONTENT" | install -m 0640 -o root -g root /dev/stdin /etc/relay-host-terminal/env

echo "==> Installing and starting systemd services..."
printf '%s\n' "$TTYD_UNIT" > "/etc/systemd/system/${SERVICE_PREFIX}-ttyd.service"
printf '%s\n' "$PROXY_UNIT" > "/etc/systemd/system/${SERVICE_PREFIX}-proxy.service"
systemctl daemon-reload
systemctl enable --now "${SERVICE_PREFIX}-ttyd.service"
systemctl enable --now "${SERVICE_PREFIX}-proxy.service"
systemctl restart "${SERVICE_PREFIX}-ttyd.service" "${SERVICE_PREFIX}-proxy.service"

for _ in $(seq 1 15); do
  if ss -tln | grep -q "${BIND_HOST}:${BIND_PORT}"; then
    break
  fi
  sleep 0.5
done

echo ""
echo "Raw-host terminal is live on http://${BIND_HOST}:${BIND_PORT}/terminal/"
echo "  - Running as non-root user: ${TERM_USER} (tmux session '${TMUX_SESSION}')"
echo "  - Protected by Cloudflare Access RS256 JWT verification (AUD: ${CF_AUDIENCE:0:12}...)"
echo ""
echo "Next step in Cloudflare Zero Trust -> Networks -> Tunnels -> Public Hostnames:"
echo "  Add a route ABOVE your catch-all ${PUBLIC_HOSTNAME} rule:"
echo "    Hostname: ${PUBLIC_HOSTNAME}"
echo "    Path:     terminal"
echo "    Service:  HTTP -> ${BIND_HOST}:${BIND_PORT}"
