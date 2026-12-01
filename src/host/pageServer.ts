import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import { PAGE_GUARD, inlineAssets, isWithinRoot, readContainedAsset, sealedPage } from './previewPage';

/** What a page shown inside Relay may do: run its own scripts and styles, show what is inside it. Nothing from the network, nothing sent, no frames. */
const RULES = "default-src 'none'; img-src data: blob:; style-src 'unsafe-inline'; font-src data:; media-src data: blob:; script-src 'unsafe-inline'; connect-src 'none'; form-action 'none'; frame-src 'none'; base-uri 'none'";

/**
 * Serves an agent's web page (a mock-up) to Relay's own window, so it is shown live inside Relay and not in a
 * tab of its own. Relay's window may run no script but its own, and a page put into it as text would be held to
 * that; a page fetched from here is a document of its own, with its own rules, shown in a sealed frame.
 *
 * On this computer only (the loopback address), on a port picked at start, each page behind a secret path made
 * for it. A page is read again each time it is fetched, with its own files put inside it, so Reload shows it as
 * it is now. Nothing but those pages is served, and nothing is ever written.
 */
export class PageServer {
  private server: http.Server | undefined;
  private starting: Promise<number> | undefined;
  private readonly tokens = new Map<string, string>();
  private readonly files = new Map<string, { file: string; rootDir: string }>();

  /** The address Relay's window loads a page from. */
  async urlFor(file: string, rootDir?: string): Promise<string> {
    const port = await (this.starting ??= this.start());
    const resolvedFile = path.resolve(file);
    let allowedRoot = path.dirname(resolvedFile);
    if (rootDir) {
      const candidateRoot = path.resolve(rootDir);
      try {
        if (isWithinRoot(fs.realpathSync(candidateRoot), fs.realpathSync(resolvedFile))) {
          allowedRoot = candidateRoot;
        }
      } catch {
        // (keep the file's own folder when rootDir cannot be canonicalized around the file)
      }
    }
    const key = `${resolvedFile}\0${allowedRoot}`;
    let token = this.tokens.get(key);
    if (!token) {
      token = randomBytes(24).toString('hex');
      this.tokens.set(key, token);
      this.files.set(token, { file: resolvedFile, rootDir: allowedRoot });
    }
    let changed = 0;
    try {
      changed = Math.floor(fs.statSync(resolvedFile).mtimeMs);
    } catch {
      // (gone since it was asked for: the page says so when it is fetched)
    }
    return `http://127.0.0.1:${port}/${token}/?v=${changed}`;
  }

  dispose(): void {
    this.server?.close();
    this.server?.closeAllConnections();
    this.server = undefined;
    this.starting = undefined;
  }

  private start(): Promise<number> {
    return new Promise((resolve, reject) => {
      const server = http.createServer((request, response) => this.answer(request, response));
      this.server = server;
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.unref();
        resolve((server.address() as { port: number }).port);
      });
    });
  }

  private answer(request: http.IncomingMessage, response: http.ServerResponse): void {
    const port = (this.server?.address() as { port: number } | null)?.port;
    const token = /^\/([0-9a-f]{48})\/(?:\?.*)?$/.exec(request.url ?? '')?.[1];
    const entry = token ? this.files.get(token) : undefined;
    // (asked for by name through another site, or anything but a page Relay made an address for: there is nothing here)
    if (request.method !== 'GET' || request.headers.host !== `127.0.0.1:${port}` || !entry) {
      response.writeHead(404, { 'content-type': 'text/plain' });
      response.end('Not found');
      return;
    }
    const { file, rootDir } = entry;
    let page: string;
    try {
      page = fs.readFileSync(file, 'utf8');
    } catch {
      page = '<p style="font-family: sans-serif; padding: 16px">This file is no longer there.</p>';
    }
    const inner = sealedPage(
      inlineAssets(page, path.dirname(file), readContainedAsset(rootDir), rootDir),
      `<meta http-equiv="Content-Security-Policy" content="${RULES}">${PAGE_GUARD}`,
    );
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': RULES, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' });
    response.end(inner);
  }
}
