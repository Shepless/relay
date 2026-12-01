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
  /** The script that swaps the app in, one install at a time (resources/app/swap-app.sh, as app:install uses it). */
  swapScript?: string;
}

/** The install lock in Relay's home (`<home>/updates/installing.lock`): taken by swap-app.sh, for the updater and app:install alike. */
export const LOCK_NAME = 'installing.lock';

/** The live process holding the install lock, if one does: "<pid> <time>" in the file; a pid that is gone holds nothing. */
export function lockHolder(lock: string): number | undefined {
  let pid: number;
  try {
    pid = Number(fs.readFileSync(lock, 'utf8').trim().split(/\s+/)[0]);
  } catch {
    return undefined;
  }
  if (!Number.isInteger(pid) || pid <= 0) {
    return undefined;
  }
  try {
    process.kill(pid, 0);
    return pid;
  } catch (error) {
    // (EPERM: alive, but another user's)
    return (error as NodeJS.ErrnoException).code === 'EPERM' ? pid : undefined;
  }
}

/** Signs an app ad hoc, for this Mac only: what `npm run app:build` does after building. */
const sealHere = (app: string) => new Promise<void>((resolve, reject) => execFile('codesign', ['--force', '--deep', '--sign', '-', app], (error) => (error ? reject(error) : resolve())));

/** Whether a process is still running (EPERM: alive, another user's). */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export class Updater {
  private ready: { version: string; app: string } | undefined;
  private checking: Promise<void> | undefined;
  /** The swap script this Relay started for "Update to", still waiting for it to quit (`install`, `disarm`). */
  private armed: { pid: number; lock: string; version: string } | undefined;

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
    // (what an earlier look left is cleared first, in the same look: never beside a download being written)
    this.checking ??= this.prune()
      .then(() => this.checkNow())
      .catch((error: unknown) => this.deps.log('update.check_failed', { error: String((error as Error)?.message ?? error).slice(0, 200) }))
      .finally(() => (this.checking = undefined));
    return this.checking;
  }

  private isArmed(): boolean {
    if (!this.armed) {
      return false;
    }
    if (!alive(this.armed.pid)) {
      this.armed = undefined;
      return false;
    }
    return true;
  }

  private async checkNow(): Promise<void> {
    if (this.isArmed()) {
      this.deps.log('update.check_skipped_armed', { version: this.armed?.version });
      return;
    }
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
    // (an install may have been armed while this download was under way: never overwrite the armed version)
    if (this.isArmed()) {
      this.deps.log('update.ready_skipped_armed', { version, armed: this.armed?.version });
      return;
    }
    this.ready = { version, app };
    settled();
    this.deps.log('update.ready', { version });
    this.deps.tell(this.state());
    // (one ready now: an older one that was ready is let go)
    await this.prune();
  }

  /**
   * Removes the downloads that are no longer of use (each is a whole Relay.app, about 260 MB): every `<version>/`
   * folder in the updates folder but the one ready to install. One that was put in place some other way (`npm run
   * app:install`), one a newer release replaced, and one that failed part-way were otherwise kept for ever (2.1.5,
   * 259 MB, while 2.1.7 ran). `ready` lives in memory only, and a download is always written afresh, so a fresh start
   * downloads again whatever it needs. Run before every look (`check`) and once one is ready. Nothing is removed while
   * an install holds the lock (the swap may be copying from one), and only folders named as a version: `update.log`,
   * the lock and the script stay. Off the main thread's way (`fs.promises`); a failure is logged, never thrown.
   */
  async prune(): Promise<void> {
    const folder = this.deps.folder;
    if (this.isArmed()) {
      this.deps.log('update.prune_skipped', { holder: this.armed?.pid });
      return;
    }
    const holder = lockHolder(path.join(folder, LOCK_NAME));
    if (holder !== undefined) {
      this.deps.log('update.prune_skipped', { holder });
      return;
    }
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(folder, { withFileTypes: true });
    } catch {
      return; // (no updates folder yet)
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !versionOf(entry.name) || entry.name === this.ready?.version) {
        continue;
      }
      try {
        await fs.promises.rm(path.join(folder, entry.name), { recursive: true, force: true });
        this.deps.log('update.pruned', { version: entry.name });
      } catch (error) {
        this.deps.log('update.prune_failed', { version: entry.name, error: String((error as Error)?.message ?? error).slice(0, 200) });
      }
    }
  }

  /**
   * Installs the update that is ready: swap-app.sh, started now and left running on its own, takes the install lock,
   * waits for this Relay to have quit, puts the new app where this one is, whole (the old one back if that fails) and
   * opens it. `quit` is Relay's own quit that waits for agents to finish their step. False when nothing is ready, or
   * another install (`npm run app:install`) is under way: then Relay stays open, and `busy` says so.
   * Pressed again while its own script still waits (the owner said "Don't quit", then changed their mind back): that
   * same install carries on.
   */
  install(installed: string, pid: number, quit: () => void, busy?: (said: string) => void): boolean {
    if (!this.ready || !this.deps.swapScript) {
      return false;
    }
    if (this.armed && alive(this.armed.pid)) {
      this.deps.log('update.installing', { version: this.armed.version, again: true });
      quit();
      return true;
    }
    this.armed = undefined;
    const lock = path.join(this.deps.folder, LOCK_NAME);
    const holder = lockHolder(lock);
    if (holder !== undefined) {
      this.deps.log('update.install_busy', { holder });
      busy?.(`Relay is already being installed (process ${holder}), so this update waits until that install is over.`);
      return false;
    }
    // (a copy out of the app: the script must not be read from the app it is replacing)
    fs.mkdirSync(this.deps.folder, { recursive: true });
    const script = path.join(this.deps.folder, 'swap-app.sh');
    fs.copyFileSync(this.deps.swapScript, script);
    const out = fs.openSync(path.join(this.deps.folder, 'update.log'), 'a');
    const child = spawn('/bin/sh', [script, 'update', this.ready.app, installed, lock, String(pid)], { detached: true, stdio: ['ignore', out, out], env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' } });
    fs.closeSync(out);
    child.unref();
    if (child.pid !== undefined) {
      this.armed = { pid: child.pid, lock, version: this.ready.version };
    }
    this.deps.log('update.installing', { version: this.ready.version });
    quit();
    return true;
  }

  /**
   * The owner said "Don't quit" while Relay waited to quit for an update: the swap script it started is stopped, and
   * the install lock it took let go. Left running, it held the lock (so "Update to" did nothing, and app:install was
   * refused), and the next quit of any kind, a crash too, swapped the app and opened it again. Nothing when no script
   * of this Relay's waits.
   */
  disarm(): void {
    const armed = this.armed;
    this.armed = undefined;
    if (!armed) {
      return;
    }
    // (it was started detached, so it leads its own process group: its `sleep` goes with it)
    for (const target of [-armed.pid, armed.pid]) {
      try {
        process.kill(target, 'SIGTERM');
      } catch {
        // (already gone)
      }
    }
    // (the lock, when it is still the script's: never another install's)
    try {
      if (Number(fs.readFileSync(armed.lock, 'utf8').trim().split(/\s+/)[0]) === armed.pid) {
        fs.rmSync(armed.lock, { force: true });
      }
    } catch {
      // (no lock: the script had not taken it yet, or let it go)
    }
    this.deps.log('update.install_cancelled', { version: armed.version });
  }
}
