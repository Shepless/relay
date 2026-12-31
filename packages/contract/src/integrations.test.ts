import { expect, test } from 'vitest';
import { RPC_CATALOG } from './index';
import { INTEGRATION_AREAS, INTEGRATION_CATALOG, INTEGRATION_KEYS, integrationByKey, integrationConnectionSchema, integrationDefinitionSchema, integrationsForArea } from './integrations';

test('the catalog holds each integration key once, every entry self-describing and valid against its schema', () => {
  expect(INTEGRATION_CATALOG.map((integration) => integration.key)).toEqual([...INTEGRATION_KEYS]);
  for (const integration of INTEGRATION_CATALOG) expect(integrationDefinitionSchema.parse(integration)).toEqual(integration);
  expect(integrationByKey('docker-registry')).toMatchObject({ name: 'Docker', logo: 'docker', builtIn: false, authMode: 'credentials' });
  for (const { modules } of INTEGRATION_CATALOG) {
    const operations = modules.flatMap(({ home, direct }) => direct.map((op) => [home, op].join('/')));
    expect(new Set(operations).size).toBe(operations.length);
  }
  expect(integrationByKey('github')!.modules).toEqual([
    { area: 'work', home: 'engine', direct: ['work.list', 'work.read', 'work.start'], inbound: [], subscribes: [] },
    { area: 'code-hosting', home: 'engine', direct: ['pulls.list', 'pulls.own', 'pulls.react'], inbound: [], subscribes: [] },
    { area: 'code-hosting', home: 'host', direct: ['host.github.pulls', 'host.github.webhook'],
      inbound: [{ verified: true, nudge: 'refresh' }], subscribes: [] },
  ]);
  const relay = integrationByKey('relay')!;
  expect(relay.modules.filter((module) => module.recipient)).toEqual([
    { area: 'events', recipient: 'triggers', home: 'engine', direct: [], inbound: [], subscribes: ['release.shipped', 'baseline.failed', 'preview.unhealthy'] },
    { area: 'events', recipient: 'architecture', home: 'engine', direct: [], inbound: [], subscribes: [
      'slice.completed', 'milestone.landed', 'milestone.target_reached', 'release.shipped',
    ] },
  ]);
  expect(integrationByKey('local-docker')!.modules).toContainEqual({
    area: 'preview', home: 'host', direct: ['preview.start', 'preview.stop'], inbound: [], subscribes: [],
  });
  const [publisher, ...recipients] = relay.modules;
  for (const change of [
    { home: 'host' }, { direct: ['work.read'] }, { subscribes: ['release.shipped'] }, { inbound: [{ verified: false, nudge: 'refresh' }] },
  ]) {
    expect(integrationDefinitionSchema.safeParse({ ...relay, modules: [{ ...publisher, ...change }, ...recipients] }).ok).toBe(false);
  }
});

test('each area lists the integrations that serve it, built-in and external alike', () => {
  const bindings = RPC_CATALOG['integrations.bindings'].input;
  const served = Object.fromEntries(INTEGRATION_AREAS.map((area) => [area, integrationsForArea(area).map((integration) => integration.key)]));
  expect(served).toEqual({ deployment: ['relay', 'local-docker', 'docker-registry'], preview: ['local-docker'], events: ['relay'], work: ['relay-local', 'github'] });
  for (const area of [...INTEGRATION_AREAS, 'code-hosting', 'triggers', 'architecture']) {
    for (const integrationKey of INTEGRATION_KEYS) {
      expect(bindings.safeParse({ op: 'save', binding: { area, integrationKey } }).ok).toBe(served[area]?.includes(integrationKey) ?? false);
    }
  }
});

test('a connection crosses the wire with whether it holds a secret, and refuses the secret itself', () => {
  const connection = {
    id: 'c1', integrationKey: 'docker-registry', label: 'Docker Hub', config: { registry: 'docker.io', username: 'shepless' },
    hasSecret: true, secretHint: '••••a1b2', status: 'connected', lastTestedAt: 5, lastError: null, createdAt: 1, updatedAt: 5,
  } as const;
  expect(integrationConnectionSchema.parse(connection)).toEqual(connection);
  expect(integrationConnectionSchema.safeParse({ ...connection, secretBlob: 'x' }).ok).toBe(false);
});
