import * as assert from 'node:assert/strict';
import { fileLabels, nameFromFile, plainHeading, titleOf } from './knowledgeLabels';

suite('What a knowledge file is called in its topic\'s list (the owner, 2026-11-30)', () => {
  test('its first markdown heading, in plain words; none when it has none: never its first line', () => {
    assert.equal(titleOf('# How refunds work\n\nText.'), 'How refunds work');
    assert.equal(titleOf('---\ntitle: x\nverified: 2026-11-01\n---\n\nSome words first.\n\n## The `refund` flow, see [the guide](../guide.md) ##\n'), 'The refund flow, see the guide');
    // (as tiktok's role files open: a sentence of markdown, and no heading at all)
    assert.equal(titleOf('Read [AGENTS.md](../../AGENTS.md), [specification](../../docs/SPECIFICATION.md),\nthen the plan.\n'), null);
    assert.equal(titleOf('#### Too deep to be its name\n'), null);
    assert.equal(titleOf(''), null);
    assert.equal(plainHeading('**Bold** _and_ <b>tags</b> ![pic](a.png)'), 'Bold and tags pic');
  });

  test('else a readable name from its file name: "role-frontend.md" is "Role: frontend", "current-state.md" is "Current state"', () => {
    assert.deepEqual(['role-frontend.md', 'current-state.md', 'roles/role-backend-api.md', 'notes.md', 'skill_testing.markdown', 'API.md', '01-intro.txt', 'role.md'].map(nameFromFile), ['Role: frontend', 'Current state', 'Role: backend api', 'Notes', 'Skill: testing', 'API', '01 intro', 'Role']);
  });

  test('a topic\'s files: eleven that open with the same sentence each get their own name; two with one label are told apart by their folder, then by their file', () => {
    const roles = ['architect', 'backend', 'frontend', 'security', 'qa', 'devops', 'designer', 'data', 'mobile', 'docs', 'release'].map((role) => ({ rel: `role-${role}.md`, title: null }));
    const labels = fileLabels([...roles, { rel: 'current-state.md', title: null }, { rel: 'overview.md', title: 'Project overview' }]);
    assert.deepEqual(labels.slice(0, 3), ['Role: architect', 'Role: backend', 'Role: frontend']);
    assert.deepEqual(labels.slice(-2), ['Current state', 'Project overview']);
    assert.equal(new Set(labels).size, labels.length, 'no two rows read the same');
    assert.ok(labels.every((label) => !/[[\]()`*]/.test(label)), 'never raw markdown');
    // The same heading in two folders, and at the topic's top; then the same heading twice in one folder
    assert.deepEqual(fileLabels([{ rel: 'overview.md', title: 'Overview' }, { rel: 'billing/overview.md', title: 'Overview' }, { rel: 'auth/overview.md', title: 'overview' }, { rel: 'other.md', title: 'Other' }]), ['Overview', 'Overview · billing', 'overview · auth', 'Other']);
    assert.deepEqual(fileLabels([{ rel: 'a/one.md', title: 'Guide' }, { rel: 'a/two.md', title: 'Guide' }, { rel: 'three.md', title: 'Guide' }]), ['Guide · a/one.md', 'Guide · a/two.md', 'Guide']);
    assert.deepEqual(fileLabels([]), []);
  });
});
