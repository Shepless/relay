import { expect, test } from 'vitest';
import { INTEGRATION_AREAS, INTEGRATION_CATALOG, INTEGRATION_KEYS, integrationByKey, integrationConnectionSchema, integrationDefinitionSchema, integrationsForArea } from './integrations';

test('the catalog holds each integration key once, every entry self-describing and valid against its schema', () => {
  expect(INTEGRATION_CATALOG.map((integration) => integration.key)).toEqual([...INTEGRATION_KEYS]);
  for (const integration of INTEGRATION_CATALOG) expect(integrationDefinitionSchema.parse(integration)).toEqual(integration);
  expect(integrationByKey('docker-registry')).toMatchObject({ name: 'Docker / OCI Registry', logo: 'oci', builtIn: false, authMode: 'credentials' });
  expect(integrationByKey('github')).toBeUndefined();
});

test('each area lists the integrations that serve it, built-in and external alike', () => {
  const served = Object.fromEntries(INTEGRATION_AREAS.map((area) => [area, integrationsForArea(area).map((integration) => integration.key)]));
  expect(served).toEqual({ work: ['relay'], deployment: ['relay', 'local-docker', 'docker-registry'], preview: ['local-docker'], events: ['relay'] });
});

test('a connection crosses the wire with whether it holds a secret, and refuses the secret itself', () => {
  const connection = {
    id: 'c1', integrationKey: 'docker-registry', label: 'Docker Hub', config: { registry: 'docker.io', username: 'shepless' },
    hasSecret: true, secretHint: '••••a1b2', status: 'connected', lastTestedAt: 5, lastError: null, createdAt: 1, updatedAt: 5,
  } as const;
  expect(integrationConnectionSchema.parse(connection)).toEqual(connection);
  expect(integrationConnectionSchema.safeParse({ ...connection, secretBlob: 'x' }).ok).toBe(false);
});
