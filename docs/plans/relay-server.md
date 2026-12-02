# Relay Server: Minimal, Low-POF 24/7 Architecture on `homeserver`

> **Status:** Simplified architecture & phased plan (2026-12-01), audited for minimum moving parts and minimum points of failure (POFs).
> **Design rule:** Every custom daemon, second auth system, or push-across-boundary webhook we can delete is a class of failure that can never happen.

## Core Design: Four Simple Pieces, Zero Custom Glue

```mermaid
flowchart LR
  Clients["Mac (Add to Dock PWA)\nPhone / iPad (Home-Screen PWA)\n(Touch ID / Face ID · 30-day session)"]
  CF["Cloudflare Zero Trust\n(Single Auth Layer + Tunnel)"]

  subgraph Host["homeserver (Ubuntu 26.04 · Prod Host)"]
    Tunnel["cloudflared-tunnel\n(existing)"]
    Reg["registry:2\n10.99.0.1:5000\n(bridge-only · pull source)"]
    Pull["Pull Updaters (prod)\n• Watchtower (labeled apps)\n• argus-updater (Argus)"]
    Prod["Prod Stacks (/opt/*)\nargus-trading, iptv, etc."]
    ZFS["ZFS Dataset\ndvr/relay-cold"]

    subgraph VM["KVM Dev VM: relay-dev (6 vCPU low-prio · 24 GB RAM · 80 GB NVMe)"]
      Server["relay-server (systemd)\nEngines + UI + WS Bridge\nPreview Proxy + Web Push\n(OnFailure auto-rollback)"]
      DevDocker["Private Dev Docker\n+ claude · codex · agy"]
    end
  end

  Clients -->|HTTPS + WSS| CF
  CF --> Tunnel
  Tunnel -->|10.99.0.10:4170| Server
  Server --> DevDocker
  Server -.->|mounted /mnt/relay-cold| ZFS
  Server -->|On owner Release:\npush image ONLY| Reg
  Pull -->|poll & pull images| Reg
  Pull -->|rolling update| Prod
```

### What We Cut (and Why)

| Cut from initial draft | Why cutting it eliminates POFs | What replaces it |
|---|---|---|
| **Custom `relay-deploy` host HTTP daemon + HMAC + allowlist** | Custom host-side daemon with root/Docker privileges is a security & reliability POF | **Pure pull model:** bridge-only `registry:2` (`10.99.0.1:5000`) + standard **Watchtower** (for apps labeled `relay.autoupdate=true`) + **`argus-updater`** (for Argus). Dev VM ONLY pushes images; it can never trigger commands on Prod. |
| **Per-app custom self-updater code in every simple app** | Duplicating `docker.sock` mounts and update logic in `iptv`, `docker-manager`, etc. multiplies failure points | **One standard pull updater (Watchtower)** for stateless/standard Compose apps, and **app-specific updaters (`argus-updater`) ONLY** where custom drain/trading safety is required. |
| **Second auth system (QR pairing, `#fragment` tokens, device DB, custom RBAC)** | Maintaining a parallel auth/revocation layer on top of Cloudflare Zero Trust creates lockouts and drift | **Cloudflare Zero Trust is the one auth layer.** `relay-server` verifies `Cf-Access-Jwt-Assertion` (30 lines of middleware). Mobile `<600 px` simply shows the 3 mobile screens. |
| **Separate Mac Electron thin-shell app** | Signing, Keychain plumbing, and maintaining another desktop binary | **Zero Mac app to install or update:** macOS Safari *Add to Dock* / Chrome *Install App* + iPhone *Add to Home Screen* PWA. Both use 30-day Cloudflare Access + Touch ID / Face ID (optional tiny Electron wrapper later only if monthly Touch ID ever annoys you). |
| **Custom `CommandReceiptStore` table** | Extra schema + replay state machine | Questions/releases are already idempotent by state; add a simple `clientRequestId` dedupe on `session.send` only. |
| **Custom trial-boot watchdog daemon** | Custom rollback scripts can crash themselves | **Native `systemd` `OnFailure=relay-rollback.service`** + `current`/`prev` symlinks + pre-migration `relay.db` backup. |
| **Wildcard DNS & second preview port (`:4171`)** | Extra port, tunnel rule, and wildcard cert config | **Single port (`:4170`)**, routing by `Host` header (`relay.yourdomain.com` vs `preview.yourdomain.com`). |

---

## The Four Pieces in Detail

### 1. Isolated KVM Dev VM (`scripts/install-server.sh` — run once, never touch again)
- Uses Ubuntu's native `incus` KVM VM (`relay-dev`) on private bridge `relaybr0` (`10.99.0.1/24`, VM static IP `10.99.0.10`):
  - **Hard isolation from `argus-trading`:** separate Linux kernel, separate private Docker daemon, **no host `docker.sock`**, low CPU priority (`6` vCPUs), `24 GiB` RAM cap (out of 91 GiB free), `80 GiB` sparse NVMe disk cap (impossible to fill host `/`).
  - **Cold storage:** ZFS dataset `dvr/relay-cold` mounted at `/mnt/relay-cold` (no ZFS pool rejigging) for backups, archives, and large ML weights.
  - **`boot.autostart=true`** + declarative `cloud-init` installing Docker Engine, Node 24, `git`, `gh`, `claude`, `codex`, `agy` (seeding existing CLI auth from `homeserver`), and `relay-server.service`.

### 2. Headless `relay-server` (`src/server/`)
- **One Node HTTP + WebSocket server on `:4170`:**
  - Verifies Cloudflare's `Cf-Access-Jwt-Assertion` header on every request.
  - Spawns one isolated Node `child_process.fork()` engine per project (reusing `src/app/engine/main.ts` as-is via a ~30-line `parentPort` shim — zero rewrite of `Runtime`, `PlanService`, `ViewHub`, or `SessionManager`).
  - Serves `dist/app/` (the exact existing Relay UI) + PWA `manifest.json` + service worker (`sw.js`) + VAPID Web Push for *Needs you*.
  - Routes `preview.yourdomain.com` (same `:4170` port!) straight to the active project's running dev port inside the VM so **Open running product** works identically on Mac and iPhone.
  - Exposes **Settings › Server** (VM CPU/RAM/NVMe usage, 1-click **Update Relay**, 1-click **Restart**).
- **Relay self-update (same app-owned sidecar pattern as Argus, no GitHub Releases):**
  1. Finish a Relay milestone → Relay tags & pushes git backup to GitHub (~1 s) and builds/pushes `10.99.0.1:5000/shepless/relay:<tag>` + `:latest` (~10 s with cached base layer).
  2. `relay-server` queries its co-located `relay-updater` sidecar (`127.0.0.1:4179/status`) and lights up the built-in **Update to vX.Y.Z** button in Relay's UI.
  3. ONLY when you click **Update**, `relay-updater` backs up every `relay.db` to `/mnt/cold/relay-backups/`, records the current image ID, pulls `:latest`, restarts `relay-server`, verifies `/api/health` for 30 s, and auto-reverts to the saved image ID if unhealthy.
  4. Mac and phone reconnect automatically in ~1 s and load the new UI.

### 3. Unified Local Releases for All Apps (Auto-Publish → App-Owned "Update Available")
No GitHub Releases, no GitHub Actions, no Watchtower, and no host deploy daemon:
- **Host side (zero custom daemons):**
  - One 12-line `registry:2` container bound **only** to `10.99.0.1:5000` (VM pushes) and `127.0.0.1:5000` (host pulls) — unreachable from LAN or internet.
  - Existing **`argus-updater`** keeps 100% of its custom live-runner drain/rollback logic (just point its registry at `127.0.0.1:5000` when ready).
  - Any other app (`iptv`, `docker-manager`, future apps) drops in the reusable `scripts/server/app-updater.mjs` sidecar (check digest → show **"Update available"** → user clicks **Update** → optional pre-hook → pull + healthcheck + auto-rollback).
- **What happens when a milestone finishes in Relay (`kind: 'registry'` recipe):**
  1. Pushes the git commit + version tag to GitHub (~1 s off-box backup, no Actions).
  2. Builds the Docker image(s) inside the VM and pushes `10.99.0.1:5000/shepless/<app>:<tag>` and `:latest` over the local VM bridge (~5–20 s, zero internet upload).
  3. Live production is NOT restarted behind your back — the app detects the new digest and shows **Update available** until you press Update.
- **Security win:** The Dev VM has **write-only image push access to `10.99.0.1:5000`** — zero SSH, zero host Docker socket, zero deploy webhook, zero ability to touch prod containers or secrets directly.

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
   - ~30-line `parentPort` transport shim so `src/app/engine/main.ts` runs under Node `fork()`.
   - `src/server/` (HTTP + WebSocket bridge, Cloudflare Access JWT check, host-header preview proxy, VAPID Web Push, Settings › Server status).
   - WebSocket transport + reconnect supervisor in `webview/app/bridge.ts`.
3. **Phase 2 — Zero-Touch KVM VM Installer & `systemd` Self-Updater:**
   - `scripts/install-server.sh` (Incus VM `relay-dev` + `cloud-init` + `dvr/relay-cold` + `registry:2` on `10.99.0.1:5000` + Watchtower for `relay.autoupdate=true`).
   - `systemd` `relay-server.service` + `OnFailure=relay-rollback.service` local self-update.
   - Bring live on `homeserver` behind your existing Cloudflare Tunnel + Zero Trust.
4. **Phase 3 — Mobile PWA Layout + Local Registry Release Recipe:**
   - `<600 px` 3-tab mobile shell + PWA manifest/service worker + iOS Web Push.
   - `'registry'` release recipe in `src/runtime/release/` (git backup push + local Docker build & push to `10.99.0.1:5000` + 1-click tag rollback).
   - Pilot with `iptv` or `docker-manager` first; keep `argus` untouched until proven rock-solid.

---

## Future Ideas (Parked)

- **Dual-Mode Client (`Local` ↔ `Remote`) + LAN Auto-Discovery:** Allow `Relay.app` to switch between self-contained local mode and remote server mode via a unified transport adapter in Settings, discover local Relay servers over Bonjour/mDNS (`_relay._tcp`), and provide an explicit atomic project handover flow (`Move to Server` / `Move to Mac` — git + `relay.db` snapshot) without two-way SQLite sync. Parked until the core 24/7 remote server is live and proven.
