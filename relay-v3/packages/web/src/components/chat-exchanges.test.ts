import { expect, test } from 'vitest';
import { mergeItems, type ChatItem } from './chat-exchanges';

const answer = (text: string, streaming = true): ChatItem => ({ kind: 'assistant_message', id: 7, ordinal: 3, turnId: 1, at: 1, streaming, text });
const asked: ChatItem = { kind: 'user_message', id: 6, ordinal: 2, turnId: 1, at: 1, streaming: true, text: 'Plan it', source: 'owner', attachments: [] };

test('stream appends extend the text of the item they name, in order, and the last one says whether it still streams', () => {
  const shown = mergeItems([], [{ items: [asked, answer('Here ')] }]);

  const merged = mergeItems(shown, [{ appends: [
    { id: 7, from: 5, append: 'is the ', at: 2, streaming: true },
    { id: 7, from: 12, append: 'plan.', at: 3, streaming: false },
  ] }]);

  expect(merged).toEqual([asked, { ...answer('Here is the plan.', false), at: 3 }]);
  expect(merged[0]).toBe(shown[0]); // an item no append names is kept as it was, so its exchange is not drawn again
});

test('deltas of one frame apply in the order they came, so an item resent whole after an append keeps its text', () => {
  const shown = mergeItems([], [{ items: [asked, answer('Here ')] }]);

  const merged = mergeItems(shown, [
    { appends: [{ id: 7, from: 5, append: 'is', at: 2, streaming: true }] },
    { items: [answer('Rewritten whole.', false)] },
  ]);

  expect(merged).toEqual([asked, answer('Rewritten whole.', false)]);
});
