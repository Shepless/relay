import type { MilestoneId, RunId, SessionId, SliceId } from '@relay-v3/contract';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { attachmentUrl } from '../src/components/attachments';
import { type ChatItem, findAbTestRun, findPlaybookRun, groupExchanges, mergeItems, parseHandoverBrief, type TurnMeta, wakeOf, writingEntry } from '../src/components/chat-exchanges';
import { parseTurn } from '../src/components/chat-text';
import type { ThreadUsage } from '../src/components/ContextMeter';
import { displaySubject, plainTitle, remainingMarkdown } from '../src/components/display-subject';
import { draftChannel } from '../src/components/draft-transfer';
import { netChanges } from '../src/components/roadmap-card-model';
import { insertCommand, insertPlaybook, readSlash, slashHint, slashTrigger } from '../src/components/slash-commands';
import { mergeThreadUsage } from '../src/components/thread-usage';
import type { RelaySocket } from '../src/transport/ws';

describe('chat-exchanges', () => {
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
});

describe('chat-text', () => {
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
});

describe('attachments', () => {
  const fileUrl = (path: string) => `/api/project-file?path=${path}`;

  test('a sent file in the project\'s uploads or records is served by its own file route, any other by the project file route', () => {
    expect(attachmentUrl('/srv/relay/projects/p-a/records/qa/annotate-1.png', fileUrl)).toBe('/api/file/p-a@records/qa/annotate-1.png');
    expect(attachmentUrl('/srv/relay/projects/p-a/uploads/shot one.png', fileUrl)).toBe('/api/file/p-a@uploads/shot%20one.png');
    expect(attachmentUrl('/srv/relay/projects/p-a/records/secrets/x.png', fileUrl)).toBe(fileUrl('/srv/relay/projects/p-a/records/secrets/x.png'));
    expect(attachmentUrl('src/a.png', fileUrl)).toBe(fileUrl('src/a.png'));
  });
});

describe('draft-transfer', () => {
  const CHAT = 'chat-a' as SessionId;

  /** The server's one draft, counting saves and refusing a stale one, as `chat.update` `draft` does. */
  function server(text = '') {
    const draft = { text, revision: 1 };
    const writes: string[] = [];
    const gate = { offline: false, held: null as Promise<void> | null };
    const call = async (name: string, input: { readonly text: string; readonly expectedRevision?: number }) => {
      if (gate.offline) throw new Error('offline');
      if (name === 'chat.item') return { draftText: draft.text, draftRevision: draft.revision };
      await gate.held;
      if (input.expectedRevision !== undefined && input.expectedRevision !== draft.revision) throw new Error('stale draft');
      writes.push(input.text);
      draft.text = input.text;
      return { ok: true, draftRevision: ++draft.revision };
    };
    /** A tab of its own on this server, its box filled from the draft as it is now. */
    const tab = () => {
      const channel = draftChannel({ call } as unknown as RelaySocket, 'p');
      channel.observe(CHAT, draft.revision, draft.text);
      return channel;
    };
    return { draft, writes, gate, tab };
  }
  const fail = vi.fn();
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  test('a flush waits for the save in flight, the returned text behind it and the debounced typing, in order, and answers the confirmed revision', async () => {
    const { draft, writes, gate, tab } = server();
    const channel = tab();
    let release = () => {};
    gate.held = new Promise<void>((resolve) => (release = resolve));
    channel.change(CHAT, 'one', fail);
    await vi.advanceTimersByTimeAsync(400);
    const returned = channel.append(CHAT, (saved) => `${saved}\nreturned`);
    channel.change(CHAT, 'one\nreturned, two', fail);
    const flushed = channel.flush(CHAT);
    expect(writes).toEqual([]);
    release();
    await returned;
    expect(await flushed).toEqual({ ok: true, revision: 4 });
    expect(writes).toEqual(['one', 'one\nreturned', 'one\nreturned, two']);
    expect(draft.text).toBe('one\nreturned, two');
  });

  test('a flush is blocked, saving nothing, while the box holds something a handover would lose', async () => {
    const { writes, tab } = server();
    const channel = tab();
    channel.change(CHAT, 'with a file', fail);
    channel.block(CHAT, 'uploading');
    expect(await channel.flush(CHAT)).toEqual({ ok: false, reason: 'uploading' });
    expect(writes).toEqual([]);
    channel.block(CHAT, null);
    expect(await channel.flush(CHAT)).toMatchObject({ ok: true });
  });

  test('a failed save blocks the flush and keeps the text, which the next flush saves', async () => {
    const { draft, gate, tab } = server('before');
    const channel = tab();
    gate.offline = true;
    channel.change(CHAT, 'typed offline', fail);
    expect(await channel.flush(CHAT)).toEqual({ ok: false, reason: 'save_failed' });
    expect(fail).toHaveBeenCalled();
    expect(channel.recovery(CHAT)).toEqual({ text: 'typed offline', theirs: null });
    gate.offline = false;
    expect(await channel.flush(CHAT)).toMatchObject({ ok: true });
    expect(draft.text).toBe('typed offline');
    expect(channel.recovery(CHAT)).toBeNull();
  });

  test('a send forgets saves not yet sent, and a later clear made from the old revision still lands on the cleared draft', async () => {
    const { draft, writes, gate, tab } = server();
    const channel = tab();
    let release = () => {};
    gate.held = new Promise<void>((resolve) => (release = resolve));
    channel.change(CHAT, 'first', fail);
    channel.flushPending();
    channel.change(CHAT, 'first, queued', fail);
    channel.flushPending();
    channel.drop(CHAT);
    release();
    await channel.flush(CHAT);
    expect(writes).toEqual(['first']);
    Object.assign(draft, { text: '', revision: draft.revision + 1 }); // the send cleared it
    channel.change(CHAT, 'next message', fail);
    expect(await channel.flush(CHAT)).toMatchObject({ ok: true });
    expect(draft.text).toBe('next message');
  });

  test("a second tab's stale text never overwrites the newer draft: it is kept to restore or discard, across a reload", async () => {
    const kept = new Map<string, string>();
    vi.stubGlobal('sessionStorage', { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value), removeItem: (key: string) => void kept.delete(key) });
    const { draft, tab } = server('shared');
    const [first, second] = [tab(), tab()];
    first.change(CHAT, 'from the first tab', fail);
    await first.flush(CHAT);
    second.change(CHAT, 'from the second', fail);
    expect(await second.flush(CHAT)).toEqual({ ok: false, reason: 'conflict' });
    second.change(CHAT, 'from the second tab', fail);
    await second.flush(CHAT);
    expect(draft.text).toBe('from the first tab');
    expect(second.recovery(CHAT)).toEqual({ text: 'from the second tab', theirs: 'from the first tab' });
    expect([...kept.values()]).toHaveLength(1);

    // discarding shows the newer draft in place of the refused text
    expect(second.discard(CHAT)).toBe('from the first tab');
    expect(second.recovery(CHAT)).toBeNull();
    expect(kept.size).toBe(0);
    expect(await second.flush(CHAT)).toMatchObject({ ok: true });

    first.change(CHAT, 'stale again', fail);
    draft.revision += 1;
    draft.text = 'newer';
    await first.flush(CHAT);
    const reloaded = tab(); // the same tab's storage, read afresh
    expect(reloaded.recovery(CHAT)).toEqual({ text: 'stale again', theirs: 'newer' });
    expect(await reloaded.flush(CHAT)).toEqual({ ok: false, reason: 'conflict' });
    await reloaded.restore(CHAT, 'stale again\nnewer');
    expect(draft.text).toBe('stale again\nnewer');
    expect(reloaded.recovery(CHAT)).toBeNull();
    expect(await reloaded.flush(CHAT)).toEqual({ ok: true, revision: draft.revision });
  });

  /** A tab whose text 'mine' was refused against the draft 'newer', saved elsewhere. */
  async function conflicted() {
    const at = server('shared');
    const channel = at.tab();
    Object.assign(at.draft, { text: 'newer', revision: 2 });
    channel.change(CHAT, 'mine', fail);
    expect(await channel.flush(CHAT)).toEqual({ ok: false, reason: 'conflict' });
    return { ...at, channel };
  }

  test('returned text added to a closed chat keeps the text whose save had failed, merged in or set aside from a newer draft', async () => {
    const { draft, gate, tab } = server('before');
    const channel = tab();
    const leaveUnsaved = async (text: string) => {
      gate.offline = true;
      channel.change(CHAT, text, fail);
      channel.leave(CHAT);
      await expect(channel.append(CHAT, (saved) => `M\n${saved}`)).rejects.toThrow('offline');
      gate.offline = false;
    };
    await leaveUnsaved('typed X');
    await channel.append(CHAT, (saved) => `M\n${saved}`);
    expect(draft.text).toBe('M\ntyped X');
    expect(channel.recovery(CHAT)).toBeNull();

    channel.observe(CHAT, draft.revision, draft.text);
    await leaveUnsaved('typed Y');
    Object.assign(draft, { text: 'newer', revision: draft.revision + 1 });
    await channel.append(CHAT, (saved) => `M\n${saved}`);
    expect(draft.text).toBe('M\nnewer');
    expect(channel.recovery(CHAT)).toEqual({ text: 'typed Y', theirs: 'M\nnewer' });
  });

  test('text that fails to save while an older recovery draft waits joins it, and leaves it again once saved', async () => {
    const { draft, gate, channel } = await conflicted();
    const revisit = () => channel.observe(CHAT, draft.revision, draft.text);
    const typeOffline = async (text: string) => {
      gate.offline = true;
      channel.change(CHAT, text, fail);
      await channel.flush(CHAT);
      gate.offline = false;
    };
    revisit();
    await typeOffline('newer plus Y');
    await typeOffline('newer plus Y, Z'); // the same box typed on, so not kept twice
    expect(channel.recovery(CHAT)).toEqual({ text: 'mine\nnewer plus Y, Z', theirs: 'newer' });
    expect(await channel.flush(CHAT)).toEqual({ ok: false, reason: 'conflict' });
    expect(draft.text).toBe('newer plus Y, Z');
    expect(channel.recovery(CHAT)).toEqual({ text: 'mine', theirs: 'newer plus Y, Z' });

    await typeOffline('lost?');
    revisit();
    expect(channel.recovery(CHAT)).toEqual({ text: 'mine\nlost?', theirs: 'newer plus Y, Z' });
    expect(await channel.flush(CHAT)).toEqual({ ok: false, reason: 'conflict' });

    // discarding what was recovered does not discard what the box still shows unsaved
    await typeOffline('in the box');
    expect(channel.discard(CHAT)).toBeNull();
    expect(await channel.flush(CHAT)).toMatchObject({ ok: true });
    expect(draft.text).toBe('in the box');
  });

  test('emptying the box against a newer draft is a conflict that offers that draft', async () => {
    const { draft, tab } = server('shared');
    const channel = tab();
    Object.assign(draft, { text: 'newer', revision: 2 });
    channel.change(CHAT, '', fail);
    expect(await channel.flush(CHAT)).toEqual({ ok: false, reason: 'conflict' });
    expect(channel.recovery(CHAT)).toEqual({ text: '', theirs: 'newer' });
    expect(channel.discard(CHAT)).toBe('newer');
    expect(await channel.flush(CHAT)).toEqual({ ok: true, revision: 2 });
  });

  test('sending the refused text ends its conflict and saves what was typed since; a failed send leaves it', async () => {
    const { draft, channel } = await conflicted();
    channel.drop(CHAT);
    expect(channel.recovery(CHAT)).toEqual({ text: 'mine', theirs: 'newer' });
    expect(await channel.flush(CHAT)).toEqual({ ok: false, reason: 'conflict' });
    channel.change(CHAT, 'next', fail);
    await channel.flush(CHAT);
    Object.assign(draft, { text: '', revision: 3 }); // the send cleared it
    await channel.sent(CHAT, 'mine');
    expect(channel.recovery(CHAT)).toBeNull();
    expect(await channel.flush(CHAT)).toEqual({ ok: true, revision: 4 });
    expect(draft.text).toBe('next');
  });

  test('a flush is refused until the box has read its draft and no returned text is on its way to it', async () => {
    const { draft, tab } = server('saved');
    const channel = tab();
    channel.leave(CHAT);
    expect(await channel.flush(CHAT)).toEqual({ ok: false, reason: 'not_ready' });
    channel.observe(CHAT, draft.revision, draft.text);
    let returning = true;
    channel.watchReturning(() => returning);
    expect(await channel.flush(CHAT)).toEqual({ ok: false, reason: 'changed' });
    returning = false;
    expect(await channel.flush(CHAT)).toEqual({ ok: true, revision: 1 });
  });
});

describe('slash-commands', () => {
  test('a command opens only at column 0 before any space or second slash; a slug after /workflow opens the playbooks, an @ there is a mention', () => {
    expect(slashTrigger('/', 1)).toEqual({ kind: 'command', query: '' });
    expect(slashTrigger('/Sta', 4)).toEqual({ kind: 'command', query: 'sta' });
    expect(slashTrigger('/home/foo', 9)).toBeNull();
    expect(slashTrigger('see /status', 11)).toBeNull();
    expect(slashTrigger('/status now', 11)).toBeNull();
    expect(slashTrigger('/workflow re', 12)).toEqual({ kind: 'playbook', query: 're', from: 10, to: 12 });
    expect(slashTrigger('/workflow @M3', 13)).toBeNull();
    expect(slashTrigger('/workflow research brief', 24)).toBeNull();

    expect(insertCommand('/wo', 'workflow')).toEqual({ text: '/workflow ', caret: 10 });
    expect(insertCommand('/st then', 'status')).toEqual({ text: '/status then', caret: 7 });
    expect(insertCommand('/ab', 'abtest')).toEqual({ text: '/abtest', caret: 7 });
    expect(insertPlaybook('/workflow re', { from: 10, to: 12 }, 'research')).toEqual({ text: '/workflow research ', caret: 19 });
  });

  test('a message reads as a command, a path or plain text, and says why a command cannot run', () => {
    expect(readSlash('Plan the release', false)).toBeNull();
    expect(readSlash('/home/me/notes.md is broken', false)).toBeNull();
    expect(readSlash('/deploy now', false)).toEqual({ ok: false, error: 'No command /deploy. Type / to see the commands.' });
    expect(readSlash('/workflow research  Design @M36 cleanly ', false)).toEqual({ ok: true, command: { name: 'workflow', slug: 'research', objective: 'Design @M36 cleanly' } });
    expect(readSlash('/workflow research', false)).toEqual({ ok: false, error: 'Add a brief for research: what should it work on?' });
    expect(readSlash('/workflow', false)).toEqual({ ok: false, error: 'Pick a playbook after /workflow.' });
    expect(readSlash('/btw why\nso slow?', true)).toEqual({ ok: true, command: { name: 'btw', question: 'why\nso slow?' } });
    expect(readSlash('/btw', false)).toEqual({ ok: false, error: 'Ask your question after /btw.' });
    expect(readSlash('/compact', true)).toEqual({ ok: false, error: 'Lead is replying — compact once it finishes' });
    expect(readSlash('/compact', false)).toEqual({ ok: true, command: { name: 'compact' } });
    // what follows /abtest is the slices @-mentioned, read from the mentions picked, so any of it is accepted
    expect(readSlash('/abtest @M48/01 @M48/02', true)).toEqual({ ok: true, command: { name: 'abtest' } });
    expect(readSlash('/status please', false)).toEqual({ ok: false, error: '/status takes nothing after it.' });
    expect(readSlash('/usage', true)).toEqual({ ok: true, command: { name: 'usage' } });
    expect(readSlash('/usage now', false)).toEqual({ ok: false, error: '/usage takes nothing after it.' });
  });

  test('the hint lights the argument being typed; the last one takes the rest, and a command without arguments has none', () => {
    const states = (text: string) => slashHint(text)?.args.map((arg) => `${arg.name}:${arg.state}`) ?? null;
    expect(states('/workflow')).toEqual(['playbook:current', 'brief:todo']);
    expect(states('/workflow resea')).toEqual(['playbook:current', 'brief:todo']);
    expect(states('/workflow research Design it')).toEqual(['playbook:done', 'brief:current']);
    expect(states('/btw why is it')).toEqual(['question:current']);
    expect(states('/status')).toBeNull();
    expect(states('/usage')).toBeNull();
    expect(states('/nope x')).toBeNull();
  });
});

describe('thread-usage', () => {
  const read: ThreadUsage = {
    asOfTurnId: 5, totalTurns: 1, totalInputTokens: 100, totalOutputTokens: 10, totalCacheReadTokens: 0, totalCacheWriteTokens: 0, totalCostUsd: 2, hasPartialTelemetry: false,
    byModel: [{ runner: 'claude', model: 'opus', turns: 1, inputTokens: 100, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 2, partialTurns: 0 }],
  };
  const turn = (turnId: number, over: Partial<TurnMeta> = {}): TurnMeta => ({
    turnId, runner: 'claude', model: 'opus', effort: null, state: 'done', startedAt: null, endedAt: null, activeMs: 0, waitMs: 0, inputTokens: 50, outputTokens: 5,
    cacheReadTokens: 7, cacheWriteTokens: 0, thoughtTokens: 0, contextUsed: null, contextSize: null, telemetryQuality: 'full', replacedKind: null, supersedesTurnId: null, ...over,
  });

  test('adds every ended turn past the read (done, failed, stopped, replaced), per provider and model, and marks partial ones approximate', () => {
    const over: Record<number, Partial<TurnMeta>> = {
      5: {}, 6: {}, 7: { runner: 'codex', model: 'gpt', telemetryQuality: null }, 8: { state: 'running' }, 9: { state: 'queued' },
      10: { state: 'failed' }, 11: { state: 'stopped' }, 12: { replacedKind: 'retried' },
    };
    const turns = new Map(Object.entries(over).map(([id, change]): [number, TurnMeta] => [Number(id), turn(Number(id), change)]));
    const merged = mergeThreadUsage(read, turns)!;
    expect(merged).toMatchObject({ asOfTurnId: 12, totalTurns: 6, totalInputTokens: 350, totalOutputTokens: 35, totalCacheReadTokens: 35, totalCostUsd: 2, hasPartialTelemetry: true });
    expect(merged.byModel.map((entry) => [entry.runner, entry.model, entry.turns, entry.partialTurns])).toEqual([['claude', 'opus', 5, 0], ['codex', 'gpt', 1, 1]]);
    expect(read.totalTurns).toBe(1);
  });

  test('says nothing until the chat has been read', () => {
    expect(mergeThreadUsage(undefined, new Map([[1, turn(1)]]))).toBeUndefined();
  });
});

describe('display-subject', () => {
  test('plainTitle drops inline Markdown syntax and keeps the words', () => {
    expect(plainTitle('I just added **relay** (`/home/relay`)')).toBe('I just added relay (/home/relay)');
    expect(plainTitle('## Fix the *flaky* test_one and snake_case_name')).toBe('Fix the flaky test_one and snake_case_name');
    expect(plainTitle('> ~~old~~ [the docs](https://x.dev/a_b) __right now__')).toBe('old the docs right now');
    expect(plainTitle('plain title')).toBe('plain title');
    expect(plainTitle('Delete the `__init__.py` file?')).toBe('Delete the __init__.py file?');
    expect(plainTitle('**Rename `*.ts` and `_a_`**')).toBe('Rename *.ts and _a_');
    expect(plainTitle('## Keep __init__.py and RELAY_INSTALL_DIR')).toBe('Keep __init__.py and RELAY_INSTALL_DIR');
    expect(displaySubject('Fix src/user_profile.ts. Then ship', '')).toBe('Fix src/user_profile.ts.');
  });

  test('terminal dots in a code span stay literal in titles and derived subjects', () => {
    const question = 'Approve `git diff main..`';
    expect(plainTitle(question)).toBe('Approve git diff main..');
    expect(displaySubject(question, '')).toBe('Approve git diff main..');
  });

  test('only removes a fully represented heading and preserves indented Markdown', () => {
    const source = '\n## **Read**  [this](url)\n\n    code';
    const title = displaySubject(source, 'Review');
    expect(title).toBe('Read this');
    expect(remainingMarkdown(source, title)).toBe('    code');
    const paragraph = 'Read this. Then check the rest.';
    expect(displaySubject(paragraph, 'Review')).toBe('Read this.');
    expect(remainingMarkdown(paragraph, 'Read this.')).toBe(paragraph);
  });

  test('shortens at a word boundary, normalizes stops and uses a clean fallback', () => {
    expect(displaySubject('One, two three', '', 8)).toBe('One…');
    expect(displaySubject('See this....', '')).toBe('See this…');
    expect(displaySubject('### ** **', '**Review**')).toBe('Review');
    expect(displaySubject('Review.... Then ship', 'Workflow')).toBe('Review…');
  });
});
