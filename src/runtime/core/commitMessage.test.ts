import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { NodeGitRunner } from '../git/Git';
import { fitMessage, subjectOf, typeOf } from './commitMessage';

suite('The new core: the message of a commit Relay makes in a project', () => {
  let repo: string;
  const git = new NodeGitRunner();
  const rule = (script: string) => {
    fs.mkdirSync(path.join(repo, '.githooks'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.githooks', 'commit-msg'), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    execFileSync('git', ['config', 'core.hooksPath', '.githooks'], { cwd: repo });
  };
  /** The rule tiktok has (`tools/commit-check.sh`): a type from a list, a scope from a list or none, 72 characters. */
  const TIKTOK = `subject=$(grep -v -E '^(#|[[:space:]]*$)' "$1" | head -n 1)
if ! printf '%s' "$subject" | grep -Eq '^(feat|fix|perf|refactor|docs|test|build|ci|chore|revert)(\\((backend|frontend|api|db|ui|deploy|ci|docs|agents|deps|main|security)\\))?!?: [^ ].*$'; then
  echo "commit-check: message: \\"$subject\\": not 'type(scope): subject' with type feat|fix|perf|refactor|docs|test|build|ci|chore|revert and scope backend|frontend|api|db|ui|deploy|ci|docs|agents|deps|main|security" >&2; exit 1
fi
if [ \${#subject} -gt 72 ]; then echo "commit-check: message: \\"$subject\\": subject is \${#subject} characters; the limit is 72" >&2; exit 1; fi`;

  setup(() => {
    repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'relay-commit-')));
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
  });
  teardown(() => fs.rmSync(repo, { recursive: true, force: true }));

  test('the type is what the slice is: it adds, it puts right, it takes back, it is only documents or only tests', () => {
    assert.equal(typeOf({ title: 'Unified stateless CDN transport', files: ['backend/app/cdn.py', 'backend/tests/test_cdn.py'] }), 'feat');
    assert.equal(typeOf({ title: 'Fix the crash when a note is empty' }), 'fix');
    assert.equal(typeOf({ title: 'Changes to Add numbers', follows: true }), 'fix');
    assert.equal(typeOf({ title: 'Revert Add numbers', reverts: true }), 'revert');
    assert.equal(typeOf({ title: 'How the queue works', files: ['docs/queue.md', 'README.md'] }), 'docs');
    assert.equal(typeOf({ title: 'Tests for the nearest aspect ratio helper', files: ['frontend/src/ratio.test.ts'] }), 'test');
    assert.equal(typeOf({ title: 'Remove the old importer' }), 'chore');
  });

  test('the subject is the title shaped as one: no capital on an ordinary first word, a name keeps its own, no full stop, 72 characters, and a title that is one already is kept', () => {
    assert.equal(subjectOf('feat', 'Unified stateless CDN transport'), 'feat: unified stateless CDN transport');
    assert.equal(subjectOf('feat', 'Presence-only MQTToT connect policy.'), 'feat: presence-only MQTToT connect policy');
    assert.equal(subjectOf('feat', 'CDN transport'), 'feat: CDN transport');
    assert.equal(subjectOf('revert', 'Revert "Add numbers"'), 'revert: add numbers');
    assert.equal(subjectOf('fix', 'Fix the crash when a note is empty'), 'fix: the crash when a note is empty');
    assert.equal(subjectOf('chore', 'Changes made outside Relay'), 'chore: changes made outside Relay');
    assert.equal(subjectOf('feat', 'fix(api): keep the cursor'), 'fix(api): keep the cursor');
    const long = subjectOf('feat', 'Show every note that was changed since the last time the owner opened the page, newest first, with who changed it');
    assert.ok(long.length <= 72, long);
    assert.equal(long, 'feat: show every note that was changed since the last time the owner');
  });

  test('a project with no rule: the plain Conventional Commit, the title whole in the body when it did not fit', async () => {
    assert.deepEqual(await fitMessage(git, repo, { type: 'feat', title: 'Count the words in a note', body: '- notes/count.js (Coder): no reason given' }), { message: 'feat: count the words in a note\n\n- notes/count.js (Coder): no reason given' });
    const long = 'Show every note that was changed since the last time the owner opened the page, newest first';
    assert.equal((await fitMessage(git, repo, { type: 'feat', title: long })).message, `feat: show every note that was changed since the last time the owner\n\n${long}`);
  });

  test('tiktok\'s rule takes what Relay writes at the first go: the two slices it refused, and "Changes made outside Relay"', async () => {
    rule(TIKTOK);
    assert.deepEqual(await fitMessage(git, repo, { type: 'feat', title: 'Unified stateless CDN transport' }), { message: 'feat: unified stateless CDN transport' });
    assert.deepEqual(await fitMessage(git, repo, { type: 'feat', title: 'Presence-only MQTToT connect policy' }), { message: 'feat: presence-only MQTToT connect policy' });
    assert.deepEqual(await fitMessage(git, repo, { type: 'chore', title: 'Changes made outside Relay' }), { message: 'chore: changes made outside Relay' });
  });

  test('a rule that asks for a scope: refused once, reshaped with a scope the rule names for the files changed, and taken', async () => {
    rule(`subject=$(head -n 1 "$1")
echo "$subject" | grep -Eq '^(feat|fix|chore)\\((backend|frontend|main)\\): [^ ].*$' || { echo "not 'type(scope): subject' with scope backend|frontend|main" >&2; exit 1; }`);
    assert.deepEqual(await fitMessage(git, repo, { type: 'feat', title: 'Unified stateless CDN transport', files: ['backend/app/cdn.py', 'backend/tests/test_cdn.py', 'frontend/src/x.ts'] }), { message: 'feat(backend): unified stateless CDN transport' });
    // (files in no part the rule names: a scope it does name)
    assert.deepEqual(await fitMessage(git, repo, { type: 'chore', title: 'Changes made outside Relay', files: ['README.md'] }), { message: 'chore(main): changes made outside Relay' });
  });

  test('a rule with a shorter limit, and one that wants lower case: reshaped from what it said', async () => {
    rule(`subject=$(head -n 1 "$1")
if [ \${#subject} -gt 40 ]; then echo "subject is \${#subject} characters; the limit is 40" >&2; exit 1; fi`);
    const fitted = await fitMessage(git, repo, { type: 'feat', title: 'Show a count of notes in the heading of the page' });
    assert.deepEqual(fitted, { message: 'feat: show a count of notes in the\n\nShow a count of notes in the heading of the page' });
    rule(`head -n 1 "$1" | grep -q '[A-Z]' && { echo "subject must be lower-case" >&2; exit 1; }; exit 0`);
    assert.deepEqual(await fitMessage(git, repo, { type: 'feat', title: 'Unified stateless CDN transport' }), { message: 'feat: unified stateless cdn transport' });
  });

  test('a rule that takes nothing Relay can write: the first message is used, with what the rule said, so it can be said', async () => {
    rule('echo "every subject needs a ticket" >&2; exit 1');
    assert.deepEqual(await fitMessage(git, repo, { type: 'feat', title: 'Count the words in a note', files: ['notes/count.js'] }), { message: 'feat: count the words in a note', refused: 'every subject needs a ticket' });
  });

  test('a hook kept in the project that git is not set to use, and not made runnable (husky\'s way), is the rule all the same', async () => {
    fs.mkdirSync(path.join(repo, '.husky'));
    fs.writeFileSync(path.join(repo, '.husky', 'commit-msg'), 'head -n 1 "$1" | grep -Eq "^[a-z]+\\\\([a-z]+\\\\): " || { echo "a scope is needed" >&2; exit 1; }\n');
    assert.deepEqual(await fitMessage(git, repo, { type: 'feat', title: 'Count the words in a note', files: ['notes/count.js'] }), { message: 'feat(notes): count the words in a note' });
  });
});
