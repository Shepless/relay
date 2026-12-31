import { companionImagesSchema, detectedCompanionSchema } from '../companions';
import { DEPLOYMENT_KEYS, INTEGRATION_AREAS, INTEGRATION_KEYS, integrationConnectionSchema, integrationListingSchema, integrationsForArea } from '../integrations';
import { array, boolean, discriminated, literal, nullable, number, object, oneOf, optional, refine, string } from '../schema';
import { MCP_AUTH_MODES, MCP_ROLE_SCOPES, mcpServerSchema } from '../mcp';
import { count, name, procedure, timestamp } from './common';

/** A Docker / OCI registry connection's non-secret settings: the registry's host[:port], the user and how it is reached. */
const dockerRegistryConfig = object({ registry: name, username: name, scheme: optional(oneOf(['auto', 'https', 'http'])) });

/** What the `integrations` system view shows: the integrations Relay knows, and the host's connections (never a secret). */
export const integrationsListing = object({
  catalog: array(integrationListingSchema),
  connections: array(integrationConnectionSchema),
  mcpServers: array(mcpServerSchema),
});

/** One header or env row: `value` given sets it, omitted keeps the stored one (refused when none is stored); a stored row not listed is removed. */
const mcpEntry = object({ key: name, value: optional(string()), sealed: optional(boolean()) });
const mcpConfig = discriminated(
  'transport',
  object({ transport: literal('http'), url: string(1), authMode: oneOf(MCP_AUTH_MODES), headers: optional(array(mcpEntry)) }),
  object({ transport: literal('stdio'), command: name, args: array(string()), env: optional(array(mcpEntry)) }),
);
const mcpTestResult = object({
  ok: boolean(),
  message: string(),
  toolCount: nullable(count),
  toolNames: array(string()),
  httpKind: nullable(oneOf(['http', 'sse'])),
  /** The endpoint needs a sign-in the server does not hold yet. */
  authRequired: boolean(),
  testedAt: timestamp,
});

const area = oneOf(INTEGRATION_AREAS);

/**
 * What a deployment is published through, as one flat shape for every integration (`DeploymentTarget` in
 * `../integrations` is its typed form): Relay's `mode` (and `command`), or a registry's `registry` and `image` with an
 * optional `dockerfile`, `context` and `companions`, plus the stored `connectionId` a `docker-registry` signs in with. A
 * `tag` or registry target may ask for a `githubRelease`.
 */
const deploymentTarget = object({
  integrationKey: oneOf(DEPLOYMENT_KEYS),
  mode: optional(oneOf(['none', 'tag', 'command'])),
  command: optional(name),
  connectionId: optional(name),
  registry: optional(name),
  image: optional(name),
  dockerfile: optional(name),
  context: optional(name),
  companions: optional(companionImagesSchema),
  githubRelease: optional(boolean()),
});

/**
 * Which integration serves an Area other than deployment: the owner's saved binding, or that Area's stated default. A
 * saved key Relay no longer offers for the Area is echoed as stored (hence a plain name) with a `problem`, never swapped for the default.
 */
const areaBinding = object({ integrationKey: name, connectionId: nullable(name), source: oneOf(['saved', 'default']), problem: optional(string()) });

const testStatus = nullable(number({ integer: true, min: 0 }));
/** One repository's push check, as `images` named it. */
const repositoryResult = object({ image: string(), ok: boolean(), status: testStatus, message: string() });
const testResult = object({ ok: boolean(), status: testStatus, message: string(), testedAt: timestamp, repositories: optional(array(repositoryResult)) });
/** The image repositories one `test` checks push access to at once. */
export const TEST_IMAGES_MAX = 17;
const testImages = refine(array(name), (images) => (images.length >= 1 && images.length <= TEST_IMAGES_MAX ? null : `expected 1 to ${TEST_IMAGES_MAX} images`));

/** Integrations: the host's connections to external services, answered by the server from `global.db`. */
export const INTEGRATION_PROCEDURES = {
  /**
   * Lists, adds, edits, removes or tests a connection; every op answers the listing as it now stands. `secret` is the
   * access token, sealed at once and never answered back: on `edit` left out keeps the stored one, null clears it. A
   * `test` signs in to a saved connection (`id`) or an unsaved draft (`config`, `secret`), checking push access to `image` and `images` (1..17) if given.
   */
  'integrations.connections': procedure(
    discriminated(
      'op',
      object({ op: literal('list') }),
      object({ op: literal('add'), integrationKey: literal('docker-registry'), label: name, config: dockerRegistryConfig, secret: optional(string()) }),
      object({ op: literal('edit'), id: name, label: optional(name), config: optional(dockerRegistryConfig), secret: optional(nullable(string())) }),
      object({ op: literal('remove'), id: name }),
      object({
        op: literal('test'), id: optional(name), integrationKey: optional(literal('docker-registry')), config: optional(dockerRegistryConfig),
        secret: optional(string()), image: optional(name), images: optional(testImages),
      }),
    ),
    object({ ...integrationsListing.shape, connection: optional(integrationConnectionSchema), testResult: optional(testResult) }),
  ),
  /**
   * The host's external MCP servers: list, add, edit, remove, test (a saved server as stored with `id` alone, or a draft
   * `config` over the stored values of `id`) and OAuth sign-in. `oauthStart` answers the URL to open; `oauthFinish` takes
   * the address the authorization server sent the owner back to. Every op answers the servers as they now stand.
   */
  'integrations.mcp': procedure(
    discriminated(
      'op',
      object({ op: literal('list') }),
      object({ op: literal('add'), name, defaultScope: optional(oneOf(MCP_ROLE_SCOPES)), config: mcpConfig }),
      object({ op: literal('edit'), id: name, name: optional(name), defaultScope: optional(oneOf(MCP_ROLE_SCOPES)), config: optional(mcpConfig) }),
      object({ op: literal('remove'), id: name }),
      object({ op: literal('test'), id: optional(name), config: optional(mcpConfig) }),
      object({ op: literal('oauthStart'), id: name, redirectOrigin: string(1) }),
      object({ op: literal('oauthFinish'), id: name, callbackUrl: string(1) }),
      object({ op: literal('oauthDisconnect'), id: name }),
    ),
    object({ servers: array(mcpServerSchema), server: optional(mcpServerSchema), testResult: optional(mcpTestResult), authorizationUrl: optional(string()) }),
  ),
  /**
   * One project's opt-in to the host's MCP servers: `get` answers the servers it has switched on and their scope; `set`
   * switches one on (`scope` omitted takes the server's default, or keeps the scope it already has) or off. Every op
   * answers the bindings as they now stand.
   */
  'integrations.mcpBindings': procedure(
    discriminated(
      'op',
      object({ op: literal('get') }),
      object({ op: literal('set'), serverId: name, enabled: boolean(), scope: optional(oneOf(MCP_ROLE_SCOPES)) }),
    ),
    object({ bindings: array(object({ serverId: name, scope: oneOf(MCP_ROLE_SCOPES) })) }),
  ),
  /**
   * One project's Area bindings: `get` answers every Area, `save` binds one (`binding.integrationKey` must serve its
   * Area; a `docker-registry` needs its `connectionId`, and a Dockerfile or build context must lie inside the
   * repository) and `reset` drops an Area's saved binding. Every op answers the bindings as they now stand.
   */
  'integrations.bindings': procedure(
    discriminated(
      'op',
      object({ op: literal('get') }),
      object({ op: literal('save'), binding: refine(
        object({ area, ...deploymentTarget.shape, integrationKey: oneOf(INTEGRATION_KEYS) }),
        ({ area, integrationKey }) => integrationsForArea(area).some(({ key }) => key === integrationKey)
          ? null
          : `${integrationKey} does not serve ${area}`,
      ) }),
      object({ op: literal('reset'), area }),
    ),
    object({
      deployment: object({
        target: deploymentTarget,
        /** Whether `target` is the owner's saved binding or what the repository suggests while none is saved. */
        source: oneOf(['saved', 'detected']),
        /** Why `target` cannot ship as it stands (a missing Dockerfile or build context); null when nothing is wrong. */
        problem: nullable(string()),
        /** The saved target cannot be read: `target` only stands in for it (`problem` says why), so saving any publisher, that one included, is a change. */
        unreadable: optional(boolean()),
        /** Companion images the repository's Compose file or secondary Dockerfiles suggest; read-only, never saved by themselves. */
        suggestedCompanions: optional(array(detectedCompanionSchema)),
      }),
      preview: areaBinding,
      events: areaBinding,
      work: areaBinding,
    }),
  ),
} as const;
