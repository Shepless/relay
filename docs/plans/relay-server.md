# Relay Server: 24/7 Isolated Dev VM on `homeserver` + Thin Clients

> **Status:** Proposed architecture & phased plan (2026-12-01), grounded in live inspection of `homeserver` (Ryzen 7 3700X 16 threads, 121 GiB RAM / 91 GiB free, Ubuntu 26.04.1 LTS, `/dev/kvm`, 147 GiB free NVMe, 6+ TiB ZFS pools, `cloudflared-tunnel` + Cloudflare Zero Trust, `/opt/<app>/compose.yml` prod stacks including live `argus-trading`).

## Goals

1. **True 24/7 autonomous building** — close the MacBook anytime; slices keep building, testing, checking, and merging overnight.
2. **Ironclad isolation from live production** — `homeserver` runs live `argus-trading`, `argus-order-relay`, `argus-db`, `iptv`, and `docker-manager`. Dev agents, dev Docker, and dev disks must never be able to see, interfere with, starve, or fill prod.
3. **Zero-babysitting setup & maintenance** — one automated installer provisions the KVM VM, Docker, Node, AI CLIs, and `relay-server`; auto-starts on host reboot; self-updates locally in ~25 seconds with DB backup & rollback; managed from inside Relay's UI.
4. **Zero-friction thin clients (Mac & Phone)** — Mac uses a tiny build-once thin shell with a Cloudflare Service Token in macOS Keychain (never logs in again); Phone/iPad uses an installable Home-Screen PWA behind Cloudflare Zero Trust (30-day session + Face ID) with iOS Web Push and live dev previews.
5. **Fast local Dev → Prod releases for ALL apps (no GitHub Releases / Actions wait)** — GitHub stays a 1-second off-box git backup; clicking **Release** in Relay pushes built Docker images over the local VM bridge (`10 Gbps`, zero internet upload) to an allowlisted host deployer that updates `/opt/<app>/compose.yml` with backup + healthcheck auto-rollback.

---

## Architecture & Trust Boundaries

```mermaid
flowchart LR
  Mac["Mac Thin Shell\n(Keychain Service Token\nzero logins, Dock badge)"]
  Phone["Phone / iPad PWA\n(30-day Face ID + QR scope\nWeb Push + Previews)"]
  CF["Cloudflare Zero Trust\n(Edge Auth + Tunnel)"]

  subgraph Host["homeserver (Ubuntu 26.04 · 121 GB RAM · Prod Host)"]
    Tunnel["cloudflared-tunnel\n(/opt/cloudflare-tunnel)"]
    Prod["Prod Stacks (/opt/*)\nargus-trading, iptv,\ndocker-manager"]
    Reg["Local Registry\n10.99.0.1:5000\n(bridge-only)"]
    Deploy["relay-deploy\n(allowlisted host helper:\nbackup + compose up + rollback)"]
    ZFS["ZFS Dataset\ndvr/relay-cold\n(backups, archives, ML)"]

    subgraph VM["KVM Dev VM: relay-dev (6 vCPU low-prio · 24 GB RAM · 80 GB NVMe cap)"]
      Server["relay-server (systemd)\nProject Engines + ViewHub\nWS Bridge + Preview Proxy\nWeb Push (VAPID)"]
      CLIs["AI CLIs\nclaude · codex · agy"]
      DevDocker["Private Dev Docker\n(completely isolated from prod)"]
    end
  end

  Mac -->|HTTPS + WSS\nCF-Access-Client-*| CF
  Phone -->|HTTPS + WSS\nCF_Authorization| CF
  CF --> Tunnel
  Tunnel -->|10.99.0.10:4170| Server
  Server --> CLIs
  Server --> DevDocker
  Server -.->|mounted cold dir| ZFS
  Server -->|Explicit owner Release:\npush image| Reg
  Server -->|Signed release request\nallowlisted app only| Deploy
  Deploy -->|pull image| Reg
  Deploy -->|backup + compose up| Prod
```

### Hard Security & Isolation Invariants

1. **No host `docker.sock` in dev — ever.** Dev builds and previews run against the VM's own private Docker daemon. `argus-trading`, `argus-db`, and prod networks/volumes do not exist inside the VM.
2. **Hard resource ceilings on the VM:**
   - **CPU:** Capped to `6` vCPUs with low CPU priority (`limits.cpu.priority`), ensuring `argus-trading` always wins CPU contention.
   - **RAM:** `24 GiB` (out of 91 GiB free — leaves >65 GiB free for host/ZFS/Argus).
   - **NVMe disk:** `80 GiB` sparse virtual disk on host NVMe (cannot ever fill host `/`).
   - **Cold storage:** Dedicated ZFS dataset (`dvr/relay-cold`, zero pool rejigging) mounted read-write into the VM at `/mnt/relay-cold` for product backups, archived attachments, and large ML weights/datasets.
3. **Edge-first authentication:** Every public route (`relay.yourdomain.com`, `preview.yourdomain.com`) sits behind Cloudflare Zero Trust Access. In addition, `relay-server` verifies Cloudflare's signed `Cf-Access-Jwt-Assertion` header against your Zero Trust team's public JWKS URL so misconfigured routes can never expose Relay.
4. **Narrow, allowlisted Dev → Prod handoff:** The VM has no SSH or Docker access to `homeserver`. The only way anything crosses from Dev to Prod is an owner-clicked **Release** pushing to the bridge-only local registry (`10.99.0.1:5000`) and calling `relay-deploy` with a per-app HMAC/token for apps explicitly listed in `/etc/relay-deploy/apps.json` (which only exists on the host). `argus` stays completely excluded unless explicitly opted in (and can keep using `argus-updater` pointed at the local registry or GHCR).

---

## Component Design

### 1. Automated KVM VM Provisioner (`scripts/install-server.sh`)

Run once on `homeserver`; completely idempotent and unattended:

- Installs `incus` (native Linux KVM VM manager on Ubuntu 26.04) if not already installed, and initializes a dedicated private bridge `relaybr0` (`10.99.0.1/24`) with static VM IP `10.99.0.10`.
- Creates ZFS dataset `dvr/relay-cold` (if `dvr` pool exists) and attaches it to the VM at `/mnt/relay-cold`.
- Launches Ubuntu 24.04/26.04 LTS KVM VM `relay-dev` with `limits.cpu=6`, `limits.cpu.priority=2`, `limits.memory=24GiB`, root disk `80GiB`, and `boot.autostart=true`.
- Declarative **`cloud-init`** inside the VM installs:
  - Docker Engine + Docker Compose plugin
  - Node 24 LTS, `git`, `gh`, `sqlite3`, Playwright/Chromium deps
  - `claude`, `codex`, `agy` CLIs (optionally seeding existing auth files from `homeserver`'s `~/.claude`, `~/.codex`, `~/.gemini`, or signing in once via Relay's Subscriptions UI)
  - `relay-server` systemd unit (`/etc/systemd/system/relay-server.service`) listening on `0.0.0.0:4170` with `Restart=always`.
- Prints the exact 2 Cloudflare Tunnel routes to paste once in Cloudflare Zero Trust:
  - `relay.yourdomain.com` → `http://10.99.0.10:4170`
  - `preview.yourdomain.com` (or `*.preview.yourdomain.com`) → `http://10.99.0.10:4171`
- Prints a one-time QR pairing code for phone setup.

### 2. Headless `relay-server` (`src/server/`)

Reuses **100% of Relay's existing `Runtime`, `PlanService`, `ViewHub`, `SessionManager`, and `webview/app`**:

- **Process manager (`src/server/main.ts`):** Replaces Electron's `src/app/main/main.ts` (`utilityProcess` + `BrowserWindow`) with a headless Node process spawning one Node `child_process.fork()` engine per project (reusing `src/app/engine/main.ts` with a tiny transport abstraction so the engine works over either Electron `parentPort` or Node IPC!).
- **HTTP + WebSocket Bridge (`src/server/http.ts`):**
  - Verifies `Cf-Access-Jwt-Assertion` (Cloudflare Access JWT) on every HTTP & WebSocket request.
  - Serves `dist/app/` static assets + PWA `manifest.json` + service worker (`sw.js`).
  - Bridges `webview/app/bridge.ts` over a multiplexed WebSocket (carrying `request`/`response`, `view` patches, `stream` deltas, `changes`, `ask` dialogs, and cross-project feeds for `AllHome`).
  - Enforces **server-side device scopes**: paired mobile devices get `{ answer, chat, approveRelease, stop, preview }` — never `settings`, `agents`, `project_remove`, or `command_run` unless explicitly permitted.
  - Adds **command idempotency receipts** (`CommandReceiptStore` in SQLite, keyed by client `commandId`) so double-taps or reconnects on flaky cellular never send a message or approve a release twice.
- **Authenticated Live Preview Proxy (`:4171`):**
  - Proxies HTTP + WebSocket traffic (including HMR/SPA routes) to whichever port the selected project's dev product is running on inside the VM (`ProductRuns.recipe().url`), so tapping **Open running product** on Mac or Phone opens the live dev app seamlessly.
- **Web Push Notifications (VAPID):**
  - Subscribes iOS/macOS Home-Screen PWAs to VAPID Web Push whenever a project's *Needs you* count rises (question, failed slice, usage limit, milestone ready to release).
- **Fast Local Self-Update (~25 seconds, zero GitHub Releases):**
  - Maintains `/opt/relay-server/releases/<sha>` with symlinks `current` and `prev`.
  - When updating Relay (triggered from Settings › Server or by Relay releasing itself):
    1. Checks free disk space and snapshots every project's `relay.db` (+ `-wal`/`-shm`) to `/mnt/relay-cold/store-backups/<version>/`.
    2. Builds `relay-server` + `dist/app/` locally inside the VM (~25s).
    3. Atomically points `current` at the new build (keeping `prev` intact) and restarts `systemd` `relay-server`.
    4. Trial-boot health check verifies all stores open cleanly; if startup fails, `systemd` / wrapper automatically rolls back `current` → `prev` and surfaces *"Put the data back as it was before the update"* if a migration failed.
- **Settings › Server screen:** Shows VM disk/RAM/CPU usage, `relay-server` version, paired devices (with one-click revoke), one-click **Update server** / **Restart server**, and cold-storage usage.

### 3. Thin Clients (Mac & Phone)

#### Mac Thin Shell (`apps/mac-shell` or Remote Mode in existing Electron app)
- **Zero logins ever:** Paste `https://relay.yourdomain.com` + Cloudflare Service Token (`CF-Access-Client-Id` / `CF-Access-Client-Secret`) **once** into onboarding; stored in macOS Keychain (`safeStorage`).
- Intercepts requests via `session.defaultSession.webRequest.onBeforeSendHeaders` to attach `CF-Access-Client-Id` and `CF-Access-Client-Secret` silently to every HTTP and WebSocket request.
- Bridges two lightweight native niceties: macOS **Dock unread badge count** (`app.dock.setBadge`) and **native macOS notifications** (clicking opens the exact slice/question).
- Because 100% of the UI (`dist/app/`) loads live from `relay-server`, **the Mac thin shell almost never needs to be rebuilt or updated**.
- Optional toggle in Settings to switch between **Server mode (`homeserver`)** and **Local Mac mode** (if you ever build a macOS-only project later).

#### Phone / iPad Home-Screen PWA (`webview/app/mobile/`)
- Uses the exact same `webview/app` codebase and `kit` — only the outer shell switches `<600 px` to a focused 3-tab mobile layout:
  1. **Needs you** (cross-project inbox — questions, failed slices, usage limits, ready releases)
  2. **Projects** (status cards, active slices, tap **Open running product** → opens live preview proxy)
  3. **Lead chat** (talk to Lead, attach photos/screenshots, answer cards)
- **Resilient WebSocket supervisor:** Jittered reconnect, active socket probe on phone wake, cached *Needs you* / *Projects* readable offline under a quiet *"Reconnecting · last seen 2m ago"* banner.
- **Auth:** Cloudflare Access 30-day session + Face ID (Passkey) + one-time QR device pairing (`#fragment` secret stripped on load) for scoped phone permissions and Web Push registration.

### 4. Local Dev → Prod Release Pipeline for All Apps

Replaces GitHub Actions + GHCR for `/opt/<app>/compose.yml` deployments while preserving full Dev/Prod isolation:

- **On `homeserver` (host side, installed alongside VM):**
  - `registry:2` bound **only** to the VM bridge (`10.99.0.1:5000`, never exposed to LAN or internet).
  - `relay-deploy` (tiny ~200-line Node/systemd HTTP service bound **only** to `10.99.0.1:4175`) reading a host-owned allowlist `/etc/relay-deploy/apps.json`:
    ```json
    {
      "iptv": {
        "composeDir": "/opt/iptv",
        "image": "127.0.0.1:5000/shepless/iptv",
        "backup": "/opt/iptv/backup.sh",
        "healthUrl": "http://127.0.0.1:8080/health"
      }
    }
    ```
  - On signed deploy request `{ app, tag }`:
    1. Rejects any app not in `/etc/relay-deploy/apps.json` and any tag not matching `^v?[0-9A-Za-z._-]+$`.
    2. Records current image digest/tag for rollback and runs optional pre-deploy backup (to `dvr/relay-cold/prod-backups/<app>/`).
    3. Pulls `127.0.0.1:5000/shepless/<app>:<tag>`, updates the tag in compose/env, runs `docker compose up -d`.
    4. Waits for Docker healthcheck / `healthUrl` (up to 60s); if unhealthy, automatically rolls back to the previous image tag and reports the failure log back to Relay!
- **In Relay (`Releases`):**
  - Adds a new release recipe kind `'homeserver'` (alongside `'tag'` and `'command'`):
    1. Pushes git commit + tag to GitHub (~1s off-box backup).
    2. Builds the project's Docker image(s) inside the VM and pushes to `10.99.0.1:5000/shepless/<app>:<tag>`.
    3. Calls `http://10.99.0.1:4175/deploy` and streams status back to Relay's release card.
- **Special case — `argus`:**
  - Because `argus` has its own specialized trading-safe `argus-updater` (`ghcr.io/shepless/argus-*:v10.12.1` across 9 containers), `argus` stays **off** `relay-deploy`'s allowlist initially. Later, if desired, `argus-updater` itself can be pointed at `127.0.0.1:5000` so Argus keeps its own trading-safe drain/rollback logic while gaining ~20-second local releases.

---

## Phased Implementation Plan

### Phase 0 — Shared Server & Overnight Hardening (Batch 1 foundation)
Everything here benefits both local Relay today and `relay-server` inside the VM from day one:
- SQLite power-cut safety (`PRAGMA checkpoint_fullfsync = ON`, `PRAGMA journal_size_limit = 67108864`).
- Pre-migration `relay.db` (+ `-wal`/`-shm`) backups + trial-boot commit boundary + *"Put the data back as it was before the update"* recovery.
- Smarter cut-off recovery (naming interrupted tool steps) + 3-try / 5-min crash-loop cap → *Needs you*.
- Disk-space & host-pressure preflight circuit breaker before build copies/backups.
- Fold huge pastes (>400 lines) into attached files + typing into a stopped chat restarts it.

### Phase 1 — Headless `relay-server`, WebSocket Bridge & Preview Proxy
- Abstract engine parent transport (`ElectronUtilityPort` vs `NodeForkPort`) so `src/app/engine/main.ts` runs identically inside Electron or `relay-server`.
- Build `src/server/` (HTTP server for `dist/app/`, multiplexed WebSocket `Bridge`, Cloudflare Access JWT verifier, `CommandReceiptStore` idempotency, authenticated live preview reverse proxy, VAPID Web Push, Settings › Server health API).
- Upgrade `webview/app/bridge.ts` with a WebSocket adapter (resilient reconnect supervisor, wake probe, offline cached-view banner, `commandId` on mutations).

### Phase 2 — Automated KVM VM Installer & Local Self-Updater
- Build `scripts/install-server.sh` (Incus KVM VM `relay-dev`, `relaybr0` `10.99.0.10`, 6 vCPU low-prio / 24 GB RAM / 80 GB NVMe / `dvr/relay-cold` mount, `cloud-init` bootstrapping Docker/Node/AI CLIs/`systemd`).
- Build local ~25-second `relay-server` self-updater (`current`/`prev` symlink swap + DB backup + trial-boot rollback) triggered from Settings › Server.
- Deploy & smoke-test live on `homeserver` behind your Cloudflare Tunnel + Zero Trust policy.

### Phase 3 — Thin Clients (Mac Shell + Phone PWA)
- Add **Remote Server mode** to Relay's macOS Electron app (one-time URL + Cloudflare Service Token in Keychain → zero logins ever, native Dock badge & notifications, instant reload on server update).
- Add `<600 px` responsive mobile shell (`Needs you`, `Projects`, `Lead chat`), PWA manifest + service worker + iOS Web Push + QR device pairing with server-enforced phone scopes.

### Phase 4 — Local Registry & `relay-deploy` for `/opt/<app>` Prod Deploys
- Deploy bridge-only `registry:2` (`10.99.0.1:5000`) and allowlisted `relay-deploy` (`10.99.0.1:4175`) via the same installer.
- Add `'homeserver'` release recipe in Relay (`src/runtime/release/`) with pre-deploy backup + healthcheck rollback.
- Pilot on a low-risk app first (`iptv` or `docker-manager`), leaving `argus` completely untouched until proven rock-solid.
