// The host's external MCP servers: the one entry point for the web UI and Lead, so bounds, masking and the
// secret-never-follows-a-moved-endpoint rule are enforced once. The only code that seals or opens header and env values.
import {
  isLoopbackUrl,
  launchConfigProblems,
  mcpAttachable,
  mcpNameProblem,
  mcpSlugOf,
  mcpUrlProblem,
  MCP_LIMITS,
  type McpRoleScope,
  type McpServer,
} from '@relay-v3/contract';
import type { GlobalStore } from '@relay-v3/storage';
import { randomUUID } from 'node:crypto';
import { guardedFetch } from '../mcp/bounded-fetch';
import { probeHttp } from '../mcp/probe-http';
import { probeStdio } from '../mcp/probe-stdio';
import { CodedError } from '../ws/project-served';
import type { SecretBox } from './secret-box';

type EntryKind = 'header' | 'env';

/** One header or env row: `value` omitted keeps the stored one; `sealed` defaults to true. */
interface McpEntryInput {
  readonly key: string;
  readonly value?: string;
  readonly sealed?: boolean;
}

export type McpConfig =
  | { readonly transport: 'http'; readonly url: string; readonly authMode: McpServer['authMode']; readonly headers?: readonly McpEntryInput[] }
  | { readonly transport: 'stdio'; readonly command: string; readonly args: readonly string[]; readonly env?: readonly McpEntryInput[] };

interface TestInput {
  /** A saved server as stored (alone), or the stored values a draft `config` falls back on. */
  readonly id?: string;
  readonly config?: McpConfig;
}

export interface McpTestResult {
  readonly ok: boolean;
  readonly message: string;
  readonly toolCount: number | null;
  readonly toolNames: readonly string[];
  readonly httpKind: 'http' | 'sse' | null;
  readonly authRequired: boolean;
  readonly testedAt: number;
}

interface McpDeps {
  /** Replaces the connect-time-guarded network fetch; tests inject a scripted one. */
  readonly fetch?: typeof fetch;
  readonly version: string;
  readonly now: () => number;
  readonly newId: () => string;
  /** The current OAuth access token of a signed-in server, or null when there is none. */
  readonly bearerFor: (serverId: string) => Promise<string | null>;
  readonly probeHttp: typeof probeHttp;
  readonly probeStdio: typeof probeStdio;
}

/** What is probed and stored, validated: the URL or command with its rows, `value`-less rows still to be filled from storage. */
interface Draft {
  readonly transport: McpServer['transport'];
  readonly url: string | null;
  readonly authMode: McpServer['authMode'];
  readonly command: string | null;
  readonly args: readonly string[];
  readonly kind: EntryKind;
  readonly entries: readonly { readonly key: string; readonly value?: string; readonly sealed: boolean }[];
}

const MAX_PROBES = 4;
const MAX_NAMES_BYTES = 4_000;
const HEADER_KEY = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RESERVED_HEADERS = new Set(['host', 'content-length', 'content-type', 'accept', 'connection', 'transfer-encoding', 'mcp-session-id', 'mcp-protocol-version']);
export const UNREADABLE = "Re-enter the values of this server: they cannot be read with this host's key";
const BUSY = 'Too many tests running — try again in a moment';
const SIGN_IN = 'Sign in to this server first';

const invalid = (message: string): CodedError => new CodedError('invalid', message);

/** The names kept with a saved test: at most 100, each cut to 64 characters, stopping once the JSON would reach 4,000 bytes. */
function boundNames(names: readonly string[]): string[] {
  const kept: string[] = [];
  for (const name of names.slice(0, MCP_LIMITS.toolNames)) {
    kept.push(name.slice(0, MCP_LIMITS.toolName));
    if (Buffer.byteLength(JSON.stringify(kept)) >= MAX_NAMES_BYTES) {
      kept.pop();
      break;
    }
  }
  return kept;
}

function headerKeyProblem(key: string, authMode: McpServer['authMode']): string | null {
  const lower = key.toLowerCase();
  if (!HEADER_KEY.test(key)) return `${JSON.stringify(key)} is not a valid header name`;
  if (RESERVED_HEADERS.has(lower)) return `the ${key} header is set by Relay`;
  if (lower === 'authorization' && authMode === 'oauth') return 'An Authorization header cannot be used with OAuth sign-in';
  return null;
}

function entryProblem(kind: EntryKind, entry: McpEntryInput, authMode: McpServer['authMode']): string | null {
  const { key, value } = entry;
  if (key.length > MCP_LIMITS.key) return `a ${kind} name is at most ${MCP_LIMITS.key} characters`;
  if (kind === 'env' && !ENV_KEY.test(key)) return `environment variable ${JSON.stringify(key)} is not a valid name`;
  const keyProblem = kind === 'header' ? headerKeyProblem(key, authMode) : null;
  if (keyProblem !== null) return keyProblem;
  if (value !== undefined && (value === '' || value.length > MCP_LIMITS.value || /[\r\n]/.test(value))) {
    return `the value of ${key} must be 1 to ${MCP_LIMITS.value} characters on one line`;
  }
  return null;
}

function entriesOf(kind: EntryKind, entries: readonly McpEntryInput[], authMode: McpServer['authMode']): Draft['entries'] {
  if (entries.length > MCP_LIMITS.entries) throw invalid(`at most ${MCP_LIMITS.entries} ${kind} rows`);
  const seen = new Set<string>();
  for (const entry of entries) {
    const problem = entryProblem(kind, entry, authMode);
    if (problem !== null) throw invalid(problem);
    const id = kind === 'header' ? entry.key.toLowerCase() : entry.key;
    if (seen.has(id)) throw invalid(`${entry.key} is listed twice`);
    seen.add(id);
  }
  return entries.map(({ key, value, sealed }) => ({ key, ...(value === undefined ? {} : { value }), sealed: sealed ?? true }));
}

/** `config` validated against §7.1 and normalized; nothing is read from or written to storage. */
function draftOf(config: McpConfig): Draft {
  if (config.transport === 'http') {
    const problem = mcpUrlProblem(config.url);
    if (problem !== null) throw invalid(problem);
    const headers = config.headers ?? [];
    if (config.authMode === 'none' && headers.length > 0) throw invalid('Headers need the Headers or OAuth sign-in mode');
    return { transport: 'http', url: config.url, authMode: config.authMode, command: null, args: [], kind: 'header', entries: entriesOf('header', headers, config.authMode) };
  }
  if (config.args.length > MCP_LIMITS.args || config.args.some((arg) => arg.length > MCP_LIMITS.arg)) {
    throw invalid(`at most ${MCP_LIMITS.args} arguments of ${MCP_LIMITS.arg} characters`);
  }
  const entries = entriesOf('env', config.env ?? [], 'none');
  const problems = launchConfigProblems({ command: config.command, args: config.args, env: Object.fromEntries(entries.map((entry) => [entry.key, ''])) });
  if (problems.length > 0) throw invalid(problems.join('; '));
  return { transport: 'stdio', url: null, authMode: 'none', command: config.command, args: config.args, kind: 'env', entries };
}

/** The stored server as the draft a test of it as stored runs: every row keeps its stored value. */
function storedDraft(server: McpServer): Draft {
  const kind: EntryKind = server.transport === 'http' ? 'header' : 'env';
  return {
    transport: server.transport,
    url: server.url,
    authMode: server.authMode,
    command: server.command,
    args: server.args,
    kind,
    entries: server.entries.filter((entry) => entry.kind === kind).map(({ key, sealed }) => ({ key, sealed })),
  };
}

/** Whether a stored value would follow the draft to a different endpoint or program: it then must be entered again. */
function moved(stored: McpServer, draft: Draft): boolean {
  if (stored.transport !== draft.transport) return true;
  if (draft.transport === 'http') return new URL(stored.url ?? '').origin !== new URL(draft.url ?? '').origin;
  return stored.command !== draft.command || JSON.stringify(stored.args) !== JSON.stringify(draft.args);
}

/** Refuses a row without a value when it has none stored to keep, or when the endpoint moved. */
function assertKeepable(stored: McpServer | undefined, draft: Draft): void {
  const keeping = draft.entries.filter((entry) => entry.value === undefined);
  if (keeping.length === 0) return;
  if (stored !== undefined && moved(stored, draft)) throw invalid('This server moved: enter every header or env value again');
  for (const { key } of keeping) {
    if (!stored?.entries.some((entry) => entry.kind === draft.kind && entry.key === key)) throw invalid(`Enter a value for ${key}: none is stored`);
  }
}

/** The host's external MCP servers: listed, changed, tested and switched on per project. */
export class McpServersService {
  private running = 0;
  private readonly deps: McpDeps;

  constructor(
    private readonly store: GlobalStore,
    private readonly box: SecretBox,
    deps: Partial<McpDeps> = {},
  ) {
    this.deps = {
      version: '0',
      now: Date.now,
      newId: randomUUID,
      bearerFor: async () => null,
      probeHttp,
      probeStdio,
      ...deps,
    };
  }

  /** Every server by name; unlocked rows carry their readable value, sealed ones never do. */
  list(): McpServer[] {
    const servers = this.store.mcpServers.list();
    const unlocked = this.store.mcpServers.unlockedRows();
    return servers.map((server) => this.reveal(server, unlocked.get(server.id) ?? []));
  }

  add(input: { readonly name: string; readonly defaultScope?: McpRoleScope; readonly config: McpConfig }): McpServer {
    const draft = draftOf(input.config);
    const slug = this.slugOf(input.name);
    const servers = this.store.mcpServers.list();
    if (servers.length >= MCP_LIMITS.servers) throw new CodedError('conflict', `At most ${MCP_LIMITS.servers} MCP servers can be added`);
    this.assertSlugFree(servers, slug);
    assertKeepable(undefined, draft);
    const id = this.deps.newId();
    this.store.mcpServers.save({ ...this.input(id, input.name, slug, input.defaultScope ?? 'lead_and_playbooks', draft) });
    return this.reveal(this.server(id));
  }

  edit(input: { readonly id: string; readonly name?: string; readonly defaultScope?: McpRoleScope; readonly config?: McpConfig }): McpServer {
    const stored = this.server(input.id);
    const name = input.name ?? stored.name;
    const slug = this.slugOf(name);
    this.assertSlugFree(this.store.mcpServers.list(), slug, input.id);
    const draft = input.config === undefined ? storedDraft(stored) : draftOf(input.config);
    assertKeepable(stored, draft);
    // tokens are bound to the resource they were issued for
    if (stored.url !== draft.url || (stored.authMode === 'oauth' && draft.authMode !== 'oauth')) this.store.mcpServers.clearOauth(input.id);
    this.store.mcpServers.save(this.input(input.id, name, slug, input.defaultScope ?? stored.defaultScope, draft));
    return this.reveal(this.server(input.id));
  }

  remove(id: string): void {
    if (!this.store.mcpServers.remove(id)) throw new CodedError('notFound', `No MCP server ${id}`);
  }

  /**
   * Connects and lists the tools. Only a test of a saved server exactly as stored records its outcome: a draft says
   * nothing about what is saved. At most four probes run at once host-wide.
   */
  async test(input: TestInput): Promise<McpTestResult> {
    if (input.id === undefined && input.config === undefined) throw invalid('Test a saved server by id, or give a config to test');
    const stored = input.id === undefined ? undefined : this.server(input.id);
    const draft = input.config === undefined ? storedDraft(stored!) : draftOf(input.config);
    if (input.config !== undefined) assertKeepable(stored, draft);
    if (this.running >= MAX_PROBES) return this.result({ ok: false, message: BUSY });
    this.running++;
    try {
      const ready = await this.prepare(stored, draft);
      // a test that could not run says nothing new about the server: unreadable values are already marked, and a
      // sign-in still to come must not leave an error behind that outlives it
      if ('skipped' in ready) return ready.skipped;
      const result = await this.probe(draft, ready.values);
      if (stored !== undefined && input.config === undefined) this.record(stored, result);
      return result;
    } finally {
      this.running--;
    }
  }

  bindings(projectId: string): { serverId: string; scope: McpRoleScope }[] {
    return this.store.mcpServers.bindings(projectId);
  }

  /** Switches a server on for the project (only while it is attachable) or off (always); `scope` omitted keeps or takes the server's default. */
  setBinding(projectId: string, serverId: string, enabled: boolean, scope?: McpRoleScope): { serverId: string; scope: McpRoleScope }[] {
    if (this.store.projects.get(projectId) === undefined) throw new CodedError('notFound', `No project ${projectId}`);
    const server = this.server(serverId);
    if (!enabled) this.store.mcpServers.setBinding(projectId, serverId, null);
    else {
      if (!mcpAttachable(server)) throw new CodedError('conflict', `${server.name} cannot be switched on until it is connected`);
      const current = this.bindings(projectId).find((binding) => binding.serverId === serverId);
      this.store.mcpServers.setBinding(projectId, serverId, scope ?? current?.scope ?? server.defaultScope);
    }
    return this.bindings(projectId);
  }

  private slugOf(name: string): string {
    const problem = mcpNameProblem(name);
    if (problem !== null) throw invalid(problem);
    return mcpSlugOf(name);
  }

  private assertSlugFree(servers: readonly McpServer[], slug: string, selfId?: string): void {
    if (servers.some((server) => server.slug === slug && server.id !== selfId)) throw new CodedError('conflict', `Another MCP server already uses the name ${slug}`);
  }

  private server(id: string): McpServer {
    const server = this.store.mcpServers.get(id);
    if (server === undefined) throw new CodedError('notFound', `No MCP server ${id}`);
    return server;
  }

  private input(id: string, name: string, slug: string, defaultScope: McpRoleScope, draft: Draft): Parameters<GlobalStore['mcpServers']['save']>[0] {
    return {
      id,
      name,
      slug,
      transport: draft.transport,
      url: draft.url,
      authMode: draft.authMode,
      command: draft.command,
      args: draft.args,
      defaultScope,
      entries: draft.entries.map(({ key, value, sealed }) => ({
        kind: draft.kind,
        key,
        sealed,
        ...(value === undefined ? {} : { secret: this.box.seal(`${id}:${draft.kind}:${key}`, value) }),
      })),
    };
  }

  /** The value `row` seals for server `id`, or null (marking the server `error` once) when this host's key cannot open it. */
  private open(id: string, row: { kind: string; key: string; blob: Uint8Array; keyVersion: number }): string | null {
    const value = this.box.open(`${id}:${row.kind}:${row.key}`, row.blob, row.keyVersion);
    if (value !== null) return value;
    const server = this.store.mcpServers.get(id);
    // already marked: rewriting would announce a change that re-reads the list for nothing new
    if (server !== undefined && !(server.status === 'error' && server.lastError === UNREADABLE)) {
      this.store.mcpServers.recordTest(id, { status: 'error', toolCount: null, toolNames: [], httpKind: null, error: UNREADABLE });
    }
    return null;
  }

  /** `rows` are the server's stored values, when the caller has already read them. */
  private reveal(server: McpServer, rows?: ReturnType<GlobalStore['mcpServers']['secretRows']>): McpServer {
    if (server.entries.every((entry) => entry.sealed)) return server;
    const stored = rows ?? this.store.mcpServers.secretRows(server.id);
    const entries = server.entries.map((entry) => {
      const row = entry.sealed ? undefined : stored.find((candidate) => candidate.kind === entry.kind && candidate.key === entry.key);
      return row === undefined ? entry : { ...entry, value: this.open(server.id, row) };
    });
    return { ...server, entries };
  }

  /** Every row's value: the given one, else the stored one; null when a stored one cannot be opened. */
  private valuesOf(stored: McpServer | undefined, draft: Draft): Record<string, string> | null {
    const rows = stored !== undefined && draft.entries.some((entry) => entry.value === undefined) ? this.store.mcpServers.secretRows(stored.id) : [];
    const values: Record<string, string> = {};
    for (const entry of draft.entries) {
      const row = rows.find((candidate) => candidate.kind === draft.kind && candidate.key === entry.key);
      const value = entry.value ?? (row === undefined ? null : this.open(stored!.id, row));
      if (value === null) return null;
      values[entry.key] = value;
    }
    return values;
  }

  /** The env or headers the probe sends, or the result of a test that cannot run (and so is never recorded). */
  private async prepare(stored: McpServer | undefined, draft: Draft): Promise<{ values: Record<string, string> } | { skipped: McpTestResult }> {
    const values = this.valuesOf(stored, draft);
    if (values === null) return { skipped: this.result({ ok: false, message: UNREADABLE }) };
    if (draft.authMode !== 'oauth') return { values };
    // a token is only sent to the resource it was issued for
    const bearer = stored !== undefined && stored.url === draft.url ? await this.deps.bearerFor(stored.id) : null;
    if (bearer === null) return { skipped: this.result({ ok: false, message: SIGN_IN, authRequired: true }) };
    return { values: { ...values, Authorization: `Bearer ${bearer}` } };
  }

  private async probe(draft: Draft, values: Record<string, string>): Promise<McpTestResult> {
    if (draft.transport === 'stdio') {
      return this.result(await this.deps.probeStdio({ command: draft.command!, args: draft.args, env: values }, { version: this.deps.version }));
    }
    return this.result(await this.deps.probeHttp({ url: draft.url!, headers: values }, { fetch: this.deps.fetch ?? guardedFetch({ allowLoopback: isLoopbackUrl(draft.url!) }), version: this.deps.version }));
  }

  private result(found: { ok: boolean; message: string; toolCount?: number | null; toolNames?: readonly string[]; httpKind?: 'http' | 'sse'; authRequired?: boolean }): McpTestResult {
    return {
      ok: found.ok,
      message: found.message,
      toolCount: found.toolCount ?? null,
      toolNames: found.toolNames ?? [],
      httpKind: found.ok ? (found.httpKind ?? null) : null,
      authRequired: found.authRequired ?? false,
      testedAt: this.deps.now(),
    };
  }

  /** Stores the outcome unless the server was edited while the probe ran: it then describes what is no longer saved. */
  private record(tested: McpServer, result: McpTestResult): void {
    if (this.store.mcpServers.get(tested.id)?.updatedAt !== tested.updatedAt) return;
    this.store.mcpServers.recordTest(tested.id, {
      status: result.ok ? 'connected' : 'error',
      toolCount: result.toolCount,
      toolNames: boundNames(result.toolNames),
      httpKind: result.httpKind,
      error: result.ok ? null : result.message,
    });
  }
}
