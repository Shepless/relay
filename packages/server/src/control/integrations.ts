// The host's integration connections: the only code that seals, opens or hands out their secrets. Every answer carries
// a connection's masked hint at most; a secret leaves this module only as the credentials of one sidecar request.
import type { IntegrationConnection } from '@relay-v3/contract';
import type { GlobalStore } from '@relay-v3/storage';
import { randomUUID } from 'node:crypto';
import { assertRepositoryPath, registryEndpoint, sameRegistry, testRegistryConnection, testRegistryRepositories, type RegistryScheme, type RegistryTestResult, type RepositoryTestResult } from '../updater/registry';
import { CodedError } from '../ws/project-served';
import type { SecretBox } from './secret-box';
import type { RegistryAccess, RegistryCredentials, UpdateSource } from './server-ops';

type Fetch = typeof fetch;

/** A Docker / OCI registry connection's non-secret settings. */
interface RegistryConfig {
  readonly registry: string;
  readonly username: string;
  readonly scheme?: RegistryScheme;
}

interface AddInput {
  readonly integrationKey: 'docker-registry';
  readonly label: string;
  readonly config: RegistryConfig;
  readonly secret?: string;
}

/** `secret` left out keeps the stored one; null clears it. */
interface EditInput {
  readonly id: string;
  readonly label?: string;
  readonly config?: RegistryConfig;
  readonly secret?: string | null;
}

/** Tests the stored connection `id`, or (without one) an unsaved `config`; `config` and `secret` override what is stored. */
interface TestInput {
  readonly id?: string;
  readonly config?: RegistryConfig;
  readonly secret?: string;
  readonly image?: string;
  readonly images?: readonly string[];
}

const MAX_FIELD = 4_096;
const SCHEMES: readonly string[] = ['auto', 'http', 'https'];
const UNREADABLE = 'Re-enter the access token in Integrations: it cannot be read with this host\'s key';

/** `value` as a non-empty bounded string, else an `invalid` refusal naming `what` (never echoing the value). */
function field(value: unknown, what: string): string {
  if (typeof value !== 'string' || value.trim() === '' || value.length > MAX_FIELD) throw new CodedError('invalid', `${what} must be a non-empty text`);
  return value.trim();
}

/** An access token exactly as given (never trimmed: it is compared byte for byte), refused when empty or oversized. */
function secretOf(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '' || value.length > MAX_FIELD) throw new CodedError('invalid', 'Access token must be a non-empty text');
  return value;
}

/** The config as stored: registry host lower-cased and checked, user name usable in a Basic credential. */
function registryConfig(config: { readonly [K in keyof RegistryConfig]?: unknown }): RegistryConfig {
  const registry = field(config.registry, 'Registry host').toLowerCase();
  try {
    registryEndpoint(registry);
  } catch {
    throw new CodedError('invalid', 'Registry host must be host[:port], e.g. docker.io or ghcr.io');
  }
  const username = field(config.username, 'Username');
  // a colon cannot be told apart from the separator in a Basic credential
  if (username.includes(':')) throw new CodedError('invalid', 'Username must not contain ":"');
  const { scheme } = config;
  if (scheme !== undefined && (typeof scheme !== 'string' || !SCHEMES.includes(scheme))) throw new CodedError('invalid', 'Scheme must be auto, http or https');
  return { registry, username, ...(scheme === undefined ? {} : { scheme: scheme as RegistryScheme }) };
}

/** Whether two configs sign in at the exact same endpoint (host and scheme): the only place a stored secret may be sent. */
function sameEndpoint(a: RegistryConfig, b: RegistryConfig): boolean {
  return registryEndpoint(a.registry, a.scheme).apiBase === registryEndpoint(b.registry, b.scheme).apiBase;
}

/** Every repository a test names, `image` and `images` together, each once. */
const imagesToTest = ({ image, images = [] }: TestInput): string[] => {
  const named = [...new Set([...(image === undefined ? [] : [image]), ...images])];
  for (const each of named) {
    try {
      assertRepositoryPath(each);
    } catch (error) {
      throw new CodedError('invalid', error instanceof Error ? error.message : String(error));
    }
  }
  return named;
};

/** Sealed secret rows the service reads: the store's own shape. */
type SecretRow = NonNullable<ReturnType<GlobalStore['integrations']['secretRow']>>;

/** The host's Docker / OCI registry connections: listed, changed, tested and (for the sidecar only) resolved to credentials. */
export class IntegrationsService {
  constructor(
    private readonly store: GlobalStore,
    private readonly box: SecretBox,
    private readonly get: Fetch = fetch,
    private readonly now: () => number = Date.now,
    private readonly newId: () => string = randomUUID,
  ) {}

  /** Every connection with its masked hint at most, in label order. */
  list(): IntegrationConnection[] {
    return this.store.integrations.list();
  }

  add(input: AddInput): IntegrationConnection {
    const id = this.newId();
    const secret = input.secret === undefined ? undefined : this.box.seal(id, secretOf(input.secret));
    this.store.integrations.save({ id, integrationKey: input.integrationKey, label: field(input.label, 'Label'), config: { ...registryConfig(input.config) }, ...(secret ? { secret } : {}) });
    return this.connection(id);
  }

  edit(input: EditInput): IntegrationConnection {
    const stored = this.connection(input.id);
    const secret = input.secret === undefined ? undefined : input.secret === null ? null : this.box.seal(input.id, secretOf(input.secret));
    const config = registryConfig(input.config ?? stored.config);
    // the kept token was saved for the old endpoint: moving it elsewhere would let any caller of `edit` + `test` read it off the wire
    if (stored.hasSecret && input.secret === undefined && !sameEndpoint(registryConfig(stored.config), config)) {
      throw new CodedError('invalid', `Enter the access token for ${config.registry}, or clear the saved one: it is only sent to ${registryConfig(stored.config).registry}`);
    }
    this.store.integrations.save({
      id: input.id,
      integrationKey: stored.integrationKey,
      label: input.label === undefined ? stored.label : field(input.label, 'Label'),
      config: { ...config },
      ...(secret === undefined ? {} : { secret }),
    });
    return this.connection(input.id);
  }

  remove(id: string): void {
    if (!this.store.integrations.remove(id)) throw new CodedError('notFound', `No connection ${id}`);
  }

  /**
   * Signs in to the registry and, for `image` and `images`, checks push access to each repository. Only a plain
   * sign-in of a stored connection exactly as stored records its outcome: one with unsaved edits says nothing about
   * what is saved, and one that names repositories says nothing about the connection as a whole.
   */
  async test(input: TestInput): Promise<RegistryTestResult & { testedAt: number; repositories?: readonly RepositoryTestResult[] }> {
    const row = input.id === undefined ? undefined : this.secretRow(input.id);
    if (row === undefined && input.config === undefined) throw new CodedError('invalid', 'Test a saved connection by id, or give a config to test');
    const config = registryConfig(input.config ?? row!.config);
    const secret = this.secretToTest(input, row, config);
    if (secret === null) return { ok: false, status: null, message: UNREADABLE, testedAt: this.now() };
    const auth = secret === undefined ? undefined : { username: config.username, password: secret };
    const images = imagesToTest(input);
    if (images.length > 0) return { ...(await testRegistryRepositories(this.get, config.registry, images, auth, config.scheme)), testedAt: this.now() };
    const result = await testRegistryConnection(this.get, config.registry, auth, config.scheme);
    if (row !== undefined) this.recordAsStored(row, input, result);
    return { ...result, testedAt: this.now() };
  }

  /** Records a sign-in outcome on a stored connection, unless the test used unsaved edits. */
  private recordAsStored(row: SecretRow, input: TestInput, result: RegistryTestResult): void {
    if (input.config !== undefined || input.secret !== undefined) return;
    this.store.integrations.recordTest(row.id, { status: result.ok ? 'connected' : 'error', error: result.ok ? null : result.message });
  }

  /**
   * The secret a test signs in with: the one given, else the stored one; undefined for none, null when unreadable. A
   * stored secret is only sent to the exact endpoint (host and scheme) it was saved for, so an unsaved config can never
   * redirect it to another registry or downgrade it to plain HTTP.
   */
  private secretToTest(input: TestInput, row: SecretRow | undefined, config: RegistryConfig): string | null | undefined {
    if (input.secret !== undefined) return secretOf(input.secret);
    if (!row?.secretBlob) return undefined;
    const saved = registryConfig(row.config);
    if (!sameEndpoint(saved, config)) {
      throw new CodedError('invalid', `Enter the access token to test ${config.registry}: the saved one is only sent to ${saved.registry}`);
    }
    return this.open(row, row.secretBlob);
  }

  /**
   * The credentials a release job pushes to `registry` with. Refused when the connection is gone, is not a registry
   * connection, or is for another host: an engine can never point a connection's credentials at a registry it was not
   * saved for. The saved scheme goes with them, so an explicit `https` is never downgraded and an `http` host is reached.
   */
  resolveRegistryAuth(connectionId: string, registry: string): RegistryAccess {
    const row = this.store.integrations.secretRow(connectionId);
    if (row === undefined) throw new CodedError('notFound', `Registry connection ${connectionId} was removed: choose another in Project Settings`);
    if (row.integrationKey !== 'docker-registry') throw new CodedError('invalid', `Connection ${row.label} is not a Docker / OCI registry connection`);
    const saved = registryConfig(row.config);
    let matches = false;
    try {
      matches = sameRegistry(saved.registry, registry);
    } catch {
      // an invalid host from the engine matches nothing
    }
    if (!matches) throw new CodedError('invalid', `Connection ${row.label} is for ${saved.registry}, not ${registry.slice(0, 100)}`);
    return { auth: this.credentials(row, saved), ...(saved.scheme === undefined ? {} : { scheme: saved.scheme }) };
  }

  /** The registry and credentials the self-update reads Relay's image from: none when no update connection is chosen. */
  resolveUpdateAuth(connectionId: string | null | undefined): UpdateSource | undefined {
    if (connectionId === null || connectionId === undefined) return undefined;
    const row = this.store.integrations.secretRow(connectionId);
    if (row === undefined) throw new CodedError('notFound', `Update connection ${connectionId} was removed: choose another in System Settings`);
    if (row.integrationKey !== 'docker-registry') throw new CodedError('invalid', `Connection ${row.label} is not a Docker / OCI registry connection`);
    const config = registryConfig(row.config);
    return { registry: config.registry, auth: this.credentials(row, config), ...(config.scheme === undefined ? {} : { scheme: config.scheme }) };
  }

  private credentials(row: SecretRow, config: RegistryConfig): RegistryCredentials {
    if (row.secretBlob === null) throw new CodedError('invalid', `Connection ${row.label} has no access token: enter it in Integrations`);
    const password = this.open(row, row.secretBlob);
    if (password === null) throw new CodedError('invalid', `Connection ${row.label}: ${UNREADABLE}`);
    return { username: config.username, password };
  }

  /** The secret `blob` seals, or null when this host's key cannot open it (the connection is then marked `needs_secret`). */
  private open(row: SecretRow, blob: Uint8Array): string | null {
    const secret = this.box.open(row.id, blob, row.keyVersion);
    // already marked: rewriting the row would announce a change that re-reads it (and so spin) for nothing new
    if (secret === null && this.store.integrations.get(row.id)?.status !== 'needs_secret') this.store.integrations.recordTest(row.id, { status: 'needs_secret', error: UNREADABLE });
    return secret;
  }

  private secretRow(id: string): SecretRow {
    const row = this.store.integrations.secretRow(id);
    if (row === undefined) throw new CodedError('notFound', `No connection ${id}`);
    return row;
  }

  private connection(id: string): IntegrationConnection {
    const connection = this.store.integrations.get(id);
    if (connection === undefined) throw new CodedError('notFound', `No connection ${id}`);
    return connection;
  }
}
