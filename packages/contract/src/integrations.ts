// Only selectable areas have project bindings. A module also names its runtime, including
// internal services that never appear in a picker.
import { DOMAIN_EVENT_KINDS, domainEventKindSchema, eventPolicy } from './event-policy';
import { type CompanionImage } from './companions';
import { name, timestamp } from './rpc/common';
import { array, boolean, literal, refine, nullable, object, oneOf, optional, record, string, type Infer } from './schema';

export const INTEGRATION_AREAS = ['deployment', 'preview', 'events', 'work'] as const;
type IntegrationArea = (typeof INTEGRATION_AREAS)[number];

/** How a connection signs in. Widen with `oauth_device` when an integration needs it. */
const INTEGRATION_AUTH_MODES = ['none', 'credentials', 'token'] as const;

/** The integrations a release can publish through: the only keys a `DeploymentTarget` carries. */
export const DEPLOYMENT_KEYS = ['relay', 'local-docker', 'docker-registry'] as const;
export const INTEGRATION_KEYS = [...DEPLOYMENT_KEYS, 'relay-local', 'github'] as const;

/** An image built from the repository and pushed to a registry, with the companion images one release pushes beside it. */
interface RegistryImage {
  readonly registry: string;
  readonly image: string;
  readonly dockerfile?: string;
  readonly context?: string;
  readonly companions?: readonly CompanionImage[];
  /** Also create a GitHub Release for the tag each release pushes. */
  readonly githubRelease?: boolean;
}

/**
 * What the `deployment` Area publishes a release through, as one project's binding and a pinned release carry it: Relay's
 * own tag or shell command, this server's local registry, or a registry reached with a stored connection's credentials.
 */
export type DeploymentTarget =
  | { readonly integrationKey: 'relay'; readonly mode: 'none' }
  | { readonly integrationKey: 'relay'; readonly mode: 'tag'; readonly githubRelease?: boolean }
  | { readonly integrationKey: 'relay'; readonly mode: 'command'; readonly command: string }
  | ({ readonly integrationKey: 'local-docker' } & RegistryImage)
  | ({ readonly integrationKey: 'docker-registry'; readonly connectionId: string } & RegistryImage);

/** Which brand mark a screen draws for an integration; the web package maps each to its inline SVG. */
const INTEGRATION_LOGOS = ['relay', 'docker', 'github'] as const;

/** Where a stored connection stands; `needs_secret` means its secret could not be read with this host's key. */
const INTEGRATION_CONNECTION_STATUSES = ['untested', 'connected', 'error', 'needs_secret'] as const;

const areaLabel = { label: name };
const integrationAreasSchema = object({
  deployment: optional(object({ ...areaLabel, strategy: oneOf(['relay', 'oci_registry']), authenticated: boolean() })),
  preview: optional(object({ ...areaLabel, adapter: oneOf(['web-compose']) })),
  events: optional(object(areaLabel)),
  work: optional(object(areaLabel)),
});

// Trigger and audit recipients are independent of the Lead scope of a completion.
function subscriptions(prefix: 'trigger:' | 'audit:') {
  return DOMAIN_EVENT_KINDS.filter((kind) => {
    if (kind === 'slice.held' || kind === 'reminder.due' || kind === 'playbook.completed' || kind === 'playbook.failed') return false;
    const policy = eventPolicy(kind === 'slice.completed' ? { kind, scope: 'batch' } : { kind });
    return policy.subscribers.some((subscriber) => subscriber.startsWith(prefix));
  });
}

const moduleSchema = object({
  area: oneOf([...INTEGRATION_AREAS, 'code-hosting']),
  recipient: optional(oneOf(['triggers', 'architecture'])),
  home: oneOf(['engine', 'host']),
  direct: array(oneOf(['deploy.publish', 'preview.start', 'preview.stop', 'work.list', 'work.read', 'work.create', 'work.edit', 'work.start',
    'pulls.list', 'pulls.own', 'pulls.react', 'host.github.pulls', 'host.github.webhook'])),
  inbound: array(object({ verified: literal(true), nudge: literal('refresh') })),
  subscribes: array(domainEventKindSchema),
});
export type IntegrationModule = Infer<typeof moduleSchema>;

const display = {
  key: oneOf(INTEGRATION_KEYS),
  name,
  logo: oneOf(INTEGRATION_LOGOS),
  description: name,
  builtIn: boolean(),
  authMode: oneOf(INTEGRATION_AUTH_MODES),
  areas: integrationAreasSchema,
};
const modules = array(moduleSchema);
const definition = object({ ...display, modules });
type IntegrationDefinition = Infer<typeof definition>;

/**
 * A stored connection to an external integration as every reader sees it: whether a secret is held and its masked
 * hint, never the secret itself. `config` is the integration's own non-secret settings (a registry's host and user).
 */
export const integrationConnectionSchema = object({
  id: name,
  integrationKey: oneOf(INTEGRATION_KEYS),
  label: name,
  config: record(string()),
  hasSecret: boolean(),
  secretHint: nullable(string()),
  status: oneOf(INTEGRATION_CONNECTION_STATUSES),
  lastTestedAt: nullable(timestamp),
  lastError: nullable(string()),
  createdAt: timestamp,
  updatedAt: timestamp,
});
export type IntegrationConnection = Infer<typeof integrationConnectionSchema>;

// Registry publishers resolve in the engine even when the host runs the Docker job.
const publisher = { area: 'deployment', home: 'engine', direct: ['deploy.publish'], inbound: [], subscribes: [] } as const;

export const INTEGRATION_CATALOG: readonly IntegrationDefinition[] = [
  {
    key: 'relay',
    name: 'Relay',
    logo: 'relay',
    description: 'Roadmap, release tags and events inside Relay itself.',
    builtIn: true,
    authMode: 'none',
    modules: [
      publisher,
      { area: 'events', recipient: 'triggers', home: 'engine', direct: [], inbound: [], subscribes: subscriptions('trigger:') },
      { area: 'events', recipient: 'architecture', home: 'engine', direct: [], inbound: [], subscribes: subscriptions('audit:') },
    ],
    areas: {
      deployment: { label: 'Git Tag / Shell Command', strategy: 'relay', authenticated: false },
      events: { label: 'Relay Internal Events' },
    },
  },
  {
    key: 'local-docker',
    name: 'Local Docker',
    logo: 'docker',
    description: "Build, preview and push to this server's Docker and local registry.",
    builtIn: true,
    authMode: 'none',
    modules: [
      publisher,
      { area: 'preview', home: 'host', direct: ['preview.start', 'preview.stop'], inbound: [], subscribes: [] },
    ],
    areas: {
      deployment: { label: 'Local OCI Registry', strategy: 'oci_registry', authenticated: false },
      preview: { label: 'Local Docker Compose', adapter: 'web-compose' },
    },
  },
  {
    key: 'docker-registry',
    name: 'Docker',
    logo: 'docker',
    description: 'Push release images to Docker Hub, GHCR or any private registry.',
    builtIn: false,
    authMode: 'credentials',
    modules: [publisher],
    areas: {
      deployment: { label: 'Docker / OCI Registry', strategy: 'oci_registry', authenticated: true },
    },
  },
  {
    key: 'relay-local',
    name: 'Relay Local',
    logo: 'relay',
    description: "Work and backlog kept inside Relay's own roadmap.",
    builtIn: true,
    authMode: 'none',
    modules: [{
      area: 'work', home: 'engine', direct: ['work.list', 'work.read', 'work.create', 'work.edit', 'work.start'],
      inbound: [], subscribes: [],
    }],
    areas: {
      work: { label: 'Relay Local Roadmap' },
    },
  },
  {
    key: 'github',
    name: 'GitHub',
    logo: 'github',
    description: 'Browse issues and start work, or manage pull requests with any backlog.',
    builtIn: true,
    authMode: 'none',
    areas: { work: { label: 'GitHub Issues' } },
    modules: [
      { area: 'work', home: 'engine', direct: ['work.list', 'work.read', 'work.start'], inbound: [], subscribes: [] },
      { area: 'code-hosting', home: 'engine', direct: ['pulls.list', 'pulls.own', 'pulls.react'], inbound: [], subscribes: [] },
      { area: 'code-hosting', home: 'host', direct: ['host.github.pulls', 'host.github.webhook'],
        inbound: [{ verified: true, nudge: 'refresh' }], subscribes: [] },
    ],
  },
];

/** The integration `key` names; undefined for a key Relay does not know (one a newer or older build stored). */
export const integrationByKey = (key: string): IntegrationDefinition | undefined => INTEGRATION_CATALOG.find((integration) => integration.key === key);

/** The integrations that can serve `area`, in catalog order. */
export const integrationsForArea = (area: IntegrationArea): readonly IntegrationDefinition[] =>
  INTEGRATION_CATALOG.filter((integration) => integration.areas[area] !== undefined);

// A valid event name alone never grants a module permission to receive it.
// Listings may carry display metadata alone. Only full definitions can be used for routing.
const listing = object({ ...display, modules: optional(modules) });
function declarationProblem({ key, areas, modules }: Infer<typeof listing>): string | null {
  const expected = integrationByKey(key);
  if (!expected || INTEGRATION_AREAS.some((area) => Boolean(areas[area]) !== Boolean(expected.areas[area]))) return 'unexpected selectable areas';
  if (!modules) return null;
  if (modules.length !== expected.modules.length || modules.some((module, index) => {
    const declared = expected.modules[index]!;
    return module.area !== declared.area || module.recipient !== declared.recipient || module.home !== declared.home
      || module.direct.join() !== declared.direct.join() || module.subscribes.join() !== declared.subscribes.join()
      || module.inbound.length !== declared.inbound.length;
  })) return 'unexpected integration module';
  return null;
}

export const integrationDefinitionSchema = refine(definition, declarationProblem);
export const integrationListingSchema = refine(listing, declarationProblem);
