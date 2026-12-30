import { expect, test } from 'vitest';
import { defaultChoices, setupOf, startsOnboarding } from './AddProjectStepReview';
import type { RepositoryInspection } from './FolderInspectionCallout';

const found: RepositoryInspection = {
  path: '/repo', name: 'repo', branch: 'main', branches: ['main'], envFiles: ['.env'], aiDocFiles: [], legacyRelay: null,
  detectedChecks: [{ cwd: '.', command: 'npm test' }],
};

test('a new project starts Lead onboarding by default and submits no checks, even when some were detected', () => {
  const choices = defaultChoices(found);
  expect(startsOnboarding(found, choices)).toBe(true);
  const setup = setupOf(found, choices);
  expect(setup).not.toHaveProperty('checks');
  expect(setup).toMatchObject({ copyEnvFiles: true, startOnboarding: true });
});
