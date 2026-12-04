import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { ModelTiersConfig } from '../shared/settings';
import { readArea } from '../team/Knowledge';
import { addTopicFile, saveTopicSettings, topicFileRows, topicSettings } from '../team/TopicEdit';
import { fixRenames, parseRunsOn, planFor, resultOf, stampVerified, upkeepRunsOnTiers, upkeepTask } from '../team/KnowledgeUpkeep';

suite('Keeping knowledge up to date', () => {
  let dir: string;
  const topic = (name: string, files: Record<string, string>, readme = '') => {
    const at = path.join(dir, '.relay', 'knowledge', name);
    fs.mkdirSync(at, { recursive: true });
    fs.writeFileSync(path.join(at, 'README.md'), readme);
    for (const [file, text] of Object.entries(files)) {
      fs.writeFileSync(path.join(at, file), text);
    }
    return () => readArea(at, 'project', dir);
  };
  const body = (refs: string[]) => `# How it works\n${'This part reads the files and checks each one in turn. '.repeat(8)}\n${refs.map((ref) => `See \`${ref}\`.`).join('\n')}\n`;
  setup(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-upkeep-'));
  });
  teardown(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('a few flagged points are a quick check; a new, overdue or largely out-of-date topic is deep research', () => {
    const refs = ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts', 'src/e.ts', 'src/f.ts'];
    const ingest = topic('ingest', { 'overview.md': body(refs) })();
    const flag = (ref: string) => ({ kind: 'changed-ref', ref, text: `overview.md points to ${ref}, which changed.` });
    assert.strictEqual(planFor(ingest, [], 0.34), undefined);
    assert.deepStrictEqual(planFor(ingest, [flag('src/a.ts')], 0.34), { topic: 'ingest', title: 'ingest', kind: 'quick', why: '1 point to confirm', items: ['overview.md points to src/a.ts, which changed.'] });
    assert.deepStrictEqual([planFor(ingest, [flag('src/a.ts'), flag('src/b.ts')], 0.34)?.kind, planFor(ingest, [flag('src/a.ts'), flag('src/b.ts')], 0.34)?.why], ['quick', '2 points to confirm']);
    // Over a third of what it points to: deep; the share is a setting
    const three = [flag('src/a.ts'), flag('src/b.ts'), flag('src/c.ts')];
    assert.deepStrictEqual([planFor(ingest, three, 0.34)?.kind, planFor(ingest, three, 0.34)?.why], ['deep', '3 of the 6 files it points to have changed or gone']);
    assert.strictEqual(planFor(ingest, three, 0.6)?.kind, 'quick');
    assert.strictEqual(planFor(ingest, [flag('src/a.ts')], 0.1)?.kind, 'deep');
    assert.deepStrictEqual([planFor(ingest, [{ kind: 'age', text: 'overview.md was last verified 2026-01-01.' }], 0.34)?.kind, planFor(ingest, [{ kind: 'age', text: 'x' }], 0.34)?.why], ['deep', 'it is past its review date']);
    // New or nearly empty, whatever is flagged
    const fresh = topic('fresh', { 'notes.md': '# Notes\n' })();
    assert.deepStrictEqual([planFor(fresh, [], 0.34)?.kind, planFor(fresh, [], 0.34)?.why], ['deep', 'it is new or nearly empty']);
  });

  test('a renamed path is rewritten in the topics that cite it, with no AI; the date a topic was confirmed is written by Relay', () => {
    const load = topic('ingest', { 'overview.md': body(['src/old/reader.ts', 'src/keep.ts']), 'notes.md': '# Notes\n- see src/old/reader.ts:12\n' });
    const other = topic('other', { 'a.md': body(['src/keep.ts']) });
    const changed = fixRenames([load(), other()], [{ from: 'src/old/reader.ts', to: 'src/new/reader.ts' }]);
    assert.deepStrictEqual(changed.map((file) => path.relative(dir, file)).sort(), ['.relay/knowledge/ingest/notes.md', '.relay/knowledge/ingest/overview.md']);
    const text = fs.readFileSync(path.join(dir, '.relay/knowledge/ingest/overview.md'), 'utf8');
    assert.strictEqual(text.includes('src/old/reader.ts'), false);
    assert.match(text, /See `src\/new\/reader\.ts`\./);
    assert.match(fs.readFileSync(path.join(dir, '.relay/knowledge/ingest/notes.md'), 'utf8'), /see src\/new\/reader\.ts:12/);
    assert.deepStrictEqual(fixRenames([load()], [{ from: 'src/nothing.ts', to: 'x.ts' }]), []);
    // Confirmed: the topic's own files carry the date; its notes and front page do not
    assert.strictEqual(stampVerified(load(), '2026-11-19'), 1);
    assert.match(fs.readFileSync(path.join(dir, '.relay/knowledge/ingest/overview.md'), 'utf8'), /^---\nverified: 2026-11-19\n---\n# How it works/);
    assert.strictEqual(fs.readFileSync(path.join(dir, '.relay/knowledge/ingest/notes.md'), 'utf8').includes('verified'), false);
  });

  test('the task says what to check, keeps the agent to the knowledge folder, and ends with a line Relay can read', () => {
    const quick = upkeepTask({ topic: 'ingest', title: 'Ingest', kind: 'quick', why: '1 point to confirm', items: ['overview.md points to src/a.ts, which changed.'] }, '.relay/knowledge/ingest', ['src/a.ts']);
    assert.strictEqual(quick.title, 'Knowledge: quick check of Ingest');
    assert.match(quick.spec, /^Quick check of the knowledge topic "Ingest" in \.relay\/knowledge\/ingest\/\. Confirm or correct the points below, and nothing else\./);
    assert.match(quick.spec, /Points to check:\n- overview\.md points to src\/a\.ts, which changed\.\n\nFiles that changed:\n- src\/a\.ts\n\nEdit only files under \.relay\/knowledge\/ingest\/\./);
    assert.match(quick.spec, /RESULT: needs deep research/);
    const deep = upkeepTask({ topic: 'ingest', title: 'Ingest', kind: 'deep', why: 'it is past its review date', items: [] }, '.relay/knowledge/ingest', []);
    assert.match(deep.spec, /^Research and bring fully up to date the knowledge topic "Ingest" in \.relay\/knowledge\/ingest\/, because it is past its review date\./);
    assert.strictEqual(deep.spec.includes('needs deep research'), false);
    assert.deepStrictEqual(['Done.\nRESULT: updated', 'x\nresult: Still true\n', 'Too big.\nRESULT: needs deep research', 'RESULT: updated\nlater\nRESULT: still true', 'no line', 'RESULT: maybe'].map(resultOf), ['updated', 'still_true', 'needs_deep', 'still_true', undefined, undefined]);
  });

  test('a topic\'s settings are read from and written to the front of its README, keeping what Relay does not know and everything below', () => {
    const load = topic('payments', { 'overview.md': body(['src/pay.ts']), 'notes.md': '# Notes\n' }, '---\ntitle: Payments\ndescription: Old words\ninclude: [src/pay]\nx-team: billing\n---\n# Payments\n\nWritten by hand.\n');
    assert.deepStrictEqual(topicSettings(load()), { title: 'Payments', description: 'Old words', covers: ['src/pay'], everyone: false, reviewEvery: '', minEffort: '', reviewers: [] });
    assert.deepStrictEqual(topicFileRows(load()).map((row) => row.rel).sort(), ['notes.md', 'overview.md']);
    assert.strictEqual(saveTopicSettings(load(), { title: 'Card payments', description: 'How cards are taken: and refunded', covers: ['src/pay', ' src/refund/ ', ''], everyone: true, reviewEvery: '90d', minEffort: 'high', reviewers: ['Security', 'Reviewer'] }), undefined);
    const readme = fs.readFileSync(path.join(dir, '.relay/knowledge/payments/README.md'), 'utf8');
    assert.match(readme, /^---\ntitle: Card payments\ndescription: "How cards are taken: and refunded"\ninclude: \[src\/pay, src\/refund\/\]\neveryone: true\nreview-every: 90d\nmin-effort: high\nrequire-review: \[Security, Reviewer\]\nx-team: billing\n---\n# Payments\n\nWritten by hand\./);
    assert.deepStrictEqual(topicSettings(load()), { title: 'Card payments', description: 'How cards are taken: and refunded', covers: ['src/pay', 'src/refund/'], everyone: true, reviewEvery: '90d', minEffort: 'high', reviewers: ['Security', 'Reviewer'] });
    // Turning things off removes their lines
    saveTopicSettings(load(), { ...topicSettings(load()), everyone: false, reviewEvery: '', minEffort: '', reviewers: [], covers: [] });
    assert.match(fs.readFileSync(path.join(dir, '.relay/knowledge/payments/README.md'), 'utf8'), /^---\ntitle: Card payments\ndescription: "How cards are taken: and refunded"\ninclude: \[\]\nx-team: billing\n---\n/);
    // What is refused, with nothing written
    const before = fs.readFileSync(path.join(dir, '.relay/knowledge/payments/README.md'), 'utf8');
    const settings = topicSettings(load());
    assert.match(String(saveTopicSettings(load(), { ...settings, title: '  ' })), /Give the topic a name/);
    assert.match(String(saveTopicSettings(load(), { ...settings, covers: ['../elsewhere'] })), /is not a path inside the project/);
    assert.match(String(saveTopicSettings(load(), { ...settings, covers: ['/etc'] })), /is not a path inside the project/);
    assert.match(String(saveTopicSettings(load(), { ...settings, reviewEvery: 'often' })), /a number and d, w or m/);
    assert.strictEqual(fs.readFileSync(path.join(dir, '.relay/knowledge/payments/README.md'), 'utf8'), before);
    // A new file is named from what it is about, and is not written over
    const made = addTopicFile(load(), 'Known issues');
    assert.strictEqual(typeof made !== 'string' && path.basename(made.path), 'known-issues.md');
    assert.strictEqual(fs.readFileSync(path.join(dir, '.relay/knowledge/payments/known-issues.md'), 'utf8'), '# Known issues\n\n');
    assert.match(String(addTopicFile(load(), 'Known issues')), /already a file called known-issues\.md/);
    assert.match(String(addTopicFile(load(), '  ')), /Say what the file is about/);
  });

  test('with nothing set, a quick check runs on the Fast tier and deep research on the Deep tier, each at its tier\'s effort', () => {
    const runners = ['Claude Code', 'Antigravity'];
    const tiers = { fast: ['Codex/mini', 'Claude Code/haiku'], standard: ['Claude Code/opus'], deep: ['Antigravity/gemini-4-carbon', 'Claude Code/fable'], effort: { fast: 'medium', standard: 'low', deep: 'low' } } satisfies ModelTiersConfig;
    const none = { quick: '', deep: '' };
    // The home route of each tier: its first entry on an AI tool that is set up
    assert.deepStrictEqual(upkeepRunsOnTiers(tiers, runners, none), {
      quick: { runner: 'Claude Code', model: 'haiku', effort: 'medium' },
      deep: { runner: 'Antigravity', model: 'gemini-4-carbon', effort: 'low' },
    });
    // A pool naming no set-up tool falls to the next pool (as homeRoute does), still at its own tier's effort
    assert.deepStrictEqual(upkeepRunsOnTiers({ ...tiers, fast: ['Codex/mini'] }, runners, none).quick, { runner: 'Claude Code', model: 'opus', effort: 'medium' });
    // No tiers and nothing set: nothing to run on
    assert.deepStrictEqual(upkeepRunsOnTiers(undefined, runners, none), { quick: undefined, deep: undefined });
  });

  test('the settings for what each kind runs on still win over the tiers', () => {
    const runners = ['Claude Code', 'Antigravity'];
    const tiers = { fast: ['Claude Code/haiku'], standard: ['Claude Code/opus'], deep: ['Claude Code/fable'], effort: { fast: 'low', standard: 'medium', deep: 'high' } } satisfies ModelTiersConfig;
    assert.deepStrictEqual(upkeepRunsOnTiers(tiers, runners, { quick: 'Antigravity/gemini-4-flash@medium', deep: 'opus' }), {
      quick: { runner: 'Antigravity', model: 'gemini-4-flash', effort: 'medium' },
      // (a bare model is on the tier's own tool)
      deep: { runner: 'Claude Code', model: 'opus', effort: undefined },
    });
    assert.deepStrictEqual(upkeepRunsOnTiers(undefined, runners, { quick: '', deep: 'Claude Code/fable@high' }).deep, { runner: 'Claude Code', model: 'fable', effort: 'high' });
    assert.deepStrictEqual([parseRunsOn('Claude Code/haiku@low', 'Antigravity', runners), parseRunsOn('gemini-4-flash', 'Antigravity', runners), parseRunsOn('  ', 'Antigravity', runners)], [{ runner: 'Claude Code', model: 'haiku', effort: 'low' }, { runner: 'Antigravity', model: 'gemini-4-flash', effort: undefined }, undefined]);
  });

  test('upkeep never reads an agent\'s own AI tool, model or fallbacks', () => {
    const root = path.resolve(__dirname, '..', '..', 'src');
    for (const file of ['team/KnowledgeUpkeep.ts', 'host/knowledgeUpkeep.ts']) {
      const text = fs.readFileSync(path.join(root, file), 'utf8');
      assert.doesNotMatch(text, /\bfallbacks\b|definition\??\.(agent|model)\b|researcher\??\.(agent|model)\b|\bagent\.(agent|model)\b/, file);
    }
  });
});
