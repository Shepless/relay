import { OWNER_VOICE_RULE } from '@relay-v3/contract';
import { expect, test } from 'vitest';
import { testProject } from '../pipeline/fixture';
import { readCompactContext } from './context';
import { formatLivingDoc, parseLivingDoc } from './docs';
import { assemblePrompt } from './prompt';

const doc = (name: string, alwaysInclude: boolean, body: string) =>
  parseLivingDoc(`docs/${name}.md`, formatLivingDoc({ title: name.toUpperCase(), summary: `${name} summary`, alwaysInclude, body }));
const sources = { instructions: ' You are the Coder. ', globalRules: ' G ', projectRules: ' P ', recordsDir: '/r' };

test('the prompt is rules, then always-included docs alphabetically, then a one-line index of the rest, then the task, with a head that never changes between tasks', () => {
  const docs = [doc('zeta', true, 'Zeta body.'), doc('alpha', true, 'Alpha body.'), doc('beta', false, 'Beta body.')];
  const first = assemblePrompt({ ...sources, docs, task: 'Build one' });
  const order = ['You are the Coder.', '# Rules for every project\n\nG', '# Rules for this project\n\nP', '## Doc: ALPHA (docs/alpha.md)\n\nAlpha body.',
    '## Doc: ZETA (docs/zeta.md)', '# Project docs (read from `/r/` when relevant)\n\n- docs/beta.md — beta summary', OWNER_VOICE_RULE, '# Task\n\nBuild one'].map((part) => first.text.indexOf(part));
  expect(order).toEqual([...order].sort((a, b) => a - b));
  expect(order).not.toContain(-1);
  expect(first.text).not.toContain('Beta body.');
  expect(first.text.split(OWNER_VOICE_RULE)).toHaveLength(2);
  expect(first.text).toContain(`${OWNER_VOICE_RULE}\n\n# Task`);

  const second = assemblePrompt({ ...sources, docs: [...docs].reverse(), task: 'Build two' });
  const head = (text: string) => text.slice(0, text.indexOf('# Task'));
  expect(head(second.text)).toBe(head(first.text));
  expect(assemblePrompt({ ...sources, docs: [], task: 'T' }).text).toBe('You are the Coder.\n\n# Rules for every project\n\nG\n\n# Rules for this project\n\nP\n\n' + `${OWNER_VOICE_RULE}\n\n# Task\n\nT`);
});

test('a doc that does not fit the token budget is only indexed, and a later smaller one may still go in whole', async () => {
  const docs = [doc('a', true, 'x'.repeat(400)), doc('b', true, 'y'.repeat(4_000)), doc('c', true, 'z'.repeat(400))];
  const context = await readCompactContext(testProject(), async () => ({ rev: 1, rows: [{ do: 'Reuse', dont: 'Duplicate' }] }));
  const prompt = assemblePrompt({ instructions: 'Role', context, docs, recordsDir: '/r', task: 'T', docBudgetTokens: 250,
    stagedDocs: new Map([['docs/b.md', '../inputs/1-b.md']]) });
  expect(prompt.text.startsWith(`Role\n\n${context.text}\n\n## Doc: A`)).toBe(true);
  expect(prompt.text).not.toContain('/r/');
  expect(prompt.included.map((d) => d.path)).toEqual(['docs/a.md', 'docs/c.md']);
  expect(prompt.text).toContain('- ../inputs/1-b.md — b summary');
  expect(prompt.text).not.toContain('y'.repeat(10));
});
