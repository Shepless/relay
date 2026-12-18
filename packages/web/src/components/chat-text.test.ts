import { expect, test } from 'vitest';
import { parseTurn } from './chat-text';

test('a line opening with an inline ```span``` stays prose, so a fence after it still opens and closes', () => {
  expect(parseTurn('```npm test``` passes.\n\n```ts\nconst a = 1;\n```\nDone.')).toEqual([
    { kind: 'text', text: '```npm test``` passes.' },
    { kind: 'code', lang: 'ts', text: 'const a = 1;' },
    { kind: 'text', text: 'Done.' },
  ]);
});

test.each(['html', 'chart', 'mermaid', 'table'])('%s keeps its source and kind until a matching fence closes', (kind) => {
  const open = '````' + kind + '\nsource\n```';
  const block = { kind, text: 'source\n```' };
  expect(parseTurn(open)).toEqual([{ ...block, closed: false }]);
  expect(parseTurn(open + '\n````')).toEqual([{ ...block, closed: true }]);
});
