import { integrationConnectionSchema, integrationDefinitionSchema } from '../integrations';
import { array, boolean, discriminated, literal, nullable, number, object, oneOf, optional, string } from '../schema';
import { name, procedure, timestamp } from './common';

/** A Docker / OCI registry connection's non-secret settings: the registry's host[:port], the user and how it is reached. */
const dockerRegistryConfig = object({ registry: name, username: name, scheme: optional(oneOf(['auto', 'https', 'http'])) });

/** What the `integrations` system view shows: the integrations Relay knows, and the host's connections (never a secret). */
export const integrationsListing = object({ catalog: array(integrationDefinitionSchema), connections: array(integrationConnectionSchema) });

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
} as const;
