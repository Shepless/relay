import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { useRecordsRoot } from '../runtime/records';
import { readArea } from '../team/Knowledge';
import { topicFileRows } from '../team/TopicEdit';
import { resolveTopicLinks } from '../team/TopicLinks';

/**
 * The links in a knowledge file (the owner, 2026-11-30: they did nothing). A project like tiktok: its records are
 * kept outside it, and its topic files still link as they were written, from `.relay/knowledge/project/` in the project.
 */
suite('Where the links in a knowledge file go', () => {
  let home: string;
  let project: string;
  let records: string;
  const write = (file: string, text: string) => (fs.mkdirSync(path.dirname(file), { recursive: true }), fs.writeFileSync(file, text));
  setup(() => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'relay-links-')));
    project = path.join(home, 'tiktok');
    records = path.join(home, 'records');
    useRecordsRoot((folder) => (folder === project ? records : path.join(folder, '.relay')));
    write(path.join(project, 'AGENTS.md'), '# Agents\n');
    write(path.join(project, 'docs', 'SPECIFICATION.md'), '# Specification\n');
    write(path.join(project, 'docs', 'a b.md'), '# Spaced\n');
    write(path.join(home, 'secret.md'), 'not the project\'s\n');
    const topic = path.join(records, 'knowledge', 'project');
    write(path.join(topic, 'README.md'), '---\ntitle: Project\n---\n');
    write(path.join(topic, 'role-frontend.md'), 'Read [AGENTS.md](../../AGENTS.md), [specification](../../docs/SPECIFICATION.md),\n[implementation plan](../../docs/IMPLEMENTATION_PLAN.md) and the [domain guide](domain/guide.md).\n');
    write(path.join(topic, 'role-backend.md'), 'Read [AGENTS.md](../../AGENTS.md), [specification](../../docs/SPECIFICATION.md),\nthen the code.\n');
    write(path.join(topic, 'current-state.md'), 'Where it is.\n');
    write(path.join(topic, 'domain', 'guide.md'), '# Domain guide\n\nBack to [the state](../current-state.md).\n');
    write(path.join(records, 'rules.md'), 'check-command: make test\n');
  });
  teardown(() => {
    useRecordsRoot((folder) => path.join(folder, '.relay'));
    fs.rmSync(home, { recursive: true, force: true });
  });
  const area = () => readArea(path.join(records, 'knowledge', 'project'), 'project', project);
  const go = (rel: string, ...hrefs: string[]) => resolveTopicLinks(area(), rel, hrefs).map((link) => [link.to, link.rel ?? link.path ?? null]);

  test('a file is called by its heading or its file name, never by the sentence it opens with: the two that open alike are told apart', () => {
    assert.deepEqual(topicFileRows(area()).map((row) => [row.rel, row.label]), [['current-state.md', 'Current state'], ['domain/guide.md', 'Domain guide'], ['role-backend.md', 'Role: backend'], ['role-frontend.md', 'Role: frontend']]);
    // (what an agent is told of it in a contents page is unchanged: its heading, else its first line)
    assert.match(area().files.find((file) => file.rel === 'role-backend.md')?.heading ?? '', /^Read \[AGENTS\.md\]/);
  });

  test('a link to a file of the project opens in the viewer, read from where the link was written; one to another file of the topic is shown in place; the web is the browser\'s; one that is not there is missing', () => {
    assert.deepEqual(go('role-frontend.md', '../../AGENTS.md', '../../docs/SPECIFICATION.md', '../../docs/IMPLEMENTATION_PLAN.md', 'domain/guide.md'), [
      ['file', path.join(project, 'AGENTS.md')],
      ['file', path.join(project, 'docs', 'SPECIFICATION.md')],
      ['missing', null],
      ['topic', 'domain/guide.md'],
    ]);
    // From a file in a folder of the topic: beside it, one folder up, and three up to the project
    assert.deepEqual(go('domain/guide.md', '../current-state.md', './guide.md', '../../../AGENTS.md', '../role-frontend.md#L3'), [['topic', 'current-state.md'], ['topic', 'domain/guide.md'], ['file', path.join(project, 'AGENTS.md')], ['topic', 'role-frontend.md']]);
    // Written from the project's top folder; with a space; a file of Relay's records (`.relay/…`); a line on the end
    assert.deepEqual(go('current-state.md', 'docs/SPECIFICATION.md', 'docs/a%20b.md', '../../rules.md', '.relay/rules.md', 'docs/SPECIFICATION.md:12'), [
      ['file', path.join(project, 'docs', 'SPECIFICATION.md')],
      ['file', path.join(project, 'docs', 'a b.md')],
      ['file', path.join(records, 'rules.md')],
      ['file', path.join(records, 'rules.md')],
      ['file', path.join(project, 'docs', 'SPECIFICATION.md')],
    ]);
    assert.deepEqual(go('current-state.md', 'https://example.com/x', 'HTTP://example.com', 'mailto:a@example.com'), [['web', null], ['web', null], ['web', null]]);
    assert.deepEqual(go('current-state.md', 'nowhere.md', '../../docs/gone/', 'docs/Specification.txt'), [['missing', null], ['missing', null], ['missing', null]]);
  });

  test('nothing to open is its words: a place in the same page, a folder, another kind of address; and never a file outside the project', () => {
    assert.deepEqual(go('current-state.md', '#how', '../../docs', 'vscode://file/x', 'javascript:alert(1)'), [['none', null], ['none', null], ['none', null], ['none', null]]);
    // (there, and not the project's: not opened, and not said to be missing either)
    assert.deepEqual(go('current-state.md', '../../../secret.md', path.join(home, 'secret.md'), `file://${path.join(home, 'secret.md')}`, '/etc/hosts'), [['none', null], ['none', null], ['none', null], ['none', null]]);
    // (each address once, whatever it is asked; a file that is not the topic's has no links to look up)
    assert.equal(resolveTopicLinks(area(), 'current-state.md', ['a.md', 'a.md', 'b.md']).length, 2);
    assert.deepEqual(go('not-a-file.md', '../../AGENTS.md'), [['none', null]]);
  });
});
