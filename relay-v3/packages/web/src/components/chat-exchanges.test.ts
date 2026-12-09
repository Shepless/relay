import type { MilestoneId, SliceId } from '@relay-v3/contract';
import { expect, test } from 'vitest';
import { groupExchanges, mergeItems, type ChatItem } from './chat-exchanges';
import { netChanges } from './roadmap-card-model';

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

test('an item not shown yet that comes below the last ordinal (a steer during a reply) goes in ordinal order; one before the loaded window waits for its page', () => {
  const steer: ChatItem = { ...asked, id: 8, ordinal: 4, source: 'owner', steered: true, text: 'Also this' };
  const later = { ...answer('More'), id: 9, ordinal: 5 };
  const older: ChatItem = { ...asked, id: 1, ordinal: 1 };

  expect(mergeItems([asked, answer('Here '), later], [{ items: [steer, older] }])).toEqual([asked, answer('Here '), steer, later]);
});

test('each turn\'s roadmap changes gather into one card where its first came, netted per entity; another turn gets its own', async () => {
  const [slice, milestone] = ['00000000-0000-4000-8000-000000000001', '11111111-0000-4000-8000-000000000001'] as const;
  const change = (id: number, turnId: number, op: 'created' | 'edited' | 'removed'): ChatItem => ({
    kind: 'roadmap_changes', id, ordinal: id, turnId, at: 1, streaming: false, milestones: [],
    slices: [{ sliceId: slice as SliceId, milestoneId: milestone as MilestoneId, op, title: `Slice ${op}` }],
  });
  const later = { ...answer('Done.', false), id: 9, ordinal: 9 };
  const retry = { ...answer('Again.', false), id: 11, ordinal: 11, turnId: 2 };

  const [exchange] = groupExchanges([asked, change(7, 1, 'created'), later, change(10, 1, 'edited'), retry, change(12, 2, 'edited')]);

  expect(exchange?.entries.map((entry) => entry.type)).toEqual(['roadmap', 'answer', 'answer', 'roadmap']);
  const [first, , , second] = exchange?.entries ?? [];
  expect(first?.type === 'roadmap' && netChanges(first.items).slices).toEqual([expect.objectContaining({ sliceId: slice, op: 'created', title: 'Slice edited' })]);
  expect(second?.type === 'roadmap' && second.items.map((each) => each.turnId)).toEqual([2]);
});
