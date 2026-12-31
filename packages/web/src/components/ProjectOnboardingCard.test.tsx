// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { renderOnWire, unmountPages } from '../transport/fake-wire';
import { ProjectOnboardingCard, useProjectOnboarding } from './ProjectOnboardingCard';

const readiness = (over: object = {}) => ({
  branch: 'main', ownersConfigured: false, hasCode: true, checksCount: 2, worktreeEnv: true, livingDocsCount: 0, legacyRelay: null, migrationPending: false, pending: true, mode: 'paused', dismissedAt: null, ...over,
});
const LEGACY = { releaseFile: true, knowledgeCount: 6, files: [] };

const ignore = () => undefined;

function Harness({ deliver }: { readonly deliver: (text: string) => Promise<void> }) {
  const card = useProjectOnboarding('p-a', true, deliver, ignore);
  return <ProjectOnboardingCard card={card} />;
}

const text = () => document.body.textContent ?? '';
const button = (label: string) => Array.from(document.querySelectorAll('button')).find((each) => each.textContent === label)!;
const press = (label: string) => act(async () => button(label).click());

afterEach(unmountPages);

test('a fresh repository shows what is ready, says why a start failed, and a retry hands Lead the audit without approving owners', async () => {
  const deliver = vi.fn<(prompt: string) => Promise<void>>();
  let refuse: (error: Error) => void = () => undefined;
  deliver.mockReturnValueOnce(new Promise<void>((_, reject) => (refuse = reject))).mockResolvedValueOnce();
  const wire = renderOnWire(<Harness deliver={deliver} />);
  await wire.answer('project.onboarding', readiness());
  expect(text()).toContain('Branchmain');
  expect(text()).toContain('Checks2 saved');
  expect(text()).toContain('Lead will draft modules for your approval.');
  expect(text()).toContain('Living Docsnone yet');
  expect(text()).not.toContain('needs review');
  await press('Start onboarding with Lead');
  expect(button('Starting…').disabled).toBe(true);
  expect(button('Dismiss').disabled).toBe(true);
  await act(async () => refuse(new Error('No signed-in subscription is available.')));
  expect(document.querySelector('[role="alert"]')?.textContent).toBe('Lead could not start. No signed-in subscription is available.');
  await press('Try again');
  expect(deliver).toHaveBeenLastCalledWith(expect.stringContaining('Draft starter Living Docs'));
  expect(deliver.mock.lastCall?.[0]).toMatch(/"setup_commands"[\s\S]*scripts\/install-tools\.sh[\s\S]*\$TOOLS_DIR[\s\S]*scripts\/setup\.sh[\s\S]*\$WORKSPACE_PATH[\s\S]*\$PROJECT_ROOT/);
  expect(deliver.mock.lastCall?.[0]).toMatch(/"external_read" "webhook"/);
  expect(deliver.mock.lastCall?.[0]).not.toMatch(/relay\.environment\.json|RELAY_TOOLS/);
  expect(deliver.mock.lastCall?.[0]).not.toContain('.relay/');
  expect(deliver.mock.lastCall?.[0]).toMatch(/"owners".*"draft_owners".*exact proposed list.*approval.*"save_owners"/);
  expect(wire.calls('roadmap.rules')).toEqual([]);
  expect(wire.calls('project.onboarding')).toEqual([{ op: 'get' }, { op: 'complete' }]);
  expect(document.querySelector('section')).toBeNull();
});

test('a legacy .relay/ repository is flagged and briefed as a migration', async () => {
  const deliver = vi.fn<(prompt: string) => Promise<void>>().mockResolvedValue();
  const wire = renderOnWire(<Harness deliver={deliver} />);
  await wire.answer('project.onboarding', readiness({ legacyRelay: LEGACY, migrationPending: true, hasCode: null }));
  expect(text()).toContain('Legacy .relay/needs review');
  await press('Start onboarding with Lead');
  expect(deliver.mock.lastCall?.[0]).toMatch(/Migrate .*\.relay\/[\s\S]*release settings[\s\S]*Living Docs[\s\S]*slice that removes \.relay\//);
  expect(deliver.mock.lastCall?.[0]).toMatch(/"draft_owners".*Report scan errors.*approval.*"save_owners"/);
  expect(deliver.mock.lastCall?.[0]).not.toMatch(/rules\.md|House Rules/);
});

test('a .relay/ folder the owner chose to ignore gets no legacy row and the fresh-repository brief', async () => {
  const deliver = vi.fn<(prompt: string) => Promise<void>>().mockResolvedValue();
  const wire = renderOnWire(<Harness deliver={deliver} />);
  await wire.answer('project.onboarding', readiness({ legacyRelay: LEGACY, ownersConfigured: true }));
  expect(text()).not.toContain('.relay/');
  await press('Start onboarding with Lead');
  expect(deliver.mock.lastCall?.[0]).toContain('Onboard this repository');
  expect(deliver.mock.lastCall?.[0]).not.toMatch(/modules|draft_owners|save_owners/);
  expect(deliver.mock.lastCall?.[0]).not.toContain('.relay/');
});

test('Dismiss is persisted and the card goes once the project says so', async () => {
  const wire = renderOnWire(<Harness deliver={vi.fn()} />);
  await wire.answer('project.onboarding', readiness());
  await press('Dismiss');
  expect(wire.calls('project.onboarding')).toEqual([{ op: 'get' }, { op: 'dismiss' }]);
  await wire.answer('project.onboarding', readiness({ pending: false, dismissedAt: 5 }));
  expect(document.querySelector('section')).toBeNull();
});
