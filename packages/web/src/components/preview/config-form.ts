import { previewConfig, type PreviewAdapterKind, type PreviewConfig } from '@relay-v3/contract';

/** One `web-process` service as the form holds it: every field is the text typed, parsed only when saving. */
export interface ServiceDraft {
  readonly name: string;
  readonly command: string;
  readonly cwd: string;
  /** `auto` (the host picks one, handed over as `$PORT`) or a port number. */
  readonly port: string;
  /** One `KEY=value` per line. */
  readonly env: string;
  readonly entry: boolean;
}

/**
 * Every surface's fields at once, so switching surface and back keeps what was typed. Only the chosen `kind`'s fields
 * reach the saved config.
 */
export interface Draft {
  readonly kind: PreviewAdapterKind;
  readonly devBridge: boolean;
  readonly services: readonly ServiceDraft[];
  readonly composeFile: string;
  readonly primaryService: string;
  readonly consoleName: string;
  readonly consoleCommand: string;
  /** Space separated. */
  readonly consoleArgs: string;
  readonly consoleCwd: string;
  readonly consoleEnv: string;
  readonly integrationKey: string;
  /** The saved integration connection and the key it belongs to: kept only while the integration key is unchanged. */
  readonly connection: { readonly key: string; readonly id: string | null } | null;
  readonly url: string;
  readonly embedMode: 'iframe' | 'handoff';
}

export const BLANK_SERVICE: ServiceDraft = { name: '', command: '', cwd: '', port: 'auto', env: '', entry: false };

const BLANK: Draft = {
  kind: 'web-process',
  devBridge: false,
  services: [{ ...BLANK_SERVICE, name: 'web', entry: true }],
  composeFile: 'docker-compose.yml',
  primaryService: '',
  consoleName: '',
  consoleCommand: '',
  consoleArgs: '',
  consoleCwd: '',
  consoleEnv: '',
  integrationKey: '',
  connection: null,
  url: '',
  embedMode: 'iframe',
};

const envText = (env: Readonly<Record<string, string>> | undefined): string => Object.entries(env ?? {}).map(([key, value]) => `${key}=${value}`).join('\n');

type Of<K extends PreviewConfig['kind']> = Extract<PreviewConfig, { kind: K }>;

const FROM_CONFIG: { readonly [K in PreviewConfig['kind']]: (config: Of<K>) => Partial<Draft> } = {
  'web-process': (config) => ({
    devBridge: config.devBridge ?? false,
    services: config.services.map((service) => ({ name: service.name, command: service.command, cwd: service.cwd ?? '', port: String(service.port ?? 'auto'), env: envText(service.env), entry: service.entry === true })),
  }),
  'web-compose': (config) => ({ devBridge: config.devBridge ?? false, composeFile: config.composeFile, primaryService: config.primaryService ?? '' }),
  console: (config) => ({ consoleName: config.name, consoleCommand: config.command, consoleArgs: (config.args ?? []).join(' '), consoleCwd: config.cwd ?? '', consoleEnv: envText(config.env) }),
  external: (config) => ({ integrationKey: config.integrationKey, connection: config.connectionId === undefined ? null : { key: config.integrationKey, id: config.connectionId }, url: config.url ?? '', embedMode: config.embedMode ?? 'iframe' }),
};

/** The form for a saved config (or a blank one for a project with none). */
export function draftOf(config: PreviewConfig | null): Draft {
  if (config === null) return BLANK;
  // each kind's reader takes its own kind of config; the lookup by `kind` pairs them
  const read = FROM_CONFIG[config.kind] as (config: PreviewConfig) => Partial<Draft>;
  return { ...BLANK, ...read(config), kind: config.kind };
}

/** The inline problem of each service's port: one an earlier service already uses, or not a port at all. */
export function portProblems(services: readonly ServiceDraft[]): readonly (string | null)[] {
  const owner = new Map<number, string>();
  return services.map((service) => {
    const text = service.port.trim().toLowerCase();
    if (text === '' || text === 'auto') return null;
    const port = Number(text);
    if (!Number.isInteger(port) || port < 1 || port > 65_535) return 'Use auto or a port from 1 to 65535.';
    const first = owner.get(port);
    if (first !== undefined) return `Port ${port} is already used by ${first} — use auto or another port.`;
    owner.set(port, service.name || 'another service');
    return null;
  });
}

function envOf(text: string): Record<string, string> | undefined | 'invalid' {
  const lines = text.split('\n').map((line) => line.trim()).filter((line) => line !== '');
  const pairs: [string, string][] = [];
  for (const line of lines) {
    const at = line.indexOf('=');
    if (at < 1) return 'invalid';
    pairs.push([line.slice(0, at).trim(), line.slice(at + 1)]);
  }
  return pairs.length === 0 ? undefined : Object.fromEntries(pairs);
}

const present = <K extends string>(key: K, value: string): { [P in K]?: string } => (value.trim() === '' ? {} : ({ [key]: value.trim() } as { [P in K]?: string }));

function withEnv<K extends string>(key: K, text: string): { [P in K]?: Record<string, string> } | 'invalid' {
  const env = envOf(text);
  if (env === 'invalid') return 'invalid';
  return env === undefined ? {} : ({ [key]: env } as { [P in K]?: Record<string, string> });
}

const ENV_PROBLEM = 'Each env line must be KEY=value.';

/** The config the form says, or the first reason it cannot be saved. */
export function configOf(draft: Draft): { readonly config: PreviewConfig } | { readonly problem: string } {
  const built = build(draft);
  if ('problem' in built) return built;
  const parsed = previewConfig.safeParse(built.config);
  return parsed.ok ? { config: parsed.value } : { problem: parsed.issues[0]?.message ?? 'The configuration is not valid.' };
}

function externalOf(draft: Draft): unknown {
  const integrationKey = draft.integrationKey.trim();
  const connection = draft.connection?.key === integrationKey ? { connectionId: draft.connection.id } : {};
  return { kind: 'external', integrationKey, ...connection, ...present('url', draft.url), embedMode: draft.embedMode };
}

function build(draft: Draft): { readonly config: unknown } | { readonly problem: string } {
  if (draft.kind === 'web-compose') return { config: { kind: draft.kind, composeFile: draft.composeFile.trim(), ...present('primaryService', draft.primaryService), devBridge: draft.devBridge } };
  if (draft.kind === 'external') return { config: externalOf(draft) };
  if (draft.kind === 'console') {
    const env = withEnv('env', draft.consoleEnv);
    if (env === 'invalid') return { problem: ENV_PROBLEM };
    const args = draft.consoleArgs.split(/\s+/).filter((arg) => arg !== '');
    return { config: { kind: draft.kind, name: draft.consoleName.trim(), command: draft.consoleCommand.trim(), ...(args.length > 0 ? { args } : {}), ...present('cwd', draft.consoleCwd), ...env } };
  }
  const services = [];
  for (const service of draft.services) {
    const env = withEnv('env', service.env);
    if (env === 'invalid') return { problem: ENV_PROBLEM };
    const port = service.port.trim().toLowerCase();
    services.push({ name: service.name.trim(), command: service.command.trim(), ...present('cwd', service.cwd), port: port === '' || port === 'auto' ? 'auto' : Number(port), ...(service.entry ? { entry: true } : {}), ...env });
  }
  return { config: { kind: draft.kind, services, devBridge: draft.devBridge } };
}
