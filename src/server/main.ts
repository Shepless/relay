import * as path from 'node:path';
import { onProcessFaults } from './processFaults';
import { startRelayServer } from './server';

/**
 * Headless `relay-server` CLI entry point (built to `dist/relay-server.js`).
 *
 * Environment variables:
 *   RELAY_SERVER_HOST           Bind host (default `127.0.0.1`)
 *   RELAY_SERVER_PORT           Bind port (default `4170`)
 *   RELAY_CF_TEAM_DOMAIN        Cloudflare Zero Trust team domain (required for non-loopback binds)
 *   RELAY_CF_AUDIENCE           Cloudflare Access application AUD tag(s) (comma-separated)
 *   RELAY_CF_ALLOWED_EMAILS     Optional comma-separated email allowlist
 *   RELAY_PREVIEW_HOST          Optional hostname routed to the active project's dev product preview
 *   RELAY_SERVER_ALLOW_INSECURE Set `1` to allow unauthenticated non-loopback bind (not recommended)
 *   RELAY_HOME                  Optional Relay home directory override
 *   RELAY_UPDATER_URL           Optional URL of co-located `relay-updater` sidecar (e.g. `http://127.0.0.1:4179`)
 *   RELAY_UPDATER_TOKEN         Optional shared secret sent as `X-Updater-Token` on `POST /apply`
 */

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes('--check')) {
    // Fast smoke-check flag used by systemd self-update before swapping symlinks
    console.log('relay-server ok');
    process.exit(0);
  }

  const installRoot = path.resolve(__dirname, '..');
  const host = process.env.RELAY_SERVER_HOST || '127.0.0.1';
  const port = Number(process.env.RELAY_SERVER_PORT || 4170);
  const allowedEmails = process.env.RELAY_CF_ALLOWED_EMAILS?.split(',')
    .map((e) => e.trim())
    .filter(Boolean);

  const running = await startRelayServer({
    host,
    port: Number.isFinite(port) ? port : 4170,
    installRoot,
    cfTeamDomain: process.env.RELAY_CF_TEAM_DOMAIN,
    cfAudience: process.env.RELAY_CF_AUDIENCE,
    cfAllowedEmails: allowedEmails,
    previewHost: process.env.RELAY_PREVIEW_HOST,
    allowInsecureBind: process.env.RELAY_SERVER_ALLOW_INSECURE === '1',
    relayHome: process.env.RELAY_HOME,
    updaterUrl: process.env.RELAY_UPDATER_URL,
    updaterToken: process.env.RELAY_UPDATER_TOKEN,
    vapidSubject: process.env.RELAY_VAPID_SUBJECT,
  });

  let shuttingDown = false;
  const shutdown = (signal: string, code = 0) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    console.log(`[relay-server] received ${signal}, shutting down…`);
    void running.close().finally(() => process.exit(code));
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  // (a fault outside any request stops the server the same way, with code 1 so the container's restart policy brings it back)
  onProcessFaults((line) => console.error(`[relay-server] ${line}`), () => shutdown('a fault', 1));
}

void main().catch((error: unknown) => {
  console.error('[relay-server] fatal:', error instanceof Error ? error.stack ?? error.message : String(error));
  process.exit(1);
});
