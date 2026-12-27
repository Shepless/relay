// A worker switching itself to a newer Relay release, the same way `relay update` does for a server: download the
// release, prove its SHA-256 before a byte is unpacked, unpack beside the running version and swap the `current`
// symlink in one rename. It then asks to be restarted with a code the service manager treats as a failure to retry, so
// the new version starts. A worker run from source (no `~/.relay/versions/<v>/dist/` layout) is refused, never touched.
import { compareSemver, formatSemver, parseSemver } from '@relay-v3/contract';
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, readFile, realpath, rename, rm, symlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';

/** Nonzero, so systemd's `Restart=on-failure` and launchd's `KeepAlive: { SuccessfulExit: false }` start the worker again (BSD `EX_TEMPFAIL`). */
export const RESTART_EXIT_CODE = 75;

const RELEASES_REPO = 'Shepless/relay';
const WORKER_BUNDLE = 'dist/relay-worker.mjs';
/** Everything a release needs to boot, as `relay update` checks it: `current` is shared with the CLI and any server here. */
const RELEASE_FILES = ['dist/relay-cli.mjs', 'dist/relay-server.mjs', 'dist/relay-engine.mjs', 'dist/relay-mcp.mjs', 'dist/web/index.html', WORKER_BUNDLE];
const DOWNLOAD_TIMEOUT_MS = 300_000;
const MAX_TARBALL_BYTES = 512 * 1024 * 1024;
const MAX_SUMS_BYTES = 1024 * 1024;

export interface UpdateOutcome {
  readonly ok: boolean;
  readonly error: string | null;
  /** Trying again later may work: the release is still being published, or the network failed. */
  readonly retryable?: boolean;
}

export interface SelfUpdateOptions {
  /** The running worker's own file, which must sit at `<install>/versions/<version>/dist/relay-worker.mjs`. */
  readonly script: string;
  readonly fetch?: typeof fetch | undefined;
  /** Unpacks `archive` into `folder`; rejects when it cannot. */
  readonly extract?: ((archive: string, folder: string) => Promise<void>) | undefined;
  /** Whether jobs are running; checked again just before the swap, so a job taken on during the download is never cut short. */
  readonly busy?: (() => boolean) | undefined;
  /** Called once the swap is done, to have the daemon restart. */
  readonly restart: () => void;
  /** Defaults to `RELAY_REPO`, `RELAY_GITHUB_TOKEN` / `GITHUB_TOKEN`, as `install.sh` and `relay update` read them. */
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

/** The release files, as GitHub answers them: by public download link, or by asset API link with a token for a private repo. */
interface Source {
  readonly tarball: string;
  readonly sums: string;
  readonly token: string | undefined;
}

const extractTar = (archive: string, folder: string): Promise<void> =>
  new Promise((done, fail) => void execFile('tar', ['-xzf', archive, '-C', folder], { timeout: 120_000 }, (error) => (error ? fail(error) : done())));

export const BUSY = 'This worker is running jobs; it can update once they finish';

/** A refusal that trying again will not change. */
class Refused extends Error {}
/** A failure that may pass: the answer was a server error, the network failed or the release is not published yet. */
class Unavailable extends Error {}

/** The install folder when `script` is a native install's worker bundle; a source checkout or a hand-copied file is refused. */
async function installOf(script: string): Promise<{ install: string; running: string; runningDir: string }> {
  const file = await realpath(script).catch(() => script);
  const versionDir = dirname(dirname(file));
  const versions = dirname(versionDir);
  const running = basename(versionDir);
  if (file !== join(versionDir, WORKER_BUNDLE) || basename(versions) !== 'versions' || parseSemver(running) === null) {
    throw new Refused('This worker was not installed from a Relay release (it runs from source or a copied file), so it cannot update itself');
  }
  return { install: dirname(versions), running, runningDir: versionDir };
}

/** The hex digest `SHA256SUMS.txt` lists for `file` (`<hex>  <file>` lines, `*` marking binary mode). */
function checksumFor(sums: string, file: string): string | null {
  for (const line of sums.split('\n')) {
    const match = /^([0-9a-f]{64})\s+\*?(.+?)\s*$/i.exec(line);
    if (match && match[2] === file) return (match[1] ?? '').toLowerCase();
  }
  return null;
}

/** Streams `url` into `file`, hashing as it goes and stopping past `maxBytes`; returns the SHA-256 hex. */
async function fetchOrUnavailable(fetchFn: typeof fetch, url: string, init: RequestInit, token: string | undefined): Promise<Response> {
  const answer = await fetchFn(url, init).catch((error: unknown) => {
    throw new Unavailable(`Could not reach ${new URL(url).host}: ${error instanceof Error ? error.message : String(error)}`);
  });
  // a release still being built has no files yet; any other server error may pass too
  if (answer.status === 404 || answer.status >= 500) {
    const hint = answer.status === 404 && !token ? '; if the releases are private, set RELAY_GITHUB_TOKEN for the worker' : '';
    throw new Unavailable(`The release is not available yet (HTTP ${answer.status})${hint}`);
  }
  return answer;
}

/** Where `version`'s files are: public links, or with a token the asset API links (a private repo's public links answer 404). */
async function sourceOf(fetchFn: typeof fetch, version: string, env: NonNullable<SelfUpdateOptions['env']>): Promise<Source> {
  const repo = env.RELAY_REPO || RELEASES_REPO;
  const token = env.RELAY_GITHUB_TOKEN || env.GITHUB_TOKEN || undefined;
  const archiveName = `relay-v${version}.tar.gz`;
  if (!token) {
    const base = `https://github.com/${repo}/releases/download/v${version}`;
    return { tarball: `${base}/${archiveName}`, sums: `${base}/SHA256SUMS.txt`, token };
  }
  const answer = await fetchOrUnavailable(fetchFn, `https://api.github.com/repos/${repo}/releases/tags/v${version}`, {
    headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000),
  }, token);
  if (!answer.ok) throw new Refused(`GitHub Releases answered HTTP ${answer.status}`);
  const { assets = [] } = (await answer.json()) as { assets?: readonly { name?: unknown; url?: unknown }[] };
  const urlOf = (name: string): string | undefined => {
    const url = assets.find((asset) => asset.name === name)?.url;
    return typeof url === 'string' ? url : undefined;
  };
  const tarball = urlOf(archiveName);
  const sums = urlOf('SHA256SUMS.txt');
  // the release exists but its files are still being uploaded
  if (!tarball || !sums) throw new Unavailable(`Relay ${version} has no ${tarball ? 'SHA256SUMS.txt' : archiveName} yet`);
  return { tarball, sums, token };
}

async function download(fetchFn: typeof fetch, url: string, file: string, maxBytes: number, token: string | undefined): Promise<string> {
  const headers = token ? { authorization: `Bearer ${token}`, accept: 'application/octet-stream' } : undefined;
  const answer = await fetchOrUnavailable(fetchFn, url, { ...(headers ? { headers } : {}), signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) }, token);
  if (!answer.ok || !answer.body) throw new Refused(`Downloading the release answered HTTP ${answer.status}`);
  const hash = createHash('sha256');
  let received = 0;
  const counted = new Transform({
    transform(chunk: Buffer, _encoding, next) {
      received += chunk.length;
      if (received > maxBytes) return next(new Refused(`The release is larger than ${maxBytes} bytes`));
      hash.update(chunk);
      next(null, chunk);
    },
  });
  await pipeline(Readable.fromWeb(answer.body as WebReadableStream), counted, createWriteStream(file));
  return hash.digest('hex');
}

/** Points `current` at `target` in one rename, so a reader sees the old or the new version, never neither. */
async function swapCurrent(install: string, target: string): Promise<void> {
  const next = join(install, 'current.next');
  await rm(next, { force: true });
  await symlink(target, next);
  await rename(next, join(install, 'current'));
}

async function stage(version: string, install: string, { fetch: fetchFn = fetch, extract = extractTar, env = process.env }: SelfUpdateOptions): Promise<string> {
  const source = await sourceOf(fetchFn, version, env);
  const versions = join(install, 'versions');
  const staging = join(versions, `.staging-${version}-${randomBytes(4).toString('hex')}`);
  await mkdir(staging, { recursive: true });
  try {
    const archiveName = `relay-v${version}.tar.gz`;
    const archive = join(staging, 'release.tar.gz');
    const sums = join(staging, 'SHA256SUMS.txt');
    const [actual] = await Promise.all([
      download(fetchFn, source.tarball, archive, MAX_TARBALL_BYTES, source.token),
      download(fetchFn, source.sums, sums, MAX_SUMS_BYTES, source.token),
    ]);
    const expected = checksumFor(await readFile(sums, 'utf8'), archiveName);
    if (!expected) throw new Refused(`SHA256SUMS.txt has no entry for ${archiveName}`);
    if (actual !== expected) throw new Refused(`SHA-256 mismatch for ${archiveName}: expected ${expected}, got ${actual}`);
    const unpacked = join(staging, 'unpacked');
    await mkdir(unpacked);
    await extract(archive, unpacked);
    for (const file of RELEASE_FILES) {
      if (!(await readFile(join(unpacked, file)).then(() => true, () => false))) throw new Refused(`The release is missing ${file}`);
    }
    const final = join(versions, version);
    await rm(final, { recursive: true, force: true });
    await rename(unpacked, final);
    return final;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

/** Switches this install to release `version` and asks for a restart; nothing is changed unless the whole release checked out. */
export async function selfUpdate(version: string, options: SelfUpdateOptions): Promise<UpdateOutcome> {
  try {
    const target = parseSemver(version);
    if (!target) throw new Refused(`${version} is not a release version`);
    // file names, URLs and the version folder all take the number without its `v`
    const release = formatSemver(target).slice(1);
    const { install, running, runningDir } = await installOf(options.script);
    const have = parseSemver(running);
    if (have && compareSemver(target, have) === 0) return { ok: true, error: null };
    if (have && compareSemver(target, have) < 0) throw new Refused(`Relay ${release} is older than the running ${running}`);
    const staged = await stage(release, install, options);
    const busy = options.busy ?? (() => false);
    if (busy()) throw new Unavailable(BUSY);
    await swapCurrent(install, staged);
    // a job taken on during the swap itself: back to the running version, so the restart never cuts it short
    if (busy()) {
      await swapCurrent(install, runningDir);
      throw new Unavailable(BUSY);
    }
    options.restart();
    return { ok: true, error: null };
  } catch (error) {
    const message = (error instanceof Error ? error.message : String(error)).slice(0, 500);
    return { ok: false, error: message, retryable: error instanceof Unavailable };
  }
}
