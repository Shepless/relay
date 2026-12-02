import * as path from 'node:path';
import { startRelayServer } from './server';

/**
 * Headless `relay-server` CLI entry point (built to `dist/relay-server.js`).
 *
 * Environment variables:
 *   RELAY_SERVER_HOST           Bind host (default `127.0.0.1`)
 *   RELAY_SERVER_PORT           Bind port (default `4170`)
 *   RELAY_CF_TEAM_DOMAIN        Cloudflare Zero Trust team domain (required for non-loopback binds)
 *   RELAY_CF_AUDIENCE           Cloudflare Access application AUD tag
 *   RELAY_CF_ALLOWED_EMAILS     Optional comma-separated email allowlist
 *   RELAY_PREVIEW_HOST          Optional hostname routed to the active project's dev product preview
 *   RELAY_SERVER_ALLOW_INSECURE Set `1` to allow unauthenticated non-loopback bind (not recommended)
 *   RELAY_HOME                  Optional Relay home directory override
 *   RELAY_INSTALL_BASE          Optional managed install root (e.g. `/opt/relay`) for self-update & rollback
 *   RELAY_REPO_DIR              Optional local git checkout (e.g. `/home/relay/projects/relay`) for self-update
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
    installBase: process.env.RELAY_INSTALL_BASE,
    repoDir: process.env.RELAY_REPO_DIR,
  });

  const shutdown = (signal: string) => {
    console.log(`[relay-server] received ${signal}, shutting down…`);
    void running.close().finally(() => process.exit(0));
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

void main().catch((error: unknown) => {
  console.error('[relay-server] fatal:', error instanceof Error ? error.stack ?? error.message : String(error));
  process.exit(1);
});
