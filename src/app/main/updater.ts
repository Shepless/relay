import { execFile, spawn } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * Relay updating itself from its GitHub releases (docs/plans/relay-app.md, "Updates from GitHub"). GitHub builds,
 * tests and publishes each release with the app as a zip and that zip's signature, made with Relay's own key; the
 * installed app checks now and then, downloads a newer one, keeps it only when the signature is good, signs it for
 * this Mac (the releases are built on the owner's Linux home server, which cannot), and says so.
 * The owner presses "Update to x.y.z": Relay waits for its agents to finish the step under way, quits, and a small
 * script swaps the app and opens it again. No Apple account: the key is Relay's own (UPDATE_KEY below).
 */

/** The repository the releases come from. */
export const REPO = 'Shepless/relay';

/** The public half of Relay's update key. The private half is the repository's secret RELAY_UPDATE_KEY. */
export const UPDATE_KEY = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAKhFfxPPhb/Zn2Pi3qug0zBs7PIUzWWzL2TSnDP98QlE=
-----END PUBLIC KEY-----
`;

/** A version as numbers ("v1.2.3" → [1, 2, 3]); undefined when it is not one. A pre-release is never one. */
export function versionOf(text: string): number[] | undefined {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(text.trim());
  return match ? match.slice(1).map(Number) : undefined;
}

/** Whether `next` is a later version than `now`. */
export function newer(next: string, now: string): boolean {
  const [a, b] = [versionOf(next), versionOf(now)];
  if (!a || !b) {
    return false;
  }
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) {
      return a[i] > b[i];
    }
  }
  return false;
}

export interface Release {
  tag_name: string;
  draft?: boolean;
  prerelease?: boolean;
  assets: { name: string; url: string }[];
}

/** The app and its signature in a release: `Relay-<version>-mac-arm64.zip` and the same with `.sig`. */
export function assetsOf(release: Release): { zip: { name: string; url: string }; sig: { name: string; url: string } } | undefined {
  const zip = release.assets.find((asset) => /^Relay-.+-mac-arm64\.zip$/.test(asset.name));
  const sig = zip && release.assets.find((asset) => asset.name === `${zip.name}.sig`);
  return zip && sig ? { zip, sig } : undefined;
}

/** Whether `data` was signed with the private half of `key` (Ed25519; the signature in base64). */
export function signedBy(data: Buffer, signature: string, key = UPDATE_KEY): boolean {
  try {
    return crypto.verify(null, data, key, Buffer.from(signature.trim(), 'base64'));
  } catch {
    return false;
  }
}

/**
 * When the installed app looks for a newer release (the owner, 2026-11-30: updates must appear fast, without asking):
 * 15 s after it starts, then every 5 minutes, and whenever its window comes to the front. A look is cheap: GitHub is
 * asked with the last answer's ETag, and "not changed" (304) costs nothing against its rate limit.
 */
export const UPDATE_SCHEDULE = { firstMs: 15_000, everyMs: 5 * 60_000, onFocus: true } as const;

/** Whether to look now: always, unless a look is already under way (it is joined, never doubled). */
export function checkDue(_why: 'start' | 'timer' | 'asked' | 'focus', checking: boolean): boolean {
  return !checking;
}

/** The last answer about the latest release that settled something (nothing newer, or one ready): asked again with its ETag. */
export interface LatestSeen {
  etag: string;
}

/** The headers of a look: the token, and the ETag of the last settled answer, so GitHub can answer "not changed". */
export function latestHeaders(token: string, seen: LatestSeen | undefined): Record<string, string> {
  return { Authorization: `Bearer ${token}`, 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'Relay', Accept: 'application/vnd.github+json', ...(seen ? { 'If-None-Match': seen.etag } : {}) };
}

/**
 * What GitHub's answer about the latest release means: not changed since the last settled answer (304: nothing
 * newer), no release at all (404), a release to read, or a failure.
 */
export function latestAnswer(status: number): 'unchanged' | 'none' | 'release' | 'failed' {
  return status === 304 ? 'unchanged' : status === 404 ? 'none' : status >= 200 && status < 300 ? 'release' : 'failed';
}

/** Where an update stands, as the window shows it: one ready to install, or nothing. */
export type UpdateState = { version: string } | null;

export interface UpdaterDeps {
  /** The running app's version. */
  version: string;
  /** Where downloads are kept (`~/.relay/updates`). */
  folder: string;
  /** A token that may read the repository's releases: the `gh` command's (the owner's choice). Undefined: none. */
  token(): Promise<string | undefined>;
  fetch: typeof fetch;
  /** The update ready to install changed. */
  tell(state: UpdateState): void;
  log(event: string, facts?: Record<string, unknown>): void;
  /** The key a download must be signed with: Relay's own (tests give their own). */
  key?: string;
  /**
   * Signs the unpacked app for this Mac, as a build here is signed (`codesign --sign -`): releases are built on the
   * owner's Linux home server, which cannot, and a Mac with Apple Silicon runs nothing unsigned. Tests give their own.
   */
  seal?(app: string): Promise<void>;
}

/** Signs an app ad hoc, for this Mac only: what `npm run app:build` does after building. */
const sealHere = (app: string) => new Promise<void>((resolve, reject) => execFile('codesign', ['--force', '--deep', '--sign', '-', app], (error) => (error ? reject(error) : resolve())));

export class Updater {
  private ready: { version: string; app: string } | undefined;
  private checking: Promise<void> | undefined;

  constructor(private readonly deps: UpdaterDeps) {}

  state(): UpdateState {
    return this.ready ? { version: this.ready.version } : null;
  }

  /** The ETag of the last answer that settled something; dropped when a look fails part-way, so the next one reads it whole. */
  private seen: LatestSeen | undefined;

  /** Looks for a newer release when it is time to (`checkDue`): at start, the timer, the owner's ask, the window to the front. */
  checkIfDue(why: 'start' | 'timer' | 'asked' | 'focus'): Promise<void> {
    return checkDue(why, !!this.checking) ? this.check() : (this.checking as Promise<void>);
  }

  /** Looks for a newer release, and downloads and checks it at once when there is one. Never throws: a failure is logged. */
  check(): Promise<void> {
    this.checking ??= this.checkNow()
      .catch((error: unknown) => this.deps.log('update.check_failed', { error: String((error as Error)?.message ?? error).slice(0, 200) }))
      .finally(() => (this.checking = undefined));
    return this.checking;
  }

  private async checkNow(): Promise<void> {
    const token = await this.deps.token();
    if (!token) {
      this.deps.log('update.no_token');
      return;
    }
    const answer = await this.deps.fetch(`https://api.github.com/repos/${REPO}/releases/latest`, { headers: latestHeaders(token, this.seen) });
    const meant = latestAnswer(answer.status);
    // (every outcome is logged, "nothing newer" too: a missing "Update to" button is explained from update.log)
    if (meant === 'unchanged') {
      this.deps.log('update.none', { latest: 'unchanged', running: this.deps.version });
      return;
    }
    if (meant === 'none') {
      this.deps.log('update.none', { latest: null, running: this.deps.version });
      return; // (no release yet)
    }
    if (meant === 'failed') {
      this.seen = undefined;
      throw new Error(`GitHub answered ${answer.status}`);
    }
    const etag = answer.headers.get('etag');
    const settled = () => {
      this.seen = etag ? { etag } : undefined;
    };
    const release = (await answer.json()) as Release;
    const version = release.tag_name.replace(/^v/, '');
    if (this.ready?.version === version) {
      settled();
      this.deps.log('update.already_ready', { version });
      return;
    }
    if (release.draft || release.prerelease || !newer(version, this.deps.version)) {
      settled();
      this.deps.log('update.none', { latest: version, running: this.deps.version, ...(release.draft ? { draft: true } : {}), ...(release.prerelease ? { prerelease: true } : {}) });
      return;
    }
    // (a newer one: downloaded at once. Its ETag is kept only once it is ready, so a download that fails is tried again)
    this.seen = undefined;
    this.deps.log('update.found', { version });
    const assets = assetsOf(release);
    if (!assets) {
      throw new Error(`release ${release.tag_name} has no app and signature`);
    }
    const download = async (url: string) => {
      const got = await this.deps.fetch(url, { headers: { ...latestHeaders(token, undefined), Accept: 'application/octet-stream' } });
      if (!got.ok) {
        throw new Error(`the download answered ${got.status}`);
      }
      return Buffer.from(await got.arrayBuffer());
    };
    const [zip, signature] = await Promise.all([download(assets.zip.url), download(assets.sig.url).then((data) => data.toString('utf8'))]);
    // (only what was signed with Relay's own key is ever installed)
    if (!signedBy(zip, signature, this.deps.key)) {
      this.deps.log('update.bad_signature', { version });
      return;
    }
    const home = path.join(this.deps.folder, version);
    fs.rmSync(home, { recursive: true, force: true });
    fs.mkdirSync(home, { recursive: true });
    const file = path.join(home, assets.zip.name);
    fs.writeFileSync(file, zip);
    // (ditto unpacks it as it was packed: links, permissions and the app's own signature kept)
    await new Promise<void>((resolve, reject) => execFile('ditto', ['-x', '-k', file, home], (error) => (error ? reject(error) : resolve())));
    fs.rmSync(file, { force: true });
    const app = path.join(home, 'Relay.app');
    if (!fs.existsSync(path.join(app, 'Contents', 'MacOS', 'Relay'))) {
      throw new Error(`release ${release.tag_name} unpacked without Relay.app`);
    }
    // (only once it is known to be Relay's own: signed for this Mac, so it can run; one that cannot be is not offered)
    await (this.deps.seal ?? sealHere)(app);
    this.ready = { version, app };
    settled();
    this.deps.log('update.ready', { version });
    this.deps.tell(this.state());
  }

  /**
   * Installs the update that is ready: a small script, started now and left running on its own, waits for this
   * Relay to have quit, puts the new app where this one is (the old one back if that fails) and opens it. `quit` is
   * Relay's own quit that waits for agents to finish their step. False when nothing is ready.
   */
  install(installed: string, pid: number, quit: () => void): boolean {
    if (!this.ready) {
      return false;
    }
    const script = [
      'while kill -0 "$PID" 2>/dev/null; do sleep 1; done',
      'rm -rf "$OLD"',
      'if mv "$APP" "$OLD" && ditto "$NEW" "$APP"; then rm -rf "$OLD" "$NEW"; else rm -rf "$APP"; mv "$OLD" "$APP"; fi',
      'xattr -dr com.apple.quarantine "$APP" 2>/dev/null',
      'open "$APP"',
    ].join('\n');
    const child = spawn('/bin/sh', ['-c', script], { detached: true, stdio: 'ignore', env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', PID: String(pid), APP: installed, OLD: `${installed}.old`, NEW: this.ready.app } });
    child.unref();
    this.deps.log('update.installing', { version: this.ready.version });
    quit();
    return true;
  }
}
