import type { MilestoneId, RunId, SessionId, SliceId } from '@relay-v3/contract';
import { expect, test } from 'vitest';
import { findAbTestRun, findPlaybookRun, groupExchanges, mergeItems, parseHandoverBrief, wakeOf, writingEntry, type ChatItem } from './chat-exchanges';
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

  expect(exchange?.entries.map((entry) => entry.type)).toEqual(['answer', 'roadmap', 'answer', 'roadmap']);
  const [, first, , second] = exchange?.entries ?? [];
  expect(first?.type === 'roadmap' && netChanges(first.items).slices).toEqual([expect.objectContaining({ sliceId: slice, op: 'created', title: 'Slice edited' })]);
  expect(second?.type === 'roadmap' && second.items.map((each) => each.turnId)).toEqual([2]);
});

test('an owner- or trigger-started playbook card opens its own exchange below Lead\'s reply, keeping who started it; one Lead started stays inside its exchange', () => {
  const card = (id: number, initiatedBy: 'owner' | 'lead' | 'trigger'): ChatItem => ({
    kind: 'notice', id, ordinal: id, turnId: null, at: 1, streaming: false, noticeKind: 'playbook_run', state: 'running',
    text: JSON.stringify({ runId: '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d', workflowSlug: 'research', title: 'Research', objective: 'Why?', initiatedBy, state: 'running', steps: [], error: null }),
  });
  const reply = { ...answer('Done.', false), id: 8, ordinal: 8 };

  const owned = groupExchanges([asked, reply, card(10, 'owner')]);
  expect(owned.map((exchange) => [exchange.prompt?.id ?? null, exchange.turnId, exchange.entries.map((entry) => entry.type)])).toEqual([[6, 1, ['answer']], [null, null, ['playbook']]]);

  const led = groupExchanges([asked, reply, card(10, 'lead')]);
  expect(led.map((exchange) => exchange.entries.map((entry) => entry.type))).toEqual([['answer', 'playbook']]);

  const triggered = groupExchanges([asked, reply, card(10, 'trigger')]);
  expect(triggered.map((exchange) => [exchange.prompt?.id ?? null, exchange.entries.map((entry) => entry.type === 'playbook' ? entry.run.initiatedBy : entry.type)])).toEqual([[6, ['answer']], [null, ['trigger']]]);

  expect(groupExchanges([card(10, 'owner')]).map((exchange) => exchange.entries.map((entry) => entry.type))).toEqual([['playbook']]);
});

test('a screenshot is a kept record: a turn_artifact notice and a playbook step both read it, and one with no title or path is dropped', () => {
  const shot = { type: 'screenshot', title: 'Home QA', path: 'qa/home.png' };
  const notice = (id: number, text: object): ChatItem => ({ kind: 'notice', id, ordinal: id, turnId: 1, at: 1, streaming: false, noticeKind: 'turn_artifact', state: null, text: JSON.stringify(text) });
  const kept = [{ type: 'doc', title: 'Architecture', path: 'docs/arch.md' }, { type: 'upload', title: 'Notes', path: 'uploads/notes.pdf' }];
  const [shown] = groupExchanges([asked, ...kept.map((each, at) => notice(20 + at, each))]);
  expect(shown?.entries.flatMap((entry) => (entry.type === 'artifacts' ? [entry.artifacts] : []))).toEqual([kept]); // Living Docs and uploads are kept records too
  const [exchange] = groupExchanges([asked, notice(10, shot), notice(11, { type: 'screenshot', title: 'No path' })]);
  expect(exchange?.entries.flatMap((entry) => (entry.type === 'artifacts' ? [entry.artifacts] : []))).toEqual([[shot]]);

  const run: ChatItem = {
    kind: 'notice', id: 12, ordinal: 12, turnId: null, at: 1, streaming: false, noticeKind: 'playbook_run', state: 'completed',
    text: JSON.stringify({ runId: '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d', workflowSlug: 'qa', title: 'QA', objective: '', initiatedBy: 'owner', state: 'completed', steps: [{ name: 'shoot', status: 'succeeded', artifacts: [shot] }], error: null }),
  };
  expect(findPlaybookRun([run], '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d' as RunId)?.steps[0]?.artifacts).toEqual([shot]);

  // parallel lanes ride the step; a single lane (or none, as on older cards) leaves the step as it was
  const A = '11111111-1111-4111-8111-111111111111';
  const lane = (n: number, state: string, sessionId: string | null) => ({ lane: n, state, sessionId, runner: 'claude', model: `m${n}` });
  const lanesOf = (lanes: object[]) => findPlaybookRun([{ ...run, text: JSON.stringify({ ...JSON.parse(run.kind === 'notice' ? run.text : '{}'), steps: [{ name: 'shoot', status: 'succeeded', lanes }] }) }], '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d' as RunId)?.steps[0]?.lanes;
  expect(lanesOf([lane(0, 'succeeded', A), lane(1, 'failed', null), { lane: 2, state: 'bogus' }])).toEqual([
    { lane: 0, state: 'succeeded', sessionId: A, runner: 'claude', model: 'm0' }, { lane: 1, state: 'failed', sessionId: null, runner: 'claude', model: 'm1' },
  ]);
  expect(lanesOf([lane(0, 'succeeded', A)])).toBeUndefined();
});

test('a playbook parked at its gate reads awaiting_gate with its waiting gate step, and a settled gate keeps its note', () => {
  const runId = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d' as RunId;
  const run = (state: string, steps: readonly object[]): ChatItem => ({
    kind: 'notice', id: 13, ordinal: 13, turnId: null, at: 1, streaming: false, noticeKind: 'playbook_run', state,
    text: JSON.stringify({ runId, workflowSlug: 'qa', title: 'QA', objective: '', initiatedBy: 'owner', state, steps, error: null }),
  });
  const parked = findPlaybookRun([run('awaiting_gate', [{ name: 'approve', type: 'gate', status: 'waiting', artifacts: [] }])], runId);
  expect(parked).toMatchObject({ state: 'awaiting_gate', steps: [{ name: 'approve', type: 'gate', status: 'waiting' }] });
  expect(parked?.steps[0]).not.toHaveProperty('gateNote');

  const settled = findPlaybookRun([run('running', [{ name: 'approve', type: 'gate', status: 'succeeded', gateNote: 'Skip the cache' }, { name: 'later', status: 'succeeded', gateNote: '' }])], runId);
  expect(settled?.steps.map((each) => each.gateNote)).toEqual(['Skip the cache', undefined]);
});

test('an A/B test notice is one scorecard entry, read once per revision; an owner-started one opens its own exchange; unreadable ones stay plain notices', () => {
  const RUN = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d' as RunId;
  const trial = { sliceId: '1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f', code: 'M37/05', title: 'Runner', landedFrom: 'a1', landedTo: 'b2', status: 'running', control: null, challenger: null, startedAt: 1, endedAt: null };
  const card = (id: number, initiatedBy: 'owner' | 'lead', extra: Record<string, unknown> = {}): ChatItem => ({
    kind: 'notice', id, ordinal: id, turnId: null, at: 1, streaming: false, noticeKind: 'abtest_run', state: 'running',
    text: JSON.stringify({ runId: RUN, workflowSlug: 'standard', workflowTitle: 'Standard', stepName: 'build', challenger: { runner: 'claude', model: 'sonnet' }, initiatedBy, state: 'running', trials: [trial, { sliceId: 'no-status' }], summary: {}, decision: null, error: null, ...extra }),
  });
  const reply = { ...answer('Done.', false), id: 8, ordinal: 8 };

  const items = [asked, reply, card(10, 'owner')];
  const owned = groupExchanges(items);
  expect(owned.map((exchange) => exchange.entries.map((entry) => entry.type))).toEqual([['answer'], ['abtest']]);
  expect(groupExchanges([asked, reply, card(10, 'lead')]).map((exchange) => exchange.entries.map((entry) => entry.type))).toEqual([['answer', 'abtest']]);

  const entry = owned[1]?.entries[0];
  expect(entry?.type === 'abtest' && entry.run.trials.map((each) => each.sliceId)).toEqual([trial.sliceId]); // a trial it cannot read is dropped
  expect(findAbTestRun(items, RUN)).toBe(entry?.type === 'abtest' ? entry.run : null);
  expect(findAbTestRun(items, '3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b' as RunId)).toBeNull();

  const unreadable = [card(11, 'owner', { state: 'sleeping' }), card(12, 'owner', { trials: 'none' })];
  expect(groupExchanges(unreadable).flatMap((exchange) => exchange.entries.map((each) => each.type))).toEqual(['activity', 'activity']);
});

test('a question bound to a release, by a train\'s or a milestone\'s id, is its own release entry, never in the wizard of the questions beside it; an unbound one or another binding stays a question', () => {
  const milestone = '7e1d2c3b-4a5f-4e6d-8c7b-9a0f1e2d3c4b' as MilestoneId;
  const question = (id: number, binding?: { kind: 'release' | 'slice'; id: string }): ChatItem => ({
    kind: 'question', id, ordinal: id, turnId: 1, at: 1, streaming: false, title: `Q${id}`, questionKind: 'approval', state: 'open', answer: null, options: [{ id: '1', label: 'Release' }],
    ...(binding === undefined ? {} : { binding }),
  });

  const [exchange] = groupExchanges([asked, question(7), question(8, { kind: 'release', id: milestone }), question(9), question(10, { kind: 'release', id: 'rel-1' }), question(11, { kind: 'slice', id: milestone })]);

  expect(exchange?.entries.map((entry) => entry.type)).toEqual(['questions', 'release', 'release']);
  expect(exchange?.entries.slice(1)).toMatchObject([{ key: 8, releaseRef: milestone }, { key: 10, releaseRef: 'rel-1' }]);
  expect(exchange?.entries.flatMap((entry) => (entry.type === 'questions' ? entry.items.map((item) => item.id) : []))).toEqual([7, 9, 11]);
});

test('questions of one title never share a card, with or without a turn, so each title on a card names one question', () => {
  const cards = (turnId: number | null) => {
    const question = (id: number, title: string): ChatItem => ({
      kind: 'question', id, ordinal: id, turnId, at: 1, streaming: false, title, questionKind: 'approval', state: 'open', answer: null, options: [{ id: '1', label: 'Remove' }],
    });
    const items = [asked, question(7, 'Remove?'), question(8, 'Remove?'), question(9, 'Other?'), question(10, 'Remove?')];
    return groupExchanges(items).flatMap((exchange) => exchange.entries.map((entry) => (entry.type === 'questions' ? entry.items.map((item) => item.id) : entry.type)));
  };

  expect(cards(1)).toEqual([[7], [8, 9], [10]]);
  expect(cards(null)).toEqual([[7], [8, 9], [10]]);
});

test('a turn\'s cards float below that turn\'s last answer in posting order, while work, dividers and later turns keep their place; a turn with no answer keeps its cards where they came', () => {
  const milestone = '7e1d2c3b-4a5f-4e6d-8c7b-9a0f1e2d3c4b' as MilestoneId;
  const base = { ordinal: 0, at: 1, streaming: false } as const;
  const approval = (id: number, turnId: number): ChatItem => ({
    ...base, kind: 'question', id, turnId, title: 'Release?', questionKind: 'approval', state: 'open', answer: null, options: [{ id: '1', label: 'Release' }], binding: { kind: 'release', id: milestone },
  });
  const file = (id: number, turnId: number | null): ChatItem => ({ ...base, kind: 'notice', id, turnId, noticeKind: 'turn_artifact', state: null, text: JSON.stringify({ type: 'file', path: 'a.ts', line: null }) });
  const work = (id: number, turnId: number): ChatItem => ({ ...base, kind: 'tool_call', id, turnId, title: 'ls', toolKind: 'execute' } as ChatItem);
  const said = (id: number, turnId: number): ChatItem => ({ ...answer('Text', false), id, ordinal: id, turnId });
  const wakeBanner: ChatItem = { ...base, kind: 'user_message', id: 20, turnId: 2, source: 'system', attachments: [], text: 'You have 1 new message:\n\n[note from Relay] hi' };
  const ask = (id: number, turnId: number): ChatItem => ({ ...base, kind: 'question', id, turnId, title: 'Which?', questionKind: 'choice', state: 'open', answer: null, options: [{ id: '1', label: 'A' }] });
  const moved = (id: number, turnId: number): ChatItem => ({
    ...base, kind: 'model_switch', id, turnId, fromRunner: 'claude', fromModel: 'opus', toRunner: 'codex', toModel: 'gpt-5.5', reason: 'you_chose', status: 'switched',
  } as ChatItem);
  const types = (items: readonly ChatItem[]) => groupExchanges(items)[0]?.entries.map((entry) => entry.type);

  // one turn: a release card and an artifact card posted before the text land after it, work stays before
  expect(types([asked, work(2, 1), approval(3, 1), file(4, 1), said(5, 1)])).toEqual(['work', 'answer', 'release', 'artifacts']);
  // two wakes in one exchange: each turn's cards sit under its own answer, never past the next wake banner
  expect(types([asked, approval(3, 1), said(5, 1), wakeBanner, file(21, 2), said(22, 2)])).toEqual(['answer', 'release', 'activity', 'answer', 'artifacts']);
  // streaming (no answer yet): cards stay where they came
  expect(types([asked, approval(3, 1), file(4, 1)])).toEqual(['release', 'artifacts']);
  // a card of a turn other than the one answering is left alone
  expect(types([asked, approval(3, 2), said(5, 1)])).toEqual(['release', 'answer']);
  // two answers in one turn: cards land after the last; questions float too, a switch and a card of no turn keep their place
  expect(types([asked, ask(3, 1), said(4, 1), moved(6, 1), file(8, null), said(9, 1)])).toEqual(['answer', 'switch', 'artifacts', 'answer', 'questions']);
});

test('the entry being written is the answer still streaming above its turn\'s floated cards, else the newest', () => {
  const card: ChatItem = { kind: 'notice', id: 4, ordinal: 4, turnId: 1, at: 1, streaming: true, noticeKind: 'turn_artifact', state: null, text: JSON.stringify({ type: 'file', path: 'a.ts', line: null }) };
  const writing = (items: readonly ChatItem[]) => writingEntry(groupExchanges(items)[0]?.entries ?? [])?.type;

  expect(writing([asked, card, answer('Writing…')])).toBe('answer'); // the card floats below; the answer is still the one written
  expect(writing([asked, card])).toBe('artifacts'); // no answer yet: the newest
  expect(writing([asked, answer('Done'), { ...card, turnId: 2 }])).toBe('artifacts'); // a card of another turn is not floated
});

// Each note verbatim as the engine writes it (coordinator `outcomeNote`, coord-tools `finishWorker` and `reportOf`), joined as wakes.ts `compose` joins them.
const wakeText = (...notes: string[]) => `You have ${notes.length} new message${notes.length === 1 ? '' : 's'}:\n\n${notes.join('\n\n')}`;
const said = (source: 'owner' | 'system', text: string): Extract<ChatItem, { kind: 'user_message' }> =>
  ({ kind: 'user_message', id: 9, ordinal: 9, turnId: 2, at: 1, streaming: false, source, attachments: [], text });
const wake = (...notes: string[]) => said('system', wakeText(...notes));

test('a Lead wake reads as one entry per note, each with its sender, tone and one-line headline; any other activity is no wake', () => {
  expect(wakeOf(wake('[report from Relay] Slice "Archive RPC" completed in 3m 53s (commit ea548c97).'))).toEqual([
    { sender: 'Relay', tone: 'completed', headline: 'Archive RPC completed · 3m 53s', body: 'Commit ea548c97' },
  ]);
  expect(wakeOf(wake(
    '[report from Relay] Slice "Releases page" held after 9m 32s: Reviewer needs a decision\nwhich empty state?',
    '[report from Relay] Slice "Board" failed (held) after 12m: escalation_exhausted',
    '[report from UIDesigner] Task t2 "Audit" completed. Dispatch d7.\n\nOne must fix at 390px.',
    '[report from Coder] Task t3 failed. Dispatch d8.\n\nTests broke.',
    '[message from Architect] Spec ready\n3 slices, no schema change',
  ))).toEqual([
    { sender: 'Relay', tone: 'held', headline: 'Releases page held · 9m 32s', body: 'Reviewer needs a decision\nwhich empty state?' },
    { sender: 'Relay', tone: 'failed', headline: 'Board failed · 12m', body: 'escalation_exhausted' },
    { sender: 'UIDesigner', tone: 'completed', headline: 'Audit completed', body: 'One must fix at 390px.' },
    { sender: 'Coder', tone: 'failed', headline: 'Task t3 failed', body: 'Tests broke.' },
    { sender: 'Architect', tone: 'info', headline: 'Spec ready', body: '3 slices, no schema change' },
  ]);
  expect(wakeOf(said('system', 'Checks passed'))).toBeNull(); // a plain system message
  expect(wakeOf(said('owner', wakeText('[note from Relay] hi')))).toBeNull(); // the owner's own words are never a wake
});

test('the handover brief is never a feed row, and its envelope splits into facts and five recollections or not at all', () => {
  const brief: ChatItem = { kind: 'lead_handover', id: 1, ordinal: 1, turnId: null, at: 1, streaming: false, from: '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d' as SessionId, capturedAt: 1, sourceMode: 'fork', text: '{}' };
  expect(groupExchanges([brief])).toEqual([]);
  expect(groupExchanges([brief, asked]).map((exchange) => exchange.items)).toEqual([[asked]]);

  const conversation = { focus: 'Ship it', decisions: '- One\n2. Two\n', deferredRejected: 'None known', preferences: 'Plain English', openQuestions: 'None known' };
  const parsed = parseHandoverBrief(JSON.stringify({ version: 1, snapshot: { activeSlices: [] }, conversation }));
  expect(parsed?.facts).toEqual({ activeSlices: [] });
  expect(parsed?.recollection.map((section) => section.lines)).toEqual([['Ship it'], ['One', 'Two'], ['None known'], ['Plain English'], ['None known']]);
  for (const bad of ['not json', '[]', JSON.stringify({ snapshot: {}, conversation: { ...conversation, focus: '' } })]) expect(parseHandoverBrief(bad)).toBeNull();
});
