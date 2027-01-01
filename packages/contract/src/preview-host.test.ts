import { expect, test } from 'vitest';
import { isDnsLabel, parsePreviewHostLabel, previewHostUrl, previewSlotKey, workspacePreviewHostUrl } from './index';

const projects = [{ id: 'p', name: 'Relay' }];
const session = '0efb884a-2222-4333-8444-555555555555';

test('workspace hosts use a short session while slot keys retain the full ID', () => {
  expect(previewSlotKey('p')).toBe('p');
  expect(previewSlotKey('p', session)).not.toBe(previewSlotKey('p', session.slice(0, -1) + '6'));
  expect(previewHostUrl(projects, 'p', 'Example.org')).toBe('https://preview-relay.example.org/');
  expect(parsePreviewHostLabel('preview-relay', projects)).toEqual({ projectId: 'p' });
  expect(workspacePreviewHostUrl(projects, 'p', session, 'Example.org')).toBe('https://preview-relay-0efb884a.example.org/');
  expect(parsePreviewHostLabel('preview-relay-0efb884a', projects)).toEqual({ projectId: 'p', shortSession: '0efb884a' });
});

test('long names remain distinct after shortening and fit in one DNS label', () => {
  const name = ' A.B! '.repeat(40);
  const list = [{ id: 'abcd1', name }, { id: 'efgh2', name: name + 'other' }, { id: 'fallback', name: '🚀' }];
  for (const { id } of list) {
    const url = workspacePreviewHostUrl(list, id, session, 'example.org');
    const label = url?.slice('https://'.length, -'.example.org/'.length) ?? '';
    expect(isDnsLabel(label)).toBe(true);
    expect(parsePreviewHostLabel(label, list)).toEqual({ projectId: id, shortSession: '0efb884a' });
  }
});

test('a workspace cannot take an existing main host or introduce extra labels', () => {
  const list = [...projects, { id: 'other', name: 'Relay 0efb884a' }];
  expect(workspacePreviewHostUrl(list, 'p', session, 'example.org')).toBeNull();
  expect(parsePreviewHostLabel('preview-relay-0efb884a', list)).toEqual({ projectId: 'other' });
  expect(workspacePreviewHostUrl(projects, 'p', 'bad.name', 'example.org')).toBeNull();
  for (const label of ['preview-relay.0efb884a', 'preview-relay-xyz', 'preview-unknown', 'relay']) {
    expect(parsePreviewHostLabel(label, projects)).toBeNull();
  }
});
