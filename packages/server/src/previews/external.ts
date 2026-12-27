// The external preview adapter: a third-party page (a hosted staging site, a provider's preview) shown inside Relay, not
// run by it. The server only records that it is shown and which address: the address is never fetched or proxied by the
// server, so a configured URL can never be used to make the server reach into its own network.
import { ADAPTER_CAPABILITIES, INTEGRATION_CATALOG, type PreviewAdapter, type PreviewConfig, type PreviewStart } from '@relay-v3/contract';
import type { GlobalStore } from '@relay-v3/storage';
import { PreviewError } from './errors';

type Adapter = PreviewAdapter;
type Status = Awaited<ReturnType<Adapter['status']>>;
type ExternalConfig = Extract<PreviewConfig, { kind: 'external' }>;
type Integrations = Pick<GlobalStore, 'integrations'>;
type Catalog = typeof INTEGRATION_CATALOG;

/** The integrations that provide an external preview: those outside Relay that serve the preview area. */
const providersOf = (catalog: Catalog): Catalog => catalog.filter((integration) => !integration.builtIn && integration.areas.preview !== undefined);

/** Whether any provider of an external preview has a connection that tests as connected, so one can be offered. */
export function externalAvailable(store: Integrations, catalog: Catalog = INTEGRATION_CATALOG): boolean {
  const keys = new Set(providersOf(catalog).map((integration) => integration.key));
  return keys.size > 0 && store.integrations.list().some((connection) => keys.has(connection.integrationKey) && connection.status === 'connected');
}

export class ExternalAdapter implements PreviewAdapter {
  readonly kind = 'external';
  readonly surface = ADAPTER_CAPABILITIES.external.surface;
  readonly capabilities: PreviewAdapter['capabilities'] = ADAPTER_CAPABILITIES.external.capabilities;
  /** What each project shows. In memory: showing a page costs nothing, so a server restart simply starts it afresh. */
  private readonly shown = new Map<string, ExternalConfig>();

  constructor(
    private readonly store: Integrations,
    private readonly catalog: Catalog = INTEGRATION_CATALOG,
  ) {}

  /** Never proxied: an external address is shown by the browser itself. */
  async upstream(): Promise<null> {
    return null;
  }

  /** Shows the configured integration (and address). */
  async start(projectId: string, { config }: PreviewStart): Promise<Status> {
    if (config.kind !== 'external') throw new PreviewError('invalid', `An external preview cannot run a ${config.kind} config`);
    this.validate(config);
    this.shown.set(projectId, config);
    return this.status(projectId);
  }

  async stop(projectId: string): Promise<Status> {
    this.shown.delete(projectId);
    return this.status(projectId);
  }

  async status(projectId: string): Promise<Status> {
    const config = this.shown.get(projectId);
    if (!config) return { state: 'stopped', services: [] };
    return { state: 'running', url: config.url ?? null, services: [{ name: config.integrationKey, state: 'running' }] };
  }

  async refresh(projectId: string): Promise<Status> {
    if (!this.shown.has(projectId)) throw new PreviewError('conflict', 'The external preview is not shown');
    return this.status(projectId);
  }

  /** An external page has no output of ours to read. */
  async logs(): Promise<{ lines: string[] }> {
    return { lines: [] };
  }

  async snapshot(): Promise<{ url: string; snapshot: string }> {
    throw new PreviewError('invalid', 'An external preview is not read by the server; open it in your browser');
  }

  async exec(): Promise<{ exitCode: number; output: string }> {
    throw new PreviewError('invalid', 'An external preview has no service to run a command in');
  }

  /** Refused unless the config's provider, address and connection are fit to be shown: on save and again on start. */
  validate(config: PreviewConfig): void {
    if (config.kind !== 'external') return;
    if (!providersOf(this.catalog).some((integration) => integration.key === config.integrationKey)) {
      throw new PreviewError('invalid', `${config.integrationKey} is not an integration that provides an external preview`);
    }
    if (config.url !== undefined) assertWebAddress(config.url);
    if (config.connectionId === undefined || config.connectionId === null) return;
    const connection = this.store.integrations.get(config.connectionId);
    if (!connection || connection.integrationKey !== config.integrationKey) throw new PreviewError('invalid', `No ${config.integrationKey} connection ${config.connectionId}`);
    if (connection.status !== 'connected') throw new PreviewError('invalid', `The ${connection.label} connection is not connected (${connection.status})`);
  }
}

/** Refuses `text` unless it is an http(s) address with no sign-in in it: any other scheme (`javascript:`, `data:`, `file:`) is refused. */
function assertWebAddress(text: string): void {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new PreviewError('invalid', `${text} is not a web address`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new PreviewError('invalid', `Only http:// and https:// addresses can be shown, not ${url.protocol}`);
  if (url.username !== '' || url.password !== '') throw new PreviewError('invalid', 'A web address cannot carry a user name or password');
}
