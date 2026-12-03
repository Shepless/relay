# Relay Server: Minimal, Low-POF 24/7 Architecture on `homeserver`

> **Status:** Hardened architecture & implementation plan (2026-12-02), audited for minimum moving parts, strict host/Argus isolation, and minimum points of failure (POFs).
> **Design rule:** Every custom daemon, second auth system, or push-across-boundary webhook we can delete is a class of failure that can never happen.

## Core Design: Four Simple Pieces, Zero Custom Glue

```mermaid
flowchart LR
  Clients["Mac (Add to Dock PWA)\nPhone / iPad (Home-Screen PWA)\n(Touch ID / Face ID · 30-day session)"]
  CF["Cloudflare Zero Trust\n(Single Auth Layer + Tunnel)"]

  subgraph Host["homeserver (Ubuntu · Prod Host)"]
    Tunnel["cloudflared-tunnel\n(existing)"]
    Reg["registry:2\n10.99.0.1:5000 & 127.0.0.1:5000\n(bridge-only · delete disabled · relay-registry.service)"]
    Updaters["App-Owned Updaters (prod)\n• argus-updater (Argus)\n• app-updater.mjs sidecar (other apps)"]
    Prod["Prod Stacks (/opt/*)\nargus-trading, iptv, etc."]
    ZFSReg["ZFS dvr/relay-cold/registry\n(host-only, root-owned)"]
    ZFSBak["ZFS dvr/relay-cold/relay-backups\n(1000:1000, shared to VM)"]

    subgraph VM["KVM Dev VM: relay-dev (6 vCPU low-prio · 24 GB RAM · 80 GB NVMe · relaybr0 firewall)"]
      Server["relay-server (Docker)\nEngines + UI + WS Bridge\nPreview Proxy + Web Push"]
      Sidecar["relay-updater (Docker sidecar)\n127.0.0.1:4179 · X-Updater-Token\nWAL-safe backup + 2-check soak + auto-rollback"]
      DevDocker["Private Dev Docker\n+ claude · codex · agy"]
    end
  end

  Clients -->|HTTPS + WSS| CF
  CF --> Tunnel
  Tunnel -->|10.99.0.10:4170| Server
  Server --> DevDocker
  Server <-->|token-authed /status & /apply| Sidecar
  Sidecar -.->|mounted /mnt/cold/relay-backups| ZFSBak
  Reg -.->|host-only storage| ZFSReg
  Server -->|On owner Release:\nbuild → git tag/push → push image| Reg
  Updaters -->|poll digest & pull on owner click| Reg
  Updaters -->|health-checked update| Prod
```

### What We Cut (and Why)

| Cut from initial draft | Why cutting it eliminates POFs | What replaces it |
|---|---|---|
| **Custom `relay-deploy` host HTTP daemon + HMAC + allowlist** | Custom host-side daemon with root/Docker privileges is a security & reliability POF | **Pure pull model:** bridge-only `registry:2` (`10.99.0.1:5000` & `127.0.0.1:5000`, delete disabled) + app-owned **`app-updater.mjs`** sidecar (and existing **`argus-updater`** for Argus). Dev VM ONLY pushes images; it can never trigger commands on Prod. |
| **Background auto-updaters (Watchtower)** | Unattended container restarts interrupt live work or trading sessions behind the owner's back | **App-owned "Update available" button:** every app polls its co-located `app-updater.mjs` (or `argus-updater`) `/status` and updates ONLY when the owner clicks Update. |
| **Second auth system (QR pairing, `#fragment` tokens, device DB, custom RBAC)** | Maintaining a parallel auth/revocation layer on top of Cloudflare Zero Trust creates lockouts and drift | **Cloudflare Zero Trust is the one auth layer.** `relay-server` verifies `Cf-Access-Jwt-Assertion` on every request. Mobile `<600 px` simply shows the 3 mobile screens. |
| **Separate Mac Electron thin-shell app** | Signing, Keychain plumbing, and maintaining another desktop binary | **Zero Mac app to install or update:** macOS Safari *Add to Dock* / Chrome *Install App* + iPhone *Add to Home Screen* PWA. Both use 30-day Cloudflare Access + Touch ID / Face ID. |
| **Custom `CommandReceiptStore` table** | Extra schema + replay state machine | Questions/releases are already idempotent by state; simple `clientRequestId` dedupe on `session.send` only. |
| **Host-installed Node/systemd service + custom rollback scripts** | Pollutes VM OS state and creates fragile inline shell rollback hooks | **Containerized `docker-compose.server.yml`** (`init: true`, `stop_grace_period: 25s`) with co-located **`relay-updater` sidecar** (`scripts/server/app-updater.mjs`) handling WAL-safe SQLite backup/restore and health-soak rollback. |
| **Wildcard DNS & second preview port (`:4171`)** | Extra port, tunnel rule, and wildcard cert config | **Single port (`:4170`)**, routing by `Host` header (`relay.yourdomain.com` vs `preview.yourdomain.com`). |

---

## The Four Pieces in Detail

### 1. Isolated KVM Dev VM (`scripts/install-server.sh` — run once, never touch again)
- Installs `incus`, `incus-client`, `qemu-system-x86`, `ovmf`, `virtiofsd`, `jq`, and `iptables`, and creates Ubuntu 24.04 KVM VM `relay-dev` on private bridge `relaybr0` (`10.99.0.1/24`, VM static IP `10.99.0.10`):
  - **Hard isolation from `argus-trading` and host LAN:** separate Linux kernel, separate private Docker daemon, **no host `docker.sock`**, low CPU priority (`6` vCPUs), `24 GiB` RAM cap, `80 GiB` sparse NVMe disk cap.
  - **Persistent `INPUT` & `DOCKER-USER` firewall (`relay-firewall.service`):** allows WAN internet egress (even with host Docker's `FORWARD DROP` policy), `10.99.0.1:5000` (registry), DHCP/DNS, and host/Docker `cloudflared` → `10.99.0.10:4170`; drops all VM traffic to host SSH (`:22`), host-bound services, other host Docker `-p` ports, and RFC1918 LAN ranges.
  - **Isolated cold backups:** ZFS dataset `dvr/relay-cold` separates `registry/` (host-only, root-owned) from `relay-backups/` (pre-chowned `1000:1000`). **Only** `relay-backups/` is shared into the VM at `/mnt/cold/relay-backups` — the VM can never access or modify raw `registry:2` blobs on disk.
  - **Boot-ordered host registry (`relay-registry.service`):** ordered `After=incus.service docker.service relay-firewall.service` and waits for `10.99.0.1` on `relaybr0` before running `docker compose up -d`, preventing boot-race bind failures.
  - **`boot.autostart=true`** + declarative `cloud-init`: removes pre-baked `ubuntu` (UID/GID 1000) in `bootcmd` and reserves `relay` at `1000:1000`, installs Docker CE, generates per-VM `RELAY_UPDATER_TOKEN` into `/etc/relay/server.env`, builds the multi-stage Node 22 `Dockerfile` (server-only webpack targets, no `.map` files), pushes to `10.99.0.1:5000/shepless/relay:latest`, and starts `docker-compose.server.yml`.

### 2. Headless `relay-server` (`src/server/`) + `relay-updater` Sidecar (`scripts/server/app-updater.mjs`)
- **One Node HTTP + WebSocket server on `:4170`:**
  - Verifies Cloudflare's `Cf-Access-Jwt-Assertion` header on every request.
  - Spawns one isolated Node `child_process.fork()` engine per project (reusing `src/app/engine/main.ts` as-is via a `parentPort` shim).
  - `/api/health` returns `503 { ok: false }` while engines are starting or if any engine has failed/crash-looped, and `200 { ok: true }` only when healthy.
  - Serves `dist/app/` (the existing Relay UI) + PWA `manifest.json` + versioned service worker (`sw.js`) + VAPID Web Push for *Needs you*.
  - Routes `preview.yourdomain.com` (same `:4170` port) straight to the active project's running dev port inside the VM so **Open running product** works identically on Mac and iPhone.
  - Exposes **Settings › Server** (VM CPU/RAM/NVMe usage, 1-click **Update Relay**, 1-click **Restart**).
- **Relay self-update (app-owned sidecar pattern, no GitHub Releases):**
  1. Finish a Relay milestone → Relay builds the Docker image first (stamping `--build-arg RELAY_VERSION=<tag>` into `/app/package.json`), then tags & pushes git backup to GitHub, then pushes `10.99.0.1:5000/shepless/relay:<tag>` + `:latest`.
  2. `relay-server` queries its co-located `relay-updater` sidecar (`127.0.0.1:4179/status`) and lights up the built-in **Update to vX.Y.Z** button in Relay's UI.
  3. ONLY when you click **Update**, `relay-server` calls `POST /apply` with `X-Updater-Token` (`RELAY_UPDATER_TOKEN`). `relay-updater`:
     - Pulls `:latest` while `relay-server` stays live (zero write-loss window during pull).
     - Stops `relay-server` cleanly (`stop_grace_period: 25s`, `init: true`) so SQLite WAL is quiesced.
     - Stages `sqlite3 .backup` onto local `/tmp` (avoiding virtiofs/ZFS OFD lock errors), copies to `/mnt/cold/relay-backups/<stamp>` (falling back cleanly to `/home/relay/.relay/backups` if unwritable, pruning >10 dirs).
     - Starts the updated `relay-server` and verifies **2 consecutive HTTP `200 { ok: true }` `/api/health` checks across a 2-second stability soak**.
     - On health failure, automatically re-tags and restarts the previous image ID — and if the rolled-back container fails health (e.g. schema bump), stops it, restores the pre-update SQLite backups, and restarts cleanly.
     - Never runs daemon-wide `docker image prune -f`; schedules a clean ephemeral helper to recreate `relay-updater` itself onto the new image after `relay-server` is verified healthy.
  4. Mac and phone reconnect automatically in ~1 s and load the new UI.

### 3. Unified Local Releases for All Apps (Auto-Publish → App-Owned "Update Available")
No GitHub Releases, no GitHub Actions, no Watchtower, and no host deploy daemon:
- **Host side (zero custom daemons):**
  - One `registry:2` container (`scripts/server/registry-compose.yml`) bound **only** to `10.99.0.1:5000` (VM pushes) and `127.0.0.1:5000` (host pulls) with `REGISTRY_STORAGE_DELETE_ENABLED: "false"` — unreachable from LAN or internet.
  - Existing **`argus-updater`** keeps 100% of its custom live-runner drain/rollback logic (just point its registry at `127.0.0.1:5000` when ready).
  - Any other app (`iptv`, `docker-manager`, future apps) drops in the reusable `scripts/server/app-updater.mjs` sidecar (check digest → show **"Update available"** → user clicks **Update** → optional hook/backup → pull + 2-check health soak + auto-rollback).
- **What happens when a milestone finishes in Relay (`kind: 'registry'` recipe):**
  1. Builds the Docker image(s) inside the VM first with `--build-arg RELAY_VERSION=<tag>` (so a broken build never pollutes git tags).
  2. Tags and pushes the git commit + version tag to GitHub (~1 s off-box backup, detached-HEAD safe, no Actions).
  3. Pushes `10.99.0.1:5000/shepless/<app>:<tag>` and `:latest` over the local VM bridge (~5–20 s, zero internet upload).
  4. Live production is NOT restarted behind your back — the app detects the new digest and shows **Update available** until you press Update.
- **Per-project recipe precedence (`src/runtime/release/recipe.ts`):** explicit `.relay/release.json` / `package.json` `relay.registry` override → explicit project release scripts (`scripts.release`, `scripts/release.sh`, `Makefile` `release:`) → auto-discovered `Dockerfile` with `RELAY_REGISTRY` → git version tags.
- **Security win:** The Dev VM has **append-only image push access to `10.99.0.1:5000`** — zero SSH to host, zero host Docker socket, zero registry blob mount, zero deploy webhook, zero ability to reach host/LAN/Argus.

### 4. Thin Clients (Mac & Phone — Same Codebase, Zero Updates)
- **WebSocket `Bridge` (`webview/app/bridge.ts`):** Reconnects automatically with jittered backoff, probes socket on device wake, keeps last cached views readable offline with a quiet *"Reconnecting…"* banner, and attaches `clientRequestId` on `session.send`.
- **Responsive shell (`<600 px`):** Switches only the outer shell to 3 mobile tabs (**Needs you**, **Projects**, **Lead chat**) — every feature screen is reused unchanged.
- **Auth:** Cloudflare Zero Trust 30-day session + Touch ID (Mac) / Face ID (iPhone). Zero custom tokens or pairing flows to break.

---

## Phased Implementation Order

1. **Phase 0 — Core Overnight & DB Safety (Batch 1 foundation):**
   - SQLite `checkpoint_fullfsync = ON` + 64 MB WAL cap.
   - Pre-migration `relay.db` backups + restore button if migration fails.
   - Cut-off tool-step awareness + 3-try / 5-min crash-loop cap → *Needs you*.
   - Disk-space preflight circuit breaker before build copies/backups.
   - Fold >400-line pastes into files + type-to-resume stopped chats.
2. **Phase 1 — Headless `relay-server` + WebSocket Bridge + Single-Port Preview Proxy:**
   - `parentPort` transport shim so `src/app/engine/main.ts` runs under Node `fork()`.
   - `src/server/` (HTTP + WebSocket bridge, Cloudflare Access JWT check, host-header preview proxy, VAPID Web Push, Settings › Server status, engine-aware `/api/health`).
   - WebSocket transport + reconnect supervisor in `webview/app/bridge.ts`.
3. **Phase 2 — Zero-Touch KVM VM Installer, Bridge Registry & Docker Sidecar Self-Updater:**
   - `scripts/install-server.sh` (Incus KVM VM `relay-dev` + `ovmf`/`virtiofsd` + `relaybr0` `INPUT`/`DOCKER-USER` firewall + `cloud-init` + isolated `dvr/relay-cold/relay-backups` + boot-ordered `relay-registry.service` on `10.99.0.1:5000`).
   - `Dockerfile` (server-only webpack bundles, `--build-arg RELAY_VERSION`), `docker-compose.server.yml` (`init: true`, `stop_grace_period: 25s`), and `scripts/server/app-updater.mjs` (token-authenticated `/apply`, post-stop `/tmp`-staged SQLite backup/restore, 2-check/2s health soak, sidecar self-update).
   - Bring live on `homeserver` behind existing Cloudflare Tunnel + Zero Trust.
4. **Phase 3 — Mobile PWA Layout + Local Registry Release Recipe:**
   - `<600 px` 3-tab mobile shell + PWA manifest/service worker + iOS Web Push.
   - `'registry'` release recipe in `src/runtime/release/` (build-first with `RELAY_VERSION` + detached-HEAD-safe git tag/push + local registry push + explicit `.relay/release.json` override).
   - Pilot with `iptv` or `docker-manager` first; keep `argus` untouched until proven rock-solid.

---

## Future Improvements (Documented for Later)

### Shared Architecture (Web, Electron & VS Code)
- **Unified `EngineSupervisorCore`:** Share one engine lifecycle supervisor across Electron (`src/app/main/main.ts`) and headless `relay-server` (`src/server/engineSupervisor.ts`), with thin transport adapters (`utilityProcess` vs. Node `fork()`), eliminating lifecycle drift forever.
- **Single typed `RelayHostAdapter`:** Consolidate `window.relayHost`, `window.relayProjects`, `window.relayApp`, `window.relayUpdate`, and `hostCapabilities` into one typed host adapter (`ElectronAdapter` / `WebServerAdapter` / `VsCodeAdapter`) with explicit `platformLabel` (`"this Mac"` vs. `"this server"`) so desktop copy never leaks into server UI.
- **Instant SPA project switching:** Keep one persistent WebSocket and switch `projectId` via React state + `history.pushState` + `{ ch: 'shell', type: 'switch', projectId }` instead of full `location.assign()` reloads (<20 ms switching, zero reconnect).
- **Bundle code-splitting:** Lazy-load heavy views (`Viewer`, `Roadmap`, `Board`, `Settings`, `AddProjectModal`) via dynamic `import()` to cut mobile/remote initial JS download and parse time by ~60–70%.

### Web App (`https://relay.shepless.uk` / PWA)
- **Expanded Server Ops Dashboard:** Per-project engine memory/status + 1-click engine restart, safe Docker build-cache prune, ZFS cold backup status + *Backup Now*, and live CLI auth health checks (`gh`, `claude`, `codex`, `gemini`/`agy`) to catch expiring tokens before overnight builds fail.
- **Live WebSocket Log Streaming + IndexedDB Offline Cache:** True `tail -f` over WebSocket (`ch: 'logs'`) with level/project filters, plus IndexedDB persistence of `projects`/`needs`/active chat so iOS PWA wakes instantaneously on weak signal.
- **Mobile-first PWA Polish (`<600 px`):** Align bottom tabs to **Needs you**, **Projects**, and **Chat**, add sticky iOS visual-viewport composer handling, set live Home Screen / Dock icon badge via `navigator.setAppBadge(totalNeeds)`, and deep-link push notifications directly to the target question or slice.
- **Active Preview Switcher:** Top-bar indicator showing which project currently owns `preview.shepless.uk` with 1-click switching across running project dev servers.

### Electron Desktop App (`Relay.app`)
- **Dual-Mode Client (`Local` ↔ `Remote Server`) + LAN Auto-Discovery:** Allow `Relay.app` to connect directly to `https://relay.shepless.uk` (or auto-discover a local server via Bonjour/mDNS `_relay._tcp`), delivering native macOS Dock badges, native notifications, multi-window support (one window per remote project), collision-free macOS shortcuts (`⌘K`, `⌘1–⌘9`, `⌘W`), optional *Open in VS Code / Cursor Remote-SSH*, and atomic project handover (`Move to Server` / `Move to Mac` via git + `relay.db` snapshot) without fragile two-way SQLite sync.
- **macOS Menu Bar Companion:** Lightweight menu-bar popover showing live `Needs you` count and overnight build progress on `homeserver` when the main window is closed, with 1-click jump to answer questions.
