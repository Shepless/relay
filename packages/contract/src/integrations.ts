// The integrations Relay knows and the Areas each one serves: one self-describing catalog every package and screen
// renders from. Built-in integrations (`relay`, `local-docker`) and external ones (`docker-registry`) share the exact
// same shape, so nothing anywhere special-cases a built-in. A new Area is one more optional key in `IntegrationAreas`:
// no migration, no change to existing entries. Nothing here imports Node or the DOM.
import { type CompanionImage } from './companions';
import { name, timestamp } from './rpc/common';
import { boolean, nullable, object, oneOf, optional, record, string, type Infer } from './schema';

export const INTEGRATION_AREAS = ['deployment', 'preview', 'events', 'work'] as const;
type IntegrationArea = (typeof INTEGRATION_AREAS)[number];

/** How a connection signs in. Widen with `oauth_device` when an integration needs it. */
const INTEGRATION_AUTH_MODES = ['none', 'credentials', 'token'] as const;

/** The integrations a release can publish through: the only keys a `DeploymentTarget` carries. */
export const DEPLOYMENT_KEYS = ['relay', 'local-docker', 'docker-registry'] as const;
export const INTEGRATION_KEYS = [...DEPLOYMENT_KEYS, 'relay-local'] as const;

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
const INTEGRATION_LOGOS = ['relay', 'docker'] as const;

/** Where a stored connection stands; `needs_secret` means its secret could not be read with this host's key. */
const INTEGRATION_CONNECTION_STATUSES = ['untested', 'connected', 'error', 'needs_secret'] as const;

const areaLabel = { label: name };
const integrationAreasSchema = object({
  deployment: optional(object({ ...areaLabel, strategy: oneOf(['relay', 'oci_registry']), authenticated: boolean() })),
  preview: optional(object({ ...areaLabel, adapter: oneOf(['web-compose']) })),
  events: optional(object(areaLabel)),
  work: optional(object(areaLabel)),
});

export const integrationDefinitionSchema = object({
  key: oneOf(INTEGRATION_KEYS),
  name,
  logo: oneOf(INTEGRATION_LOGOS),
  description: name,
  builtIn: boolean(),
  authMode: oneOf(INTEGRATION_AUTH_MODES),
  areas: integrationAreasSchema,
});
type IntegrationDefinition = Infer<typeof integrationDefinitionSchema>;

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

export const INTEGRATION_CATALOG: readonly IntegrationDefinition[] = [
  {
    key: 'relay',
    name: 'Relay',
    logo: 'relay',
    description: 'Roadmap, release tags and events inside Relay itself.',
    builtIn: true,
    authMode: 'none',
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
    areas: {
      work: { label: 'Relay Local Roadmap' },
    },
  },
];

/** The integration `key` names; undefined for a key Relay does not know (one a newer or older build stored). */
export const integrationByKey = (key: string): IntegrationDefinition | undefined => INTEGRATION_CATALOG.find((integration) => integration.key === key);

/** The integrations that can serve `area`, in catalog order. */
export const integrationsForArea = (area: IntegrationArea): readonly IntegrationDefinition[] =>
  INTEGRATION_CATALOG.filter((integration) => integration.areas[area] !== undefined);
