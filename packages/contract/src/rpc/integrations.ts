import { INTEGRATION_AREAS, INTEGRATION_KEYS, integrationConnectionSchema, integrationDefinitionSchema } from '../integrations';
import { array, boolean, discriminated, literal, nullable, number, object, oneOf, optional, string } from '../schema';
import { name, procedure, timestamp } from './common';

/** A Docker / OCI registry connection's non-secret settings: the registry's host[:port], the user and how it is reached. */
const dockerRegistryConfig = object({ registry: name, username: name, scheme: optional(oneOf(['auto', 'https', 'http'])) });

/** What the `integrations` system view shows: the integrations Relay knows, and the host's connections (never a secret). */
export const integrationsListing = object({ catalog: array(integrationDefinitionSchema), connections: array(integrationConnectionSchema) });

const area = oneOf(INTEGRATION_AREAS);

/**
 * What a deployment is published through, as one flat shape for every integration (`DeploymentTarget` in
 * `../integrations` is its typed form): Relay's `mode` (and `command`), or a registry's `registry` and `image` with an
 * optional `dockerfile` and `context`, plus the stored `connectionId` a `docker-registry` signs in with.
 */
const deploymentTarget = object({
  integrationKey: oneOf(INTEGRATION_KEYS),
  mode: optional(oneOf(['none', 'tag', 'command'])),
  command: optional(name),
  connectionId: optional(name),
  registry: optional(name),
  image: optional(name),
  dockerfile: optional(name),
  context: optional(name),
});

/** Which integration serves an Area other than deployment: the owner's saved binding, or the first integration that serves it. */
const areaBinding = object({ integrationKey: oneOf(INTEGRATION_KEYS), connectionId: nullable(name), source: oneOf(['saved', 'default']) });

const testResult = object({ ok: boolean(), status: nullable(number({ integer: true, min: 0 })), message: string(), testedAt: timestamp });

/** Integrations: the host's connections to external services, answered by the server from `global.db`. */
export const INTEGRATION_PROCEDURES = {
  /**
   * Lists, adds, edits, removes or tests a connection; every op answers the listing as it now stands. `secret` is the
   * access token, sealed at once and never answered back: on `edit` left out keeps the stored one, null clears it. A
   * `test` signs in to a saved connection (`id`) or an unsaved draft (`config`, `secret`), pushing to `image` if given.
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
        secret: optional(string()), image: optional(name),
      }),
    ),
    object({ ...integrationsListing.shape, connection: optional(integrationConnectionSchema), testResult: optional(testResult) }),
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
      object({ op: literal('save'), binding: object({ area, ...deploymentTarget.shape }) }),
      object({ op: literal('reset'), area }),
    ),
    object({
      work: areaBinding,
      deployment: object({
        target: deploymentTarget,
        /** Whether `target` is the owner's saved binding or what the repository suggests while none is saved. */
        source: oneOf(['saved', 'detected']),
        /** Why `target` cannot ship as it stands (a missing Dockerfile or build context); null when nothing is wrong. */
        problem: nullable(string()),
      }),
      preview: areaBinding,
      events: areaBinding,
    }),
  ),
} as const;
