import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { readArea } from '../team/Knowledge';
import { fitKnowledge } from '../team/KnowledgeInjection';
import type { KnowledgeResolution, MatchReason } from '../team/KnowledgeResolver';

suite('Knowledge fitted to a task', () => {
  let dir: string;
  const area = (name: string, files: Record<string, string>, readme = '') => {
    const at = path.join(dir, name);
    fs.mkdirSync(at, { recursive: true });
    fs.writeFileSync(path.join(at, 'README.md'), readme);
    for (const [file, text] of Object.entries(files)) {
      fs.writeFileSync(path.join(at, file), text);
    }
    return readArea(at, 'project', dir);
  };
  const found = (name: ReturnType<typeof area>, ...reasons: MatchReason[]) => ({ area: name, reasons, matchedSignals: [], score: reasons.length });
  const resolution = (packs: KnowledgeResolution['packs'], everyone: KnowledgeResolution['everyone'] = []): KnowledgeResolution => ({ packs, everyone, requiredReviewers: [], menu: '' });
  setup(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-fit-'));
  });
  teardown(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('certain is full when small and a contents page when large; likely is a contents page; a loose match is a line; each says why', () => {
    const ingest = area('ingest', { 'overview.md': '# Ingest\nHow files come in.', 'known-issues.md': '# Known issues\nWatch the encoding.' }, '---\ndescription: How files are read in\n---\n');
    const huge = area('huge', { 'all.md': `# Everything\n${'word '.repeat(12000)}` });
    const linked = area('linked', { 'a.md': '# Linked\nx' });
    const loose = area('loose', { 'a.md': '# Loose\nx' });
    const fit = fitKnowledge(resolution([found(loose, 'index'), found(linked, 'lsp'), found(huge, 'pinned'), found(ingest, 'code-ref', 'index')]), [], 'build');
    assert.deepStrictEqual(fit.map((pack) => [pack.name, pack.tier, pack.reason]).sort(), [
      ['huge', 'contents', 'named in the task'],
      ['ingest', 'full', 'the task names a file it covers'],
      ['linked', 'contents', "its code is linked to the task's files"],
      ['loose', 'line', 'its words match the task'],
    ]);
    const pack = fit.find((entry) => entry.name === 'ingest');
    assert.strictEqual(pack?.summary, 'How files are read in');
    assert.strictEqual(pack?.text, '### known-issues.md\n\n# Known issues\nWatch the encoding.\n\n### overview.md\n\n# Ingest\nHow files come in.');
    assert.match(pack?.contents ?? '', /^ingest: How files are read in\n- known-issues\.md: Known issues \(about \d+ tokens\)\n- overview\.md: Ingest \(about \d+ tokens\)$/);
  });

  test('a reviewer gets what to watch for, not the tour; its part of a pack is its own content', () => {
    const ingest = area('ingest', { 'overview.md': '# Ingest\nThe tour.', 'known-issues.md': '# Known issues\nWatch the encoding.' });
    const [builder] = fitKnowledge(resolution([found(ingest, 'diff')]), [], 'build');
    const [reviewer] = fitKnowledge(resolution([found(ingest, 'diff')]), [], 'review');
    assert.strictEqual(reviewer.text, '### known-issues.md\n\n# Known issues\nWatch the encoding.');
    assert.strictEqual(reviewer.reason, 'the change touches files it covers');
    assert.notStrictEqual(reviewer.hash, builder.hash);
    // A pack with nothing written for reviewers is given as it is
    const plain = area('plain', { 'a.md': '# Plain\nx' });
    assert.strictEqual(fitKnowledge(resolution([found(plain, 'diff')]), [], 'review')[0].text, '### a.md\n\n# Plain\nx');
  });

  test('every agent gets the essentials of a pack for everyone, and its own topics; a chore that resolves to nothing gets nothing else', () => {
    const basics = area('basics', { 'essentials.md': '# Essentials\nUse tabs.', 'tour.md': '# Tour\nLong.' }, '---\neveryone: true\n---\n');
    const bigBasics = area('bigbasics', { 'essentials.md': `# Big\n${'word '.repeat(4000)}` }, '---\neveryone: true\n---\n');
    const mine = area('mine', { 'a.md': '# Mine\nMy topic.' });
    const fit = fitKnowledge(resolution([], [basics, bigBasics]), [mine, basics], 'build');
    assert.deepStrictEqual(fit.map((pack) => [pack.name, pack.tier, pack.reason]), [
      ['basics', 'full', 'given to every agent'],
      ['bigbasics', 'contents', 'given to every agent'],
      ['mine', 'full', "one of this agent's own topics"],
    ]);
    // The essentials are the pack's first file, not all of it
    assert.strictEqual(fit[0].text, '### essentials.md\n\n# Essentials\nUse tabs.');
    assert.deepStrictEqual(fitKnowledge(resolution([]), [], 'build'), []);
  });
});
