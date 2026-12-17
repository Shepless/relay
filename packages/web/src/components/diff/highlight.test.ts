import { expect, test } from 'vitest';
import { highlight, highlightDiff, languageFor } from './highlight';

test('resolves aliases, special filenames and unknown extensions', () => {
  expect(['src/app.MTS', 'Dockerfile.dev', 'ci.yml', 'a.sh', 'a.txt'].map(languageFor))
    .toEqual(['typescript', 'docker', 'yaml', 'shellscript', undefined]);
});

test('skips excess lines and UTF-8 bytes before scheduling work', () => {
  expect(highlight('a.ts', Array<string>(2501).fill(''))).toBeUndefined();
  expect(highlight('a.ts', ['é'.repeat(102401)])).toBeUndefined();
});

test('the byte budget applies before separating old and new lines', async () => {
  const text = 'é'.repeat(51200);
  expect(await highlightDiff('a.ts', [
    { kind: 'del', oldLine: 1, newLine: null, text },
    { kind: 'add', oldLine: null, newLine: 1, text },
  ])).toBeUndefined();
});

test('shares work by language and content and preserves multiline scope across batches', async () => {
  const lines = [...Array<string>(79).fill(''), '/* comment', 'end */ const x = 1'];
  const pending = highlight('a.ts', lines);
  expect(highlight('b.ts', [...lines])).toBe(pending);
  const tokens = await pending;
  expect(tokens?.[80]?.map(t => t.content).join('')).toBe(lines[80]);
  expect(tokens?.[80]?.[0]?.color).toBe(tokens?.[79]?.[0]?.color);
  expect(new Set(tokens?.[80]?.map(t => t.color)).size).toBeGreaterThan(2);
  expect(highlight('a.ts', lines)).toBe(pending);
  for (let i = 0; i < 8; i++) await highlight('a.ts', [String(i)]);
  const reopened = highlight('a.ts', lines);
  expect(reopened).not.toBe(pending);
  await reopened;
});
