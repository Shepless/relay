import { expect, test } from 'vitest';
import { defaultChoices, setupOf, startsOnboarding } from './AddProjectStepReview';
import type { RepositoryInspection } from './FolderInspectionCallout';

const found: RepositoryInspection = {
  path: '/repo', name: 'repo', branch: 'main', branches: ['main'], envFiles: ['.env'], aiDocFiles: ['AGENTS.md'], legacyRelay: null,
};

test('a new project starts Lead onboarding by default and submits neither checks nor repository instructions', () => {
  const choices = defaultChoices(found);
  expect(startsOnboarding(found, choices)).toBe(true);
  const setup = setupOf(found, choices);
  expect(setup).not.toHaveProperty('checks');
  expect(setup).not.toHaveProperty('importAiDoc');
  expect(setup).toMatchObject({ targetBranch: 'main', copyEnvFiles: true, startOnboarding: true });
});
