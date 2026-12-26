import { expect, test } from 'vitest';
import { RPC_CATALOG, viewPatch } from '../index';

const SESSION = '11111111-2222-4333-8444-555555555555';
const NEXT = '22222222-3333-4444-8555-666666666666';
const REQUEST = '33333333-4444-4555-8666-777777777777';

const update = (input: object) => RPC_CATALOG['chat.update'].input.parse(input);
const START = { set: 'handoverStart', sessionId: SESSION, requestId: REQUEST, previousRequestId: null, draftRevision: 0 };

test('chat.update takes the handover actions and a draft revision, with bounded inputs', () => {
  for (const input of [
    START,
    { ...START, previousRequestId: REQUEST },
    { set: 'handoverCancel', sessionId: SESSION, requestId: REQUEST },
    { set: 'handoverSuggestion', sessionId: SESSION, choice: 'not_now' },
    { set: 'draft', sessionId: SESSION, text: 'hi' },
    { set: 'draft', sessionId: SESSION, text: 'hi', expectedRevision: 4 },
  ]) expect(update(input)).toEqual(input);

  for (const input of [
    { ...START, requestId: 'not-a-uuid' },
    { ...START, previousRequestId: undefined },
    { ...START, draftRevision: -1 },
    { ...START, draftRevision: 1.5 },
    { ...START, draftRevision: Number.MAX_SAFE_INTEGER + 1 },
    { ...START, successorId: NEXT },
    { set: 'handoverSuggestion', sessionId: SESSION, choice: 'dismiss' },
    { set: 'draft', sessionId: SESSION, text: 'hi', expectedRevision: -1 },
  ]) expect(() => update(input)).toThrow();

  const output = RPC_CATALOG['chat.update'].output;
  expect(output.parse({ ok: true })).toEqual({ ok: true });
  expect(output.parse({ ok: true, draftRevision: 5 })).toEqual({ ok: true, draftRevision: 5 });
});

const CHAT = { sessionId: SESSION, title: 'Lead', role: 'lead', state: 'idle', done: false, folder: null, updatedAt: 1 };
const HEALTH = {
  compactions: 14, manualCompactions: 4, autoCompactions: 10, turns: 210, createdAt: 1, freshAfter: 0,
  eligible: true, quietProject: false, suggest: false, blockedBy: 'needs_owner',
};
const HANDOVER = {
  phase: 'committed', requestId: REQUEST, reason: null, successorId: NEXT, sourceMode: 'transcript',
  incoming: { from: NEXT, itemId: 7, capturedAt: 2, sourceMode: 'fork' }, health: HEALTH,
};

test('chat summaries carry handover metadata through the list, the view and one chat, and older chats still parse', () => {
  const list = { chats: [CHAT, { ...CHAT, handover: HANDOVER }], folders: [], more: false };
  expect(RPC_CATALOG['chat.list'].output.parse(list)).toEqual(list);
  const patch = { type: 'view.patch', subId: 's1', rev: 1, view: { name: 'chats', value: list } };
  expect(viewPatch.parse(patch)).toEqual(patch);
  const one = { chat: { ...CHAT, handover: HANDOVER }, options: {}, draftRevision: 3 };
  expect(RPC_CATALOG['chat.item'].output.parse(one)).toEqual(one);

  for (const handover of [
    { ...HANDOVER, phase: 'done' },
    { ...HANDOVER, reason: 'provider exploded' },
    { ...HANDOVER, health: { ...HEALTH, blockedBy: 'other' } },
    { ...HANDOVER, incoming: { ...HANDOVER.incoming, sourceMode: null } },
  ]) expect(() => RPC_CATALOG['chat.item'].output.parse({ ...one, chat: { ...CHAT, handover } })).toThrow();
});

const ITEM = { id: 1, ordinal: 1, turnId: null, at: 2, streaming: false, kind: 'lead_handover', from: SESSION, capturedAt: 2, sourceMode: 'fork' };
const transcript = (item: object) => RPC_CATALOG['chat.transcript'].output.parse({ items: [item], more: false });

test('a handover item holds its brief inline or names its blob, and says how it was made', () => {
  for (const item of [{ ...ITEM, text: '{}' }, { ...ITEM, sourceMode: 'transcript', textBlobHash: 'a'.repeat(64) }]) {
    expect(transcript(item).items?.[0]).toEqual(item);
  }
  for (const item of [{ ...ITEM, sourceMode: 'guess' }, { ...ITEM, sourceMode: undefined }, { ...ITEM, from: 'x' }, { ...ITEM, summary: 'x' }, { ...ITEM, kind: 'handover' }]) {
    expect(() => transcript(item)).toThrow();
  }
});
