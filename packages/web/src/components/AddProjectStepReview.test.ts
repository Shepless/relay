import type { InspectedEnvironment } from '@relay-v3/contract';
import { expect, test } from 'vitest';
import { defaultChoices, setupOf } from './AddProjectStepReview';
import type { RepositoryInspection } from './FolderInspectionCallout';

const found: RepositoryInspection = {
  path: '/repo', name: 'repo', branch: 'main', branches: ['main'], envFiles: [], aiDocFiles: [], legacyRelay: null,
  detectedChecks: [{ cwd: '.', command: 'npm test' }],
};
const idle = { status: 'idle' } as const;

test('a check that has not passed a try is dropped unless the project brings its own environment', () => {
  expect(setupOf(found, defaultChoices(found), idle).checks).toEqual([]);
  const environments: InspectedEnvironment[] = [{ status: 'valid', os: ['linux'] }, { status: 'invalid', reason: 'os: os may not be empty' }];
  for (const environment of environments) {
    const withEnvironment: RepositoryInspection = { ...found, environment };
    expect(setupOf(withEnvironment, defaultChoices(withEnvironment), idle).checks).toEqual(found.detectedChecks);
  }
});
