import { expect, test } from 'vitest';
import { dirtySections, draftOf, problemsOf, savePayload, type SetupDraft } from './project-setup-draft';

const saved = draftOf({ machine: null, workspaceCommand: 'npm ci', localFiles: ['.env'] }, [{ cwd: '.', command: 'npm test' }]);
const edit = (patch: Partial<SetupDraft>): SetupDraft => ({ ...saved, ...patch });

test('only the sections that differ are dirty, and blank spacing or a blank folder is not a change', () => {
  expect(dirtySections(saved, saved)).toEqual([]);
  expect(dirtySections(saved, edit({ workspaceCommand: ' npm ci ', checks: [{ cwd: ' ', command: ' npm test ' }] }))).toEqual([]);
  expect(dirtySections(draftOf({ machine: null, workspaceCommand: 'npm ci', localFiles: ['.env'] }, [{ cwd: 'web', command: 'npm test' }]), edit({ checks: [{ cwd: './web/', command: 'npm test' }] }))).toEqual([]);
  expect(dirtySections(saved, edit({ workspaceCommand: 'make', localFiles: ['.env', 'a'], machine: { command: 'x', path: [], os: [] }, checks: [] })))
    .toEqual(['Workspace setup', 'Checks', 'Local files', 'Machine setup']);
});

test('a save sends only the changed fields; clearing a field sends null, and nothing changed sends nothing', () => {
  expect(savePayload(saved, saved)).toEqual({ setup: null, checks: null });
  expect(savePayload(saved, edit({ workspaceCommand: '  ' }))).toEqual({ setup: { op: 'set', workspaceCommand: null }, checks: null });
  expect(savePayload(saved, edit({ checks: [{ cwd: '', command: 'make' }], machine: { command: ' bash i.sh ', path: ['bin'], os: ['linux'] } }))).toEqual({
    setup: { op: 'set', machine: { command: 'bash i.sh', path: ['bin'], os: ['linux'] } },
    checks: [{ cwd: '.', command: 'make' }],
  });
  const withMachine = edit({ machine: { command: 'x', path: [], os: [] } });
  expect(savePayload(withMachine, edit({}))).toEqual({ setup: { op: 'set', machine: null }, checks: null });
});

test('invalid drafts name the section: empty check command, machine folders without a command, duplicate or unsafe paths', () => {
  expect(problemsOf(saved)).toEqual({});
  expect(problemsOf(edit({ checks: [{ cwd: '', command: ' ' }] })).Checks).toBeDefined();
  expect(problemsOf(edit({ machine: { command: '', path: ['bin'], os: [] } }))['Machine setup']).toMatch(/needs a command/);
  expect(problemsOf(edit({ localFiles: ['a', 'a'] }))['Local files']).toBeDefined();
  expect(problemsOf(edit({ localFiles: ['../secret'] }))['Local files']).toBeDefined();
  expect(problemsOf(edit({ checks: [{ cwd: '.', command: 'npm test' }, { cwd: ' ', command: 'npm test ' }] })).Checks).toMatch(/listed twice/);
  for (const cwd of ['../x', '/abs', 'a\\b', 'a//b']) expect(problemsOf(edit({ checks: [{ cwd, command: 'make' }] })).Checks).toBeDefined();
});

test('a check name is saved trimmed and lowercased, a blank one is none, and a bad one is refused', () => {
  const named = draftOf({ machine: null, workspaceCommand: null, localFiles: [] }, [{ cwd: '.', command: 'npm test', name: 'unit' }]);
  expect(dirtySections(named, { ...named, checks: [{ cwd: '.', command: 'npm test', name: ' Unit ' }] })).toEqual([]);
  expect(savePayload(named, { ...named, checks: [{ cwd: '.', command: 'npm test', name: ' ' }] }).checks).toEqual([{ cwd: '.', command: 'npm test' }]);
  expect(savePayload(saved, edit({ checks: [{ cwd: '', command: 'npm test', name: 'Static' }] })).checks).toEqual([{ cwd: '.', command: 'npm test', name: 'static' }]);
  expect(problemsOf(edit({ checks: [{ cwd: '.', command: 'make', name: 'two words' }] })).Checks).toMatch(/check name/);
});
