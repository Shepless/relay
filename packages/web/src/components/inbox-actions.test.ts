import { PARITY_HOST } from '@relay-v3/contract/testing';
import { expect, test } from 'vitest';
import { refreshedAlert } from './inbox-actions';

test('stale-alert-refresh distinguishes a replacement from another project or alert on the same PR', () => {
  const { item } = PARITY_HOST.items.find(entry => entry.projectId === 'p1' && entry.item.kind === 'github_ci')!;
  const target = { projectId: 'p1', item };
  const inbox = { projects: [], host: PARITY_HOST };
  expect(refreshedAlert(inbox, { ...target, item: { ...item, occurrence: 'previous' } })).toBe('updated');
  expect(refreshedAlert({ projects: [] }, target)).toBe('failed');
  const remaining = PARITY_HOST.items.filter(entry => entry.item !== item);
  expect(refreshedAlert({ ...inbox, host: { ...PARITY_HOST, items: remaining } }, target)).toBe('gone');
});
