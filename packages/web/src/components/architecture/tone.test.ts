import { expect, test } from 'vitest';
import { openAreaCounts, roleIconOf, type ArchitectureFinding } from './tone';

test('roleIconOf matches whole words so Client never maps to terminal via cli', () => {
  expect(roleIconOf({ id: 'client', name: 'Client' })).toBe('monitor');
  expect(roleIconOf({ id: 'web_client', name: 'Web Client' })).toBe('monitor');
  expect(roleIconOf({ id: 'my-cli', name: 'My CLI' })).toBe('terminal');
  expect(roleIconOf({ id: 'tools', name: 'Tools' })).toBe('terminal');
  expect(roleIconOf({ id: 'cmd/api', name: 'API (cmd)' })).toBe('server');
  expect(roleIconOf({ id: 'domain', name: 'Domain' })).toBe('package');
});

test('open counts per group leave out kept and may-be-fixed findings', () => {
  const of = (over: Partial<ArchitectureFinding>) => ({ kind: 'fragile', keptAsIs: false, ...over }) as ArchitectureFinding;
  const findings = [
    of({}), of({ kind: 'built_twice' }), of({ kind: 'poor_approach', area: 'structure' }), of({ kind: 'outdated_doc' }),
    of({ kind: 'built_twice', keptAsIs: true }), of({ status: 'may_be_fixed' }),
  ];
  expect(openAreaCounts({ findings })).toEqual({ all: 4, bug: 1, structure: 2 });
  // The engine's totals include findings a large map left out; the outdated doc is in neither group.
  expect(openAreaCounts({ findings, bugCount: 3, structureCount: 6 })).toEqual({ all: 10, bug: 3, structure: 6 });
});
