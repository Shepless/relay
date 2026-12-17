// The one OCI v2 registry client: plain-HTTP local registries, Docker Hub and private HTTPS registries with Basic or
// Bearer (token exchange) auth, plus the ephemeral `DOCKER_CONFIG` the Docker CLI reads credentials from.
// Only `node:*` modules and `./` files may be imported here.
import { chmod, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Refusal } from './workspace';

const MANIFEST_ACCEPT = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');

const TIMEOUT_MS = 8_000;
/** How long one batch of tag probes may take in all, however many requests it makes. */
const PROBE_BUDGET_MS = 15_000;
const PROBE_CONCURRENCY = 4;
const MAX_REDIRECTS = 3;
/** The largest JSON document (manifest, index, config blob, token) read from a registry. */
const MAX_JSON_BYTES = 4 * 1024 * 1024;
const MAX_CREDENTIAL = 4_096;
const VERSION_ENV = 'RELAY_VERSION=';
const DOCKER_CONFIG_PREFIX = 'relay-docker-cfg-';
const DOCKER_HUB = new Set(['docker.io', 'index.docker.io', 'registry-1.docker.io']);
const HOST = /^(?:\[[0-9a-f:.]+\]|[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?)(?::\d{1,5})?$/i;

type Fetch = typeof fetch;

/** Registry credentials, held in memory for one request only. */
export interface RegistryAuth {
  readonly username: string;
  readonly password: string;
}

const SCHEMES = ['auto', 'http', 'https'] as const;
export type RegistryScheme = (typeof SCHEMES)[number];

interface RegistryEndpoint {
  /** Where the `/v2/` API answers, e.g. `https://registry-1.docker.io`. */
  readonly apiBase: string;
  /** The key the Docker CLI looks credentials up under in `config.json`. */
  readonly dockerAuthKey: string;
  readonly scheme: 'http' | 'https';
}

/** Loopback or RFC 1918 private IPv4: the hosts a local registry serves plain HTTP on. */
function isPrivateHost(host: string): boolean {
  if (host === 'localhost' || host === '[::1]') return true;
  const octets = host.split('.').map(Number);
  if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = octets as [number, number, number, number];
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/**
 * Link-local addresses (`169.254.0.0/16`, `fe80::/10`, also as IPv4-mapped IPv6): where cloud metadata services answer. A
 * registry, a redirect or a token realm is never one, whatever it is named. `hostname` is as `URL` normalizes it, so
 * decimal and hex spellings of an IPv4 address are already dotted. Only literal addresses are caught; a name that
 * resolves to one is out of reach of a plain `fetch`.
 */
function isLinkLocalHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '');
  if (!host.includes(':')) return /^169\.254\.\d{1,3}\.\d{1,3}$/.test(host);
  const mapped = /^::ffff:([0-9a-f]{1,4}):[0-9a-f]{1,4}$/i.exec(host);
  if (mapped !== null) return Number.parseInt(mapped[1]!, 16) === 0xa9fe;
  return /^fe[89ab][0-9a-f]:/i.test(host);
}

/** Where `registry` (`host[:port]`) answers and what Docker calls it; `auto` speaks plain HTTP only to private hosts. */
export function registryEndpoint(registry: string, scheme: RegistryScheme = 'auto'): RegistryEndpoint {
  const host = registry.trim().toLowerCase();
  if (!HOST.test(host)) throw new Error(`Invalid registry host: ${registry.slice(0, 100)}`);
  if (DOCKER_HUB.has(host)) return { apiBase: 'https://registry-1.docker.io', dockerAuthKey: 'https://index.docker.io/v1/', scheme: 'https' };
  const resolved = scheme === 'auto' ? (isPrivateHost(host.replace(/:\d+$/, '')) ? 'http' : 'https') : scheme;
  return { apiBase: `${resolved}://${host}`, dockerAuthKey: host, scheme: resolved };
}

const basic = ({ username, password }: RegistryAuth): string => Buffer.from(`${username}:${password}`).toString('base64');

/** `text` with the password and its Basic encoding scrubbed out, so no error or log line carries them. */
export function redactSecret(text: string, auth: RegistryAuth | undefined): string {
  if (auth === undefined) return text;
  return [basic(auth), auth.password].filter((secret) => secret !== '').reduce((out, secret) => out.split(secret).join('***'), text);
}

/** The optional `auth: { username, password }` of a request body; a malformed one is refused, never ignored. */
export function parseAuthBody(body: Readonly<Record<string, unknown>>): RegistryAuth | undefined {
  const auth = body['auth'];
  if (auth === undefined || auth === null) return undefined;
  const { username, password } = (typeof auth === 'object' && !Array.isArray(auth) ? auth : {}) as Record<string, unknown>;
  const valid = (value: unknown): value is string => typeof value === 'string' && value !== '' && value.length <= MAX_CREDENTIAL;
  // a colon cannot be told apart from the separator in a Basic credential
  if (!valid(username) || !valid(password) || username.includes(':')) throw new Refusal(400, 'auth must be { username, password } strings');
  return { username, password };
}

/** The optional `registry` (`host[:port]`, lower-cased) of a request body; a malformed one is refused, never ignored. */
export function parseRegistryBody(body: Readonly<Record<string, unknown>>): string | undefined {
  const registry = body['registry'];
  if (registry === undefined || registry === null) return undefined;
  const host = typeof registry === 'string' ? registry.trim().toLowerCase() : '';
  if (!HOST.test(host)) throw new Refusal(400, 'registry must be host[:port], e.g. docker.io or ghcr.io');
  return host;
}

/** The optional `scheme` of a request body; a value other than `auto`, `http` or `https` is refused, never ignored. */
export function parseSchemeBody(body: Readonly<Record<string, unknown>>): RegistryScheme | undefined {
  const scheme = body['scheme'];
  if (scheme === undefined || scheme === null) return undefined;
  if (!SCHEMES.includes(scheme as RegistryScheme)) throw new Refusal(400, 'scheme must be auto, http or https');
  return scheme as RegistryScheme;
}

/**
 * Whether a `RepoDigests` entry names `image` in `registry`. Docker Hub records its digests bare
 * (`shepless/relay@sha256:…`), every other registry prefixed with its host (`ghcr.io/org/app@sha256:…`). Host names
 * are case-insensitive, so `GHCR.io` matches what Docker recorded as `ghcr.io`.
 */
export function matchesRepoDigest(digest: string, registry: string, image: string): boolean {
  const host = registry.trim().toLowerCase();
  const prefix = `${DOCKER_HUB.has(host) ? '' : `${host}/`}${image}@`;
  return digest.slice(0, prefix.length).toLowerCase() === prefix;
}

/**
 * Runs `work` with the environment the Docker CLI needs to use `auth` against `registry`: a private `DOCKER_CONFIG`
 * folder holding a `0600` `config.json`, removed however `work` ends. Without `auth` it runs with nothing added.
 */
export async function withDockerConfig<T>(registry: string, auth: RegistryAuth | undefined, work: (extraEnv: Readonly<Record<string, string>>) => Promise<T>): Promise<T> {
  if (auth === undefined) return work({});
  const key = registryEndpoint(registry).dockerAuthKey;
  const dir = await mkdtemp(join(tmpdir(), DOCKER_CONFIG_PREFIX));
  try {
    await chmod(dir, 0o700);
    await writeFile(join(dir, 'config.json'), JSON.stringify({ auths: { [key]: { auth: basic(auth) } } }), { mode: 0o600, flag: 'wx' });
    return await work({ DOCKER_CONFIG: dir });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** At start-up: removes the `DOCKER_CONFIG` folders a killed sidecar could not clean up. Answers how many it removed. */
export async function sweepDockerConfigs(dir: string = tmpdir()): Promise<number> {
  const stale = (await readdir(dir)).filter((name) => name.startsWith(DOCKER_CONFIG_PREFIX));
  await Promise.all(stale.map((name) => rm(join(dir, name), { recursive: true, force: true })));
  return stale.length;
}

interface Request {
  readonly method: 'GET' | 'HEAD' | 'POST' | 'DELETE';
  readonly accept: string;
}

/**
 * One request, following up to `MAX_REDIRECTS` redirects by hand: a hop to another origin (a CDN serving blobs) drops
 * the `Authorization` header, so credentials only ever go to the registry that asked for them. No hop, registry or
 * token realm may be a link-local (cloud metadata) address.
 */
async function send(get: Fetch, url: string, { method, accept }: Request, authorization?: string): Promise<Response> {
  let target = url;
  let header = authorization;
  for (let hop = 0; ; hop++) {
    if (isLinkLocalHost(new URL(target).hostname)) throw new Error('registry address is link-local; refusing to connect');
    // a bodiless POST says so (OCI Distribution spec: blob upload start), whatever the runtime's default
    const headers: Record<string, string> = { accept, ...(method === 'POST' ? { 'content-length': '0' } : {}), ...(header === undefined ? {} : { authorization: header }) };
    const answer = await get(target, { method, headers, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS) });
    const location = answer.headers.get('location');
    if (answer.status < 300 || answer.status > 399 || location === null) return answer;
    await answer.body?.cancel();
    if (hop >= MAX_REDIRECTS) throw new Error('registry redirected too many times');
    const next = new URL(location, target);
    if (next.origin !== new URL(target).origin) header = undefined;
    target = next.href;
  }
}

/** The answer's JSON, read chunk by chunk so a chunked body with no `content-length` is cut off at the cap, never buffered whole. */
async function boundedJson(answer: Response): Promise<unknown> {
  if (Number(answer.headers.get('content-length') ?? 0) > MAX_JSON_BYTES) throw new Error('registry answer too large');
  const reader = answer.body?.getReader();
  if (reader === undefined) throw new Error('registry answered no body');
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
    size += chunk.value.byteLength;
    if (size > MAX_JSON_BYTES) {
      await reader.cancel();
      throw new Error('registry answer too large');
    }
    chunks.push(chunk.value);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
}

interface Challenge {
  readonly scheme: string;
  readonly params: Readonly<Record<string, string>>;
}

/** `Bearer realm="…",service="…",scope="…"` → its scheme (lower-cased) and parameters. */
function parseChallenge(header: string | null): Challenge | null {
  const found = /^\s*(\w+)\s*(.*)$/s.exec(header ?? '');
  if (found === null) return null;
  const params: Record<string, string> = {};
  for (const [, key, quoted, bare] of (found[2] ?? '').matchAll(/(\w+)=(?:"([^"]*)"|([^,\s]*))/g)) params[(key ?? '').toLowerCase()] = quoted ?? bare ?? '';
  return { scheme: (found[1] ?? '').toLowerCase(), params };
}

/**
 * The `Authorization` header answering `challenge`, or null when there is nothing to answer it with.
 */
async function authorize(get: Fetch, url: string, challenge: Challenge, auth: RegistryAuth | undefined, scopeHint: string): Promise<string | null> {
  if (challenge.scheme === 'basic') return auth === undefined ? null : `Basic ${basic(auth)}`;
  return challenge.scheme === 'bearer' ? `Bearer ${await bearerToken(get, url, challenge.params, auth, scopeHint)}` : null;
}

/** The token service turned the credentials down: the sign-in failed, not the network. */
class TokenRefused extends Error {
  constructor(readonly status: number) {
    super(`registry token service answered ${status}`);
  }
}

/**
 * A token from the challenge's realm, asked with Basic credentials when there are any (anonymous otherwise). The realm
 * must be HTTPS whenever the registry is, so a credential is never downgraded to plain HTTP.
 */
async function bearerToken(get: Fetch, url: string, params: Readonly<Record<string, string>>, auth: RegistryAuth | undefined, scopeHint: string): Promise<string> {
  const realm = new URL(params['realm'] ?? '');
  if (new URL(url).protocol === 'https:' && realm.protocol !== 'https:') throw new Error('registry token realm is not HTTPS; refusing to send credentials');
  if (params['service'] !== undefined) realm.searchParams.set('service', params['service']);
  // the `/v2/` probe names no repository: its token is asked without a scope
  const scope = params['scope'] ?? scopeHint;
  if (scope !== '') realm.searchParams.set('scope', scope);
  const answer = await send(get, realm.href, { method: 'GET', accept: 'application/json' }, auth === undefined ? undefined : `Basic ${basic(auth)}`);
  if (!answer.ok) {
    await answer.body?.cancel();
    throw new TokenRefused(answer.status);
  }
  const { token, access_token: accessToken } = (await boundedJson(answer)) as { token?: unknown; access_token?: unknown };
  const found = [token, accessToken].find((value): value is string => typeof value === 'string' && value !== '');
  if (found === undefined) throw new Error('registry token service answered no token');
  return found;
}

/**
 * `request` to `url`, answering a `401` once from its challenge. Answers the response and the authorization it was
 * finally sent with, so a caller can reuse that for the next request and skip the token exchange.
 */
async function sendChallenged(
  get: Fetch, url: string, request: Request, auth: RegistryAuth | undefined, scopeHint: string, authorization?: string,
): Promise<{ readonly answer: Response; readonly authorization: string | undefined }> {
  const first = await send(get, url, request, authorization);
  if (first.status !== 401) return { answer: first, authorization };
  const challenge = parseChallenge(first.headers.get('www-authenticate'));
  const fresh = challenge === null ? null : await authorize(get, url, challenge, auth, scopeHint);
  if (fresh === null) return { answer: first, authorization };
  await first.body?.cancel();
  return { answer: await send(get, url, request, fresh), authorization: fresh };
}

const MAX_REPOSITORY = 200;
/** The OCI repository-name grammar: lower-case segments joined by `/`, so no `..`, `?`, `#`, `:`, `@` or whitespace. */
const REPOSITORY = /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*(?:\/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)*$/;

/** Throws unless `image` is a plain repository path: it is spliced into an authenticated request's URL path. */
export function assertRepositoryPath(image: string): void {
  if (image.length > MAX_REPOSITORY || !REPOSITORY.test(image)) {
    throw new Refusal(400, `The image must be a lower-case repository path with no :tag or @digest, like team/app, not ${JSON.stringify(image)}`);
  }
}

/** The repository path the registry knows `image` by: Docker Hub keeps its official images under `library/`. */
const repositoryOf = (registry: string, image: string): string => {
  assertRepositoryPath(image);
  return DOCKER_HUB.has(registry.trim().toLowerCase()) && !image.includes('/') ? `library/${image}` : image;
};

/** Requests for one image's `/v2/<image>/…` paths; the authorization one wins is kept for the next. */
function imageClient(get: Fetch, registry: string, image: string, auth: RegistryAuth | undefined, scheme: RegistryScheme) {
  const repository = repositoryOf(registry, image);
  const base = `${registryEndpoint(registry, scheme).apiBase}/v2/${repository}`;
  let authorization: string | undefined;
  return async (path: string, request: Request): Promise<Response> => {
    const sent = await sendChallenged(get, `${base}/${path}`, request, auth, `repository:${repository}:pull`, authorization);
    authorization = sent.authorization;
    return sent.answer;
  };
}

/** Whether `a` and `b` name the same registry, as Docker resolves them (`docker.io` and its aliases are one). */
export const sameRegistry = (a: string, b: string): boolean => registryEndpoint(a).dockerAuthKey === registryEndpoint(b).dockerAuthKey;

/** What a connection test found; `message` is Relay's own words, never the registry's answer body. */
export interface RegistryTestResult {
  readonly ok: boolean;
  /** The registry's final HTTP status, or null when it could not be reached. */
  readonly status: number | null;
  readonly message: string;
}

const REFUSED: Readonly<Record<number, string>> = {
  401: 'The registry refused these credentials',
  403: 'These credentials are not allowed to use this registry',
  404: 'No registry API answers at this host',
};

/** The words for a registry answer that is not a success. */
function refusal(status: number, anonymous: boolean): string {
  return status === 401 && anonymous ? 'The registry needs credentials' : (REFUSED[status] ?? `The registry answered HTTP ${status}`);
}

/** Relay's own words for a failed registry call; `error` text is scrubbed of `auth` before it is shown. */
function failure(registry: string, error: unknown, auth: RegistryAuth | undefined): RegistryTestResult {
  if (error instanceof TokenRefused) return { ok: false, status: error.status, message: REFUSED[error.status] ?? error.message };
  return { ok: false, status: null, message: redactSecret(`Could not reach ${registry}: ${error instanceof Error ? error.message : String(error)}`, auth) };
}

/**
 * Signs in to `registry` as a client would: `GET /v2/` (never `HEAD`, which GHCR answers 405), answering its Basic
 * or Bearer challenge once. The registry's answer body is never read, so nothing it says reaches the owner. Signing in
 * proves nothing about push access: `testRegistryRepositories` does.
 */
export async function testRegistryConnection(get: Fetch, registry: string, auth?: RegistryAuth, scheme: RegistryScheme = 'auto'): Promise<RegistryTestResult> {
  try {
    const url = `${registryEndpoint(registry, scheme).apiBase}/v2/`;
    const { answer } = await sendChallenged(get, url, { method: 'GET', accept: 'application/json' }, auth, '');
    await answer.body?.cancel();
    if (answer.ok) return { ok: true, status: answer.status, message: `Connected to ${registry}` };
    return { ok: false, status: answer.status, message: refusal(answer.status, auth === undefined) };
  } catch (error) {
    return failure(registry, error, auth);
  }
}

/** One repository's push check: `image` as the owner named it. */
export interface RepositoryTestResult extends RegistryTestResult {
  readonly image: string;
}

/** The sign-in outcome plus, when it succeeded, one push check per repository, in the order asked. */
export interface RegistryRepositoriesResult extends RegistryTestResult {
  readonly repositories: readonly RepositoryTestResult[];
}

/** Drops the upload session a successful probe opened. Best effort, and only ever to the registry that opened it. */
async function cancelUpload(get: Fetch, from: string, answer: Response, authorization: string | undefined): Promise<void> {
  const location = answer.headers.get('location');
  if (location === null) return;
  try {
    const target = new URL(location, from);
    if (target.origin !== new URL(from).origin) return;
    const gone = await send(get, target.href, { method: 'DELETE', accept: 'application/json' }, authorization);
    await gone.body?.cancel();
  } catch {
    // the probe already answered; a session that cannot be dropped expires on the registry by itself
  }
}

/**
 * Whether `image` can be pushed to: starts a blob upload (`POST /v2/<repo>/blobs/uploads/`, no body), which a
 * read-only token is refused (a `GET /v2/` or a manifest read passes with one), then drops the session it opened.
 */
export async function testRepositoryPush(get: Fetch, registry: string, image: string, auth?: RegistryAuth, scheme: RegistryScheme = 'auto'): Promise<RepositoryTestResult> {
  try {
    const repository = repositoryOf(registry, image);
    const url = `${registryEndpoint(registry, scheme).apiBase}/v2/${repository}/blobs/uploads/`;
    const { answer, authorization } = await sendChallenged(get, url, { method: 'POST', accept: 'application/json' }, auth, `repository:${repository}:pull,push`);
    await answer.body?.cancel();
    if (answer.status === 202) {
      await cancelUpload(get, url, answer, authorization);
      return { image, ok: true, status: 202, message: `Can push to ${image}` };
    }
    const message = auth !== undefined && (answer.status === 401 || answer.status === 403) ? `These credentials cannot push to ${image}` : refusal(answer.status, auth === undefined);
    return { image, ok: false, status: answer.status, message };
  } catch (error) {
    return { image, ...failure(registry, error, auth) };
  }
}

/**
 * Signs in to `registry`, then checks push access to every repository in `images`; ok only when all of them pass. A
 * failed sign-in answers no repositories: nothing could be checked.
 */
export async function testRegistryRepositories(
  get: Fetch, registry: string, images: readonly string[], auth?: RegistryAuth, scheme: RegistryScheme = 'auto',
): Promise<RegistryRepositoriesResult> {
  const signedIn = await testRegistryConnection(get, registry, auth, scheme);
  if (!signedIn.ok) return { ...signedIn, repositories: [] };
  const repositories = await Promise.all(images.map((image) => testRepositoryPush(get, registry, image, auth, scheme)));
  const failed = repositories.filter((each) => !each.ok);
  if (failed.length === 0) return { ...signedIn, message: `Can push to ${images.length === 1 ? images[0]! : `all ${images.length} repositories`}`, repositories };
  return { ok: false, status: failed[0]!.status, message: `Cannot push to ${failed.map((each) => each.image).join(', ')}`, repositories };
}

/** The registry's digest for `image:tag`, or null when the registry cannot say. */
export async function latestDigest(get: Fetch, registry: string, image: string, tag: string, auth?: RegistryAuth, scheme: RegistryScheme = 'auto'): Promise<string | null> {
  try {
    const answer = await imageClient(get, registry, image, auth, scheme)(`manifests/${encodeURIComponent(tag)}`, { method: 'HEAD', accept: MANIFEST_ACCEPT });
    return answer.ok ? answer.headers.get('docker-content-digest')?.trim() || null : null;
  } catch {
    // an unreachable or refusing registry is reported as "cannot say", which `/status` shows as no update known
    return null;
  }
}

/** The OCI distribution spec's tag grammar. */
const OCI_TAG = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;

/** What a tag probe found: `error` is a registry that could not say (refused, throttled, down, unreachable), never a missing tag. */
export interface TagProbe {
  readonly status: 'exists' | 'missing' | 'error';
  /** The manifest digest the registry reported, when the tag exists. */
  readonly digest: string | null;
  /** Relay's own words for why the registry could not say; null unless `status` is `error`. */
  readonly error: string | null;
}

/** One tag to look for and the caller's own id for it. */
export interface TagProbeTarget {
  readonly id: string;
  readonly image: string;
  readonly tag: string;
}

/**
 * Whether `image:tag` exists: `HEAD /v2/<repo>/manifests/<tag>`. Only a `200` is `exists` and only a `404` is `missing`;
 * every other answer (`401`, `403`, `429`, `5xx`, a timeout, a network failure) is `error`, so a registry that could not
 * say is never mistaken for an unpublished tag.
 */
export async function probeRegistryTag(get: Fetch, registry: string, image: string, tag: string, auth?: RegistryAuth, scheme: RegistryScheme = 'auto'): Promise<TagProbe> {
  // `encodeURIComponent` leaves `.` and `..` intact, which would resolve to the repository's own path.
  if (!OCI_TAG.test(tag)) return { status: 'error', digest: null, error: `"${tag}" is not a valid image tag` };
  try {
    const answer = await imageClient(get, registry, image, auth, scheme)(`manifests/${encodeURIComponent(tag)}`, { method: 'HEAD', accept: MANIFEST_ACCEPT });
    await answer.body?.cancel();
    if (answer.status === 200) return { status: 'exists', digest: answer.headers.get('docker-content-digest')?.trim() || null, error: null };
    if (answer.status === 404) return { status: 'missing', digest: null, error: null };
    return { status: 'error', digest: null, error: refusal(answer.status, auth === undefined) };
  } catch (error) {
    return { status: 'error', digest: null, error: failure(registry, error, auth).message };
  }
}

/**
 * `probeRegistryTag` for each of `targets`, at most four at once and all within one 15 s budget: a probe still running
 * when it runs out answers `error`. Results come back in the order asked.
 */
export async function probeRegistryTags(
  get: Fetch, registry: string, targets: readonly TagProbeTarget[], auth?: RegistryAuth, scheme: RegistryScheme = 'auto', budgetMs: number = PROBE_BUDGET_MS,
): Promise<readonly (TagProbeTarget & TagProbe)[]> {
  const budget = AbortSignal.timeout(budgetMs);
  const bounded: Fetch = (input, init) => get(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, budget]) : budget });
  const results: (TagProbeTarget & TagProbe)[] = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    for (let at = next++; at < targets.length; at = next++) {
      const target = targets[at]!;
      results[at] = { ...target, ...(await probeRegistryTag(bounded, registry, target.image, target.tag, auth, scheme)) };
    }
  };
  await Promise.all(Array.from({ length: Math.min(PROBE_CONCURRENCY, targets.length) }, worker));
  return results;
}

interface Manifest {
  readonly config?: { readonly digest?: unknown };
  readonly manifests?: readonly { readonly digest?: unknown; readonly platform?: { readonly architecture?: unknown } }[];
}

/**
 * The `RELAY_VERSION` baked into the image behind `digest`, read from its config blob (a few KB), or null when the image
 * carries none or the registry cannot say. A multi-arch index is followed to its first real platform's manifest.
 */
export async function registryVersion(get: Fetch, registry: string, image: string, digest: string, auth?: RegistryAuth, scheme: RegistryScheme = 'auto'): Promise<string | null> {
  try {
    const request = imageClient(get, registry, image, auth, scheme);
    const json = async (path: string, accept: string): Promise<unknown> => {
      const answer = await request(path, { method: 'GET', accept });
      if (!answer.ok) throw new Error(`registry answered ${answer.status}`);
      return boundedJson(answer);
    };
    let manifest = (await json(`manifests/${digest}`, MANIFEST_ACCEPT)) as Manifest;
    // attestation entries in an index have platform "unknown"; the first one with a real architecture is the image
    const entry = manifest.manifests?.find((m) => typeof m.digest === 'string' && m.platform?.architecture !== 'unknown');
    if (entry !== undefined) manifest = (await json(`manifests/${entry.digest as string}`, MANIFEST_ACCEPT)) as Manifest;
    const configDigest = manifest.config?.digest;
    if (typeof configDigest !== 'string') return null;
    const config = (await json(`blobs/${configDigest}`, 'application/json')) as { config?: { Env?: unknown } };
    const env = Array.isArray(config.config?.Env) ? (config.config.Env as unknown[]) : [];
    const line = env.find((value): value is string => typeof value === 'string' && value.startsWith(VERSION_ENV));
    return line?.slice(VERSION_ENV.length).trim() || null;
  } catch {
    return null;
  }
}
