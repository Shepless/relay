#!/usr/bin/env bash
set -euo pipefail

# Zero-touch installer for 24/7 Relay Server on a Linux host (Ubuntu + KVM + ZFS).
#
# What it creates (all idempotent, zero changes to existing /opt/* prod stacks):
#   1. Isolated Incus network bridge `relaybr0` (10.99.0.1/24) + persistent INPUT/DOCKER-USER firewall rules
#      (WAN egress + 10.99.0.1:5000 + DHCP/DNS only; blocks host SSH, host services, Docker ports & LAN RFC1918)
#   2. ZFS dataset `dvr/relay-cold` (if pool exists) with `relay-backups/` (pre-chowned 1000:1000) & `registry/`
#      (ONLY `relay-backups/` is shared into the VM; raw registry storage is never exposed to the VM)
#   3. Bridge-only local Docker registry (10.99.0.1:5000 & 127.0.0.1:5000) at /opt/relay-registry/compose.yml
#      managed by relay-registry.service ordered After=incus.service docker.service
#   4. Ubuntu 24.04 KVM VM `relay-dev` (6 vCPU low priority, 24 GiB RAM, 80 GiB NVMe, static 10.99.0.10)
#      provisioned via cloud-init running `relay-server` + `relay-updater` sidecar in Docker
#
# Usage:
#   sudo ./scripts/install-server.sh \
#     --cf-team-domain myteam.cloudflareaccess.com \
#     --cf-audience <cf-access-aud-tag> \
#     --cf-emails you@example.com \
#     --preview-host preview.yourdomain.com
#
#   ./scripts/install-server.sh --dry-run   # renders all configs locally without touching the host

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SERVER_ASSETS="${SCRIPT_DIR}/server"

VM_NAME="relay-dev"
VM_CPUS="6"
VM_CPU_PRIORITY="2"
VM_MEMORY="24GiB"
VM_DISK="80GiB"
BRIDGE_NAME="relaybr0"
BRIDGE_IP="10.99.0.1"
BRIDGE_CIDR="10.99.0.1/24"
VM_IP="10.99.0.10"
SERVER_PORT="8080"
ZFS_POOL="dvr"
ZFS_DATASET="dvr/relay-cold"
USE_ZFS=1
REPO_URL="https://github.com/Shepless/relay.git"
REPO_BRANCH="main"
CF_TEAM_DOMAIN=""
CF_AUDIENCE=""
CF_ALLOWED_EMAILS=""
PREVIEW_HOST=""
ALLOW_INSECURE="0"
COPY_CLI_AUTH=0
DRY_RUN=0
DRY_RUN_OUT=""

usage() {
  cat <<EOF
Usage: $0 [options]

Options:
  --vm-name NAME             VM name (default: ${VM_NAME})
  --cpus N                   vCPU limit (default: ${VM_CPUS})
  --memory SIZE              RAM limit (default: ${VM_MEMORY})
  --disk SIZE                Root NVMe disk size (default: ${VM_DISK})
  --bridge NAME              Incus bridge name (default: ${BRIDGE_NAME})
  --vm-ip IP                 Static VM IP on bridge (default: ${VM_IP})
  --port PORT                relay-server port (default: ${SERVER_PORT})
  --zfs-pool POOL            ZFS pool for cold dataset (default: ${ZFS_POOL})
  --no-zfs                   Skip ZFS cold dataset creation/mount
  --repo URL                 Relay git repo URL (default: ${REPO_URL})
  --branch BRANCH            Relay git branch (default: ${REPO_BRANCH})
  --cf-team-domain DOMAIN    Cloudflare Zero Trust team domain (e.g. myteam.cloudflareaccess.com)
  --cf-audience AUD          Cloudflare Access AUD tag
  --cf-emails LIST           Comma-separated allowed owner email(s)
  --preview-host HOST        Hostname routed to active dev product preview (e.g. preview.example.com)
  --allow-insecure           Allow unauthenticated bind inside VM (testing only; not recommended)
  --copy-cli-auth            Copy host user's ~/.claude, ~/.codex, ~/.gemini auth dirs into VM
  --dry-run [DIR]            Render cloud-init & compose files without modifying the host
  -h, --help                 Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --vm-name) VM_NAME="$2"; shift 2 ;;
    --cpus) VM_CPUS="$2"; shift 2 ;;
    --memory) VM_MEMORY="$2"; shift 2 ;;
    --disk) VM_DISK="$2"; shift 2 ;;
    --bridge) BRIDGE_NAME="$2"; shift 2 ;;
    --vm-ip) VM_IP="$2"; shift 2 ;;
    --port) SERVER_PORT="$2"; shift 2 ;;
    --zfs-pool) ZFS_POOL="$2"; ZFS_DATASET="${ZFS_POOL}/relay-cold"; shift 2 ;;
    --no-zfs) USE_ZFS=0; shift ;;
    --repo) REPO_URL="$2"; shift 2 ;;
    --branch) REPO_BRANCH="$2"; shift 2 ;;
    --cf-team-domain) CF_TEAM_DOMAIN="$2"; shift 2 ;;
    --cf-audience) CF_AUDIENCE="$2"; shift 2 ;;
    --cf-emails) CF_ALLOWED_EMAILS="$2"; shift 2 ;;
    --preview-host) PREVIEW_HOST="$2"; shift 2 ;;
    --allow-insecure) ALLOW_INSECURE="1"; shift ;;
    --copy-cli-auth) COPY_CLI_AUTH=1; shift ;;
    --dry-run)
      DRY_RUN=1
      if [[ $# -ge 2 && "$2" != --* ]]; then
        DRY_RUN_OUT="$2"
        shift 2
      else
        shift
      fi
      ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage; exit 2 ;;
  esac
done

log() {
  printf '[relay-install] %s\n' "$*"
}

warn() {
  printf '[relay-install] WARN: %s\n' "$*" >&2
}

die() {
  printf '[relay-install] ERROR: %s\n' "$*" >&2
  exit 1
}

if [[ ! -f "${SERVER_ASSETS}/cloud-init.yaml.tmpl" || ! -f "${SERVER_ASSETS}/registry-compose.yml" ]]; then
  die "Missing templates under ${SERVER_ASSETS}"
fi

if [[ -z "${CF_TEAM_DOMAIN}" || -z "${CF_AUDIENCE}" ]]; then
  if [[ "${ALLOW_INSECURE}" != "1" && "${DRY_RUN}" -eq 0 ]]; then
    die "Pass --cf-team-domain and --cf-audience (Cloudflare Zero Trust) or --allow-insecure for LAN-only testing."
  fi
fi

# Resolve invoking user's home directory without eval
CALLER_USER="${SUDO_USER:-${USER:-root}}"
CALLER_HOME=""
if command -v getent >/dev/null 2>&1; then
  CALLER_HOME="$(getent passwd "${CALLER_USER}" 2>/dev/null | cut -d: -f6 || true)"
elif [[ "$(uname -s)" == "Darwin" ]] && command -v dscl >/dev/null 2>&1; then
  CALLER_HOME="$(dscl . -read "/Users/${CALLER_USER}" NFSHomeDirectory 2>/dev/null | awk '{print $2}' || true)"
fi
if [[ -z "${CALLER_HOME}" ]]; then
  CALLER_HOME="${HOME:-/root}"
fi

# Discover an SSH public key from the invoking user (omit ssh_authorized_keys if absent; never inject a placeholder key)
SSH_PUBKEY=""
for cand in "${CALLER_HOME}/.ssh/id_ed25519.pub" "${CALLER_HOME}/.ssh/id_rsa.pub" "${CALLER_HOME}/.ssh/authorized_keys"; do
  if [[ -f "${cand}" ]]; then
    SSH_PUBKEY="$(head -n 1 "${cand}" | tr -d '\r\n')"
    if [[ -n "${SSH_PUBKEY}" ]]; then
      break
    fi
  fi
done
if [[ -n "${SSH_PUBKEY}" ]]; then
  SSH_AUTHORIZED_KEYS_BLOCK="    ssh_authorized_keys:
      - \"${SSH_PUBKEY}\""
else
  if [[ "${DRY_RUN}" -eq 0 ]]; then
    warn "No SSH public key found under ${CALLER_HOME}/.ssh; omitting ssh_authorized_keys (use 'incus exec ${VM_NAME} -- bash' for shell access)."
  fi
  SSH_AUTHORIZED_KEYS_BLOCK="    # No host SSH public key found; omitted ssh_authorized_keys."
fi

WORK_DIR="${DRY_RUN_OUT:-$(mktemp -d)}"
mkdir -p "${WORK_DIR}"
if [[ "${DRY_RUN}" -eq 0 ]]; then
  trap 'rm -rf "${WORK_DIR}"' EXIT
fi

escape_sed() {
  printf '%s' "$1" | sed -e 's/[\/&|]/\\&/g'
}

CLOUD_INIT_FILE="${WORK_DIR}/cloud-init.yaml"
VAPID_SUBJECT=""
if [[ -n "${CF_ALLOWED_EMAILS}" ]]; then
  VAPID_SUBJECT="mailto:${CF_ALLOWED_EMAILS%%,*}"
elif [[ -n "${CF_TEAM_DOMAIN}" ]]; then
  VAPID_SUBJECT="https://${CF_TEAM_DOMAIN#https://}"
else
  VAPID_SUBJECT="https://relay.example.com"
fi

render_cloud_init() {
  local out="$1"
  local tmp="${out}.tmp"
  sed \
    -e "s|__VM_NAME__|$(escape_sed "${VM_NAME}")|g" \
    -e "s|__BRIDGE_IP__|$(escape_sed "${BRIDGE_IP}")|g" \
    -e "s|__SERVER_PORT__|$(escape_sed "${SERVER_PORT}")|g" \
    -e "s|__CF_TEAM_DOMAIN__|$(escape_sed "${CF_TEAM_DOMAIN}")|g" \
    -e "s|__CF_AUDIENCE__|$(escape_sed "${CF_AUDIENCE}")|g" \
    -e "s|__CF_ALLOWED_EMAILS__|$(escape_sed "${CF_ALLOWED_EMAILS}")|g" \
    -e "s|__PREVIEW_HOST__|$(escape_sed "${PREVIEW_HOST}")|g" \
    -e "s|__VAPID_SUBJECT__|$(escape_sed "${VAPID_SUBJECT}")|g" \
    -e "s|__ALLOW_INSECURE__|$(escape_sed "${ALLOW_INSECURE}")|g" \
    -e "s|__REPO_URL__|$(escape_sed "${REPO_URL}")|g" \
    -e "s|__REPO_BRANCH__|$(escape_sed "${REPO_BRANCH}")|g" \
    "${SERVER_ASSETS}/cloud-init.yaml.tmpl" > "${tmp}"
  SSH_BLOCK="${SSH_AUTHORIZED_KEYS_BLOCK}" awk '
    $0 == "__SSH_AUTHORIZED_KEYS_BLOCK__" { print ENVIRON["SSH_BLOCK"]; next }
    { print }
  ' "${tmp}" > "${out}"
  rm -f "${tmp}"
}
render_cloud_init "${CLOUD_INIT_FILE}"
cp "${SERVER_ASSETS}/registry-compose.yml" "${WORK_DIR}/registry-compose.yml"

if [[ "${DRY_RUN}" -eq 1 ]]; then
  log "DRY RUN complete. Rendered artifacts in: ${WORK_DIR}"
  log "  - ${CLOUD_INIT_FILE}"
  log "  - ${WORK_DIR}/registry-compose.yml"
  log "Planned host steps:"
  log "  1. Verify /dev/kvm & install Incus + QEMU + OVMF + virtiofsd + jq + iptables if missing"
  log "  2. Create bridge ${BRIDGE_NAME} (${BRIDGE_CIDR}) & install persistent INPUT/DOCKER-USER firewall isolation"
  log "  3. Create ZFS dataset ${ZFS_DATASET} (USE_ZFS=${USE_ZFS}) with 1000:1000 relay-backups/ (registry/ stays host-only)"
  log "  4. Deploy bridge-only registry:2 (${BRIDGE_IP}:5000 & 127.0.0.1:5000) via relay-registry.service (After=incus.service)"
  log "  5. Configure host Docker daemon insecure-registries [${BRIDGE_IP}:5000, 127.0.0.1:5000]"
  log "  6. Launch KVM VM ${VM_NAME} (${VM_CPUS} vCPU prio=${VM_CPU_PRIORITY}, ${VM_MEMORY} RAM, ${VM_DISK} disk, IP ${VM_IP})"
  exit 0
fi

# ---- Live host installation (Linux + root + KVM) ----
if [[ "$(uname -s)" != "Linux" ]]; then
  die "Live installation must run on your Linux homeserver (use --dry-run on macOS)."
fi
if [[ "$(id -u)" -ne 0 ]]; then
  die "Run with sudo: sudo $0 $*"
fi
if [[ ! -e /dev/kvm ]]; then
  die "/dev/kvm not found. Enable hardware virtualization (SVM/VT-x) in BIOS."
fi

# 1. Install Incus + KVM/UEFI/virtiofsd dependencies (check every package individually even if incus is pre-installed)
NEED_INCUS_INIT=0
if ! command -v incus >/dev/null 2>&1; then
  NEED_INCUS_INIT=1
fi
MISSING_PKGS=()
for pkg in incus incus-client qemu-system-x86 ovmf virtiofsd jq iptables; do
  if ! dpkg -s "${pkg}" >/dev/null 2>&1; then
    MISSING_PKGS+=("${pkg}")
  fi
done
if [[ "${#MISSING_PKGS[@]}" -gt 0 ]]; then
  log "Installing required host packages: ${MISSING_PKGS[*]}..."
  apt-get update
  apt-get install -y "${MISSING_PKGS[@]}"
fi
systemctl enable --now incus.socket incus.service
if [[ "${NEED_INCUS_INIT}" -eq 1 ]]; then
  incus admin init --minimal
fi

# 2. Create isolated bridge network relaybr0 (10.99.0.1/24)
if ! incus network show "${BRIDGE_NAME}" >/dev/null 2>&1; then
  log "Creating isolated Incus bridge ${BRIDGE_NAME} (${BRIDGE_CIDR})..."
  incus network create "${BRIDGE_NAME}" \
    ipv4.address="${BRIDGE_CIDR}" \
    ipv4.nat=true \
    ipv6.address=none
else
  log "Incus bridge ${BRIDGE_NAME} already exists; keeping."
fi

# 2b. Persistent host firewall rules for relaybr0:
#     - Works alongside host Docker's FORWARD DROP policy by inserting dedicated chains at top of DOCKER-USER & INPUT
#     - Allows ONLY WAN egress, 10.99.0.1:5000 (registry), DHCP/DNS, and host/cloudflared -> VM :SERVER_PORT
#     - Drops all VM -> host SSH/services, host Docker -p ports (except :5000), and RFC1918/LAN/argus traffic
log "Installing persistent firewall isolation for ${BRIDGE_NAME}..."
cat > /usr/local/sbin/relay-firewall.sh <<EOF
#!/usr/bin/env bash
set -euo pipefail

BRIDGE="${BRIDGE_NAME}"
BRIDGE_IP="${BRIDGE_IP}"
VM_IP="${VM_IP}"
SERVER_PORT="${SERVER_PORT}"

# Ensure DOCKER-USER exists even before dockerd starts
iptables -N DOCKER-USER 2>/dev/null || true

# 1. INPUT chain (VM -> host): allow ESTABLISHED/RELATED, DHCP, DNS, and registry :5000 only; DROP all else
iptables -N RELAY_BR_INPUT 2>/dev/null || true
iptables -F RELAY_BR_INPUT
iptables -A RELAY_BR_INPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
iptables -A RELAY_BR_INPUT -p udp --dport 67:68 -j ACCEPT
iptables -A RELAY_BR_INPUT -p udp --dport 53 -j ACCEPT
iptables -A RELAY_BR_INPUT -p tcp --dport 53 -j ACCEPT
iptables -A RELAY_BR_INPUT -d "\${BRIDGE_IP}" -p tcp --dport 5000 -j ACCEPT
iptables -A RELAY_BR_INPUT -j DROP
if ! iptables -C INPUT -i "\${BRIDGE}" -j RELAY_BR_INPUT 2>/dev/null; then
  iptables -I INPUT 1 -i "\${BRIDGE}" -j RELAY_BR_INPUT
fi

# 2. DOCKER-USER inbound from VM (VM -> forwarded): allow return traffic & DNAT'd registry :5000, drop RFC1918/link-local, allow WAN
iptables -N RELAY_BR_IN_FWD 2>/dev/null || true
iptables -F RELAY_BR_IN_FWD
iptables -A RELAY_BR_IN_FWD -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
iptables -A RELAY_BR_IN_FWD -p tcp --dport 5000 -m conntrack --ctstate NEW --ctorigdst "\${BRIDGE_IP}" --ctorigdstport 5000 -j ACCEPT
iptables -A RELAY_BR_IN_FWD -d 10.0.0.0/8 -j DROP
iptables -A RELAY_BR_IN_FWD -d 172.16.0.0/12 -j DROP
iptables -A RELAY_BR_IN_FWD -d 192.168.0.0/16 -j DROP
iptables -A RELAY_BR_IN_FWD -d 169.254.0.0/16 -j DROP
iptables -A RELAY_BR_IN_FWD -j ACCEPT
if ! iptables -C DOCKER-USER -i "\${BRIDGE}" -j RELAY_BR_IN_FWD 2>/dev/null; then
  iptables -I DOCKER-USER 1 -i "\${BRIDGE}" -j RELAY_BR_IN_FWD
fi

# 3. DOCKER-USER outbound to VM (WAN return packets & host-Docker cloudflared -> VM :SERVER_PORT)
iptables -N RELAY_BR_OUT_FWD 2>/dev/null || true
iptables -F RELAY_BR_OUT_FWD
iptables -A RELAY_BR_OUT_FWD -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
iptables -A RELAY_BR_OUT_FWD -d "\${VM_IP}" -p tcp --dport "\${SERVER_PORT}" -j ACCEPT
iptables -A RELAY_BR_OUT_FWD -j RETURN
if ! iptables -C DOCKER-USER -o "\${BRIDGE}" -j RELAY_BR_OUT_FWD 2>/dev/null; then
  iptables -I DOCKER-USER 1 -o "\${BRIDGE}" -j RELAY_BR_OUT_FWD
fi
EOF
chmod 0755 /usr/local/sbin/relay-firewall.sh

cat > /etc/systemd/system/relay-firewall.service <<EOF
[Unit]
Description=Relay VM bridge (${BRIDGE_NAME}) INPUT and DOCKER-USER firewall isolation
After=docker.service incus.service network-online.target
Wants=docker.service incus.service network-online.target

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/local/sbin/relay-firewall.sh

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable --now relay-firewall.service

# 3. Create ZFS cold dataset (dvr/relay-cold) if pool is present
COLD_MOUNT=""
if [[ "${USE_ZFS}" -eq 1 ]] && command -v zfs >/dev/null 2>&1 && zpool list "${ZFS_POOL}" >/dev/null 2>&1; then
  if ! zfs list "${ZFS_DATASET}" >/dev/null 2>&1; then
    log "Creating ZFS dataset ${ZFS_DATASET}..."
    zfs create -o compression=lz4 -o atime=off "${ZFS_DATASET}"
  else
    log "ZFS dataset ${ZFS_DATASET} already exists; keeping."
  fi
  COLD_MOUNT="$(zfs get -H -o value mountpoint "${ZFS_DATASET}")"
  mkdir -p "${COLD_MOUNT}/relay-backups" "${COLD_MOUNT}/registry"
  # Pre-chown ONLY relay-backups to VM/container UID:GID 1000:1000; registry/ remains root-only on host.
  chown 1000:1000 "${COLD_MOUNT}/relay-backups"
  chmod 0750 "${COLD_MOUNT}/relay-backups"
fi

# 4. Deploy bridge-only local registry at /opt/relay-registry/ ordered After=incus.service so 10.99.0.1 exists on reboot
REG_DIR="/opt/relay-registry"
mkdir -p "${REG_DIR}"
cp "${SERVER_ASSETS}/registry-compose.yml" "${REG_DIR}/compose.yml"
REG_DATA="${COLD_MOUNT:+${COLD_MOUNT}/registry}"
REG_DATA="${REG_DATA:-/var/lib/relay-registry}"
mkdir -p "${REG_DATA}"
cat > "${REG_DIR}/.env" <<EOF
RELAY_BRIDGE_IP=${BRIDGE_IP}
RELAY_REGISTRY_DATA=${REG_DATA}
EOF

DOCKER_BIN="$(command -v docker || echo /usr/bin/docker)"
cat > /etc/systemd/system/relay-registry.service <<EOF
[Unit]
Description=Relay bridge-only local Docker registry (${BRIDGE_IP}:5000 & 127.0.0.1:5000)
After=docker.service incus.service relay-firewall.service network-online.target
Wants=docker.service incus.service relay-firewall.service network-online.target

[Service]
Type=oneshot
RemainAfterExit=yes
WorkingDirectory=${REG_DIR}
ExecStartPre=/bin/sh -c 'for i in \$(seq 1 30); do ip -4 addr show dev ${BRIDGE_NAME} 2>/dev/null | grep -q "${BRIDGE_IP}/" && exit 0; sleep 1; done; exit 1'
ExecStart=${DOCKER_BIN} compose -f ${REG_DIR}/compose.yml up -d
ExecStop=${DOCKER_BIN} compose -f ${REG_DIR}/compose.yml stop

[Install]
WantedBy=multi-user.target
EOF
log "Starting bridge-only registry:2 (${BRIDGE_IP}:5000 & 127.0.0.1:5000) via relay-registry.service..."
systemctl daemon-reload
systemctl enable --now relay-registry.service

# 5. Launch KVM VM relay-dev if not already present
if ! incus info "${VM_NAME}" >/dev/null 2>&1; then
  log "Provisioning KVM VM ${VM_NAME} (${VM_CPUS} vCPU low-prio, ${VM_MEMORY} RAM, ${VM_DISK} disk, IP ${VM_IP})..."
  incus init images:ubuntu/24.04/cloud "${VM_NAME}" --vm \
    -c boot.autostart=true \
    -c limits.cpu="${VM_CPUS}" \
    -c limits.cpu.priority="${VM_CPU_PRIORITY}" \
    -c limits.memory="${VM_MEMORY}" \
    -c security.secureboot=false \
    -d root,size="${VM_DISK}" \
    --network "${BRIDGE_NAME}"

  incus config device set "${VM_NAME}" eth0 ipv4.address="${VM_IP}" 2>/dev/null || \
    incus config device override "${VM_NAME}" eth0 ipv4.address="${VM_IP}"

  incus config set "${VM_NAME}" cloud-init.user-data="$(cat "${CLOUD_INIT_FILE}")"

  # Share ONLY relay-backups/ into the VM (NEVER the parent COLD_MOUNT containing host registry/ blobs)
  if [[ -n "${COLD_MOUNT}" && -d "${COLD_MOUNT}/relay-backups" ]]; then
    incus config device add "${VM_NAME}" cold-backups disk source="${COLD_MOUNT}/relay-backups" path=/mnt/cold/relay-backups
  fi

  incus start "${VM_NAME}"
  log "Waiting for cloud-init inside ${VM_NAME} (installs Docker & prepares relay UID 1000)..."
  # Wait for Incus guest agent to respond first
  for _ in $(seq 1 60); do
    if incus exec "${VM_NAME}" -- true >/dev/null 2>&1; then
      break
    fi
    sleep 2
  done
  ci_rc=0
  incus exec "${VM_NAME}" -- cloud-init status --wait || ci_rc=$?
  if [[ "${ci_rc}" -ne 0 ]]; then
    incus exec "${VM_NAME}" -- cloud-init status --long || true
    incus exec "${VM_NAME}" -- tail -n 60 /var/log/cloud-init-output.log || true
    die "cloud-init failed inside ${VM_NAME} (exit ${ci_rc})."
  fi
else
  log "VM ${VM_NAME} already exists; leaving intact."
fi

# 5b. Seed /home/relay/projects/relay directly from local checkout (works for private repos!), build & push image, start containers
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
if ! incus exec "${VM_NAME}" -- test -f /home/relay/projects/relay/relay-v3/deploy/Dockerfile; then
  log "Seeding Relay repository into ${VM_NAME}:/home/relay/projects/relay..."
  incus exec "${VM_NAME}" -- mkdir -p /home/relay/projects/relay
  tar -C "${REPO_ROOT}" \
    --exclude='./node_modules' \
    --exclude='./relay-v3/node_modules' \
    --exclude='./relay-v3/dist' \
    -cf - . | incus exec "${VM_NAME}" -- tar -C /home/relay/projects/relay -xf -
  incus exec "${VM_NAME}" -- chown -R 1000:1000 /home/relay/projects/relay
fi

log "Building & pushing Relay image inside ${VM_NAME} to ${BRIDGE_IP}:5000/shepless/relay-v3:latest..."
incus exec "${VM_NAME}" -- bash -euo pipefail -c "
  curl -fsS --retry 10 --retry-delay 2 'http://${BRIDGE_IP}:5000/v2/' >/dev/null
  docker build -f /home/relay/projects/relay/relay-v3/deploy/Dockerfile -t '${BRIDGE_IP}:5000/shepless/relay-v3:latest' /home/relay/projects/relay/relay-v3
  docker push '${BRIDGE_IP}:5000/shepless/relay-v3:latest'
  cp /home/relay/projects/relay/relay-v3/deploy/docker-compose.yml /opt/relay/docker-compose.yml
  docker compose --env-file /opt/relay/.env -f /opt/relay/docker-compose.yml pull
  docker compose --env-file /opt/relay/.env -f /opt/relay/docker-compose.yml up -d
"

# Optionally copy host user's AI CLI auth state (and agy binary if installed locally) into the VM
if [[ "${COPY_CLI_AUTH}" -eq 1 ]]; then
  log "Copying AI CLI auth state from ${CALLER_HOME} into ${VM_NAME}..."
  for item in .claude .claude.json .codex .gemini; do
    if [[ -e "${CALLER_HOME}/${item}" ]]; then
      tar -C "${CALLER_HOME}" -cf - "${item}" | incus exec "${VM_NAME}" -- tar -C /home/relay -xf -
      incus exec "${VM_NAME}" -- chown -R 1000:1000 "/home/relay/${item}"
    fi
  done
  # Under sudo, secure_path omits caller-local bins — search caller's user bins explicitly and resolve symlinks.
  AGY_BIN=""
  for cand in \
    "${CALLER_HOME}/.local/bin/agy" \
    "${CALLER_HOME}/.npm-global/bin/agy" \
    "/usr/local/bin/agy" \
    "$(PATH="${CALLER_HOME}/.local/bin:${CALLER_HOME}/.npm-global/bin:${PATH}" command -v agy 2>/dev/null || true)"; do
    if [[ -n "${cand}" && -e "${cand}" ]]; then
      AGY_BIN="$(readlink -f "${cand}" 2>/dev/null || printf '%s' "${cand}")"
      if [[ -f "${AGY_BIN}" ]]; then
        break
      fi
      AGY_BIN=""
    fi
  done
  if [[ -n "${AGY_BIN}" ]]; then
    log "Copying agy binary (${AGY_BIN}) into ${VM_NAME}..."
    incus file push "${AGY_BIN}" "${VM_NAME}/home/relay/.local/bin/agy"
    incus exec "${VM_NAME}" -- chown 1000:1000 /home/relay/.local/bin/agy
    incus exec "${VM_NAME}" -- chmod 0755 /home/relay/.local/bin/agy
  else
    warn "agy binary not found under ${CALLER_HOME}/.local/bin, ~/.npm-global/bin, or PATH; skipping agy copy."
  fi
fi

# 6. Allow host Docker (for prod pulls) to pull from bridge-only 10.99.0.1:5000 & 127.0.0.1:5000
HOST_DAEMON_JSON="/etc/docker/daemon.json"
if command -v docker >/dev/null 2>&1; then
  log "Ensuring host Docker allows local bridge registry (${BRIDGE_IP}:5000, 127.0.0.1:5000)..."
  mkdir -p /etc/docker
  if [[ -f "${HOST_DAEMON_JSON}" ]]; then
    cp -a "${HOST_DAEMON_JSON}" "${HOST_DAEMON_JSON}.bak.$(date +%s)"
  else
    echo '{}' > "${HOST_DAEMON_JSON}"
  fi
  UPDATED_JSON="$(jq --arg b "${BRIDGE_IP}:5000" '
    .["insecure-registries"] = (((.["insecure-registries"] // []) + [$b, "127.0.0.1:5000"]) | unique)
  ' "${HOST_DAEMON_JSON}")"
  if [[ "${UPDATED_JSON}" != "$(cat "${HOST_DAEMON_JSON}")" ]]; then
    printf '%s\n' "${UPDATED_JSON}" > "${HOST_DAEMON_JSON}"
    log "NOTE: Updated ${HOST_DAEMON_JSON}. Reload Docker when convenient (sudo systemctl reload docker) — existing prod containers were NOT restarted."
  fi
fi

# 7. Verify relay-server health inside the VM
log "Checking Relay Server container health inside ${VM_NAME}..."
if incus exec "${VM_NAME}" -- curl -fsS --max-time 5 "http://127.0.0.1:${SERVER_PORT}/api/health" >/dev/null 2>&1; then
  log "Relay Server is UP and healthy!"
else
  log "Relay Server is still finishing first-boot build — check progress with:"
  log "  incus exec ${VM_NAME} -- docker compose -f /opt/relay/docker-compose.yml logs -f"
fi

cat <<EOF

====================================================================
 Relay Server setup complete!
====================================================================
 VM:           ${VM_NAME} (${VM_IP}, ${VM_CPUS} vCPU low-prio, ${VM_MEMORY} RAM, ${VM_DISK} disk)
 Firewall:     relay-firewall.service (${BRIDGE_NAME} -> WAN + ${BRIDGE_IP}:5000 + DHCP/DNS only)
 Registry:     ${BRIDGE_IP}:5000 & 127.0.0.1:5000 (relay-registry.service, delete disabled)
 Cold Backups: ${COLD_MOUNT:+${COLD_MOUNT}/relay-backups -> /mnt/cold/relay-backups (host registry/ isolated)}
 Self-Update:  App-owned (relay-updater sidecar on 127.0.0.1:4179 inside VM, token-authenticated)

 Next step — add 2 public hostnames in your Cloudflare Tunnel dashboard:
   1. relay.<yourdomain>   -> http://${VM_IP}:${SERVER_PORT}
   2. preview.<yourdomain> -> http://${VM_IP}:${SERVER_PORT}
 Protect both with your existing Cloudflare Zero Trust email/PIN policy.

 Useful commands:
   incus exec ${VM_NAME} -- docker compose -f /opt/relay/docker-compose.yml ps
   incus exec ${VM_NAME} -- docker compose -f /opt/relay/docker-compose.yml logs -f
====================================================================
EOF
