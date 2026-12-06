import * as assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Item, Turn } from '../../../src/shared/contracts/journal';
import { ExchangeView } from './Exchange';
import type { ItemActions } from './Items';
import { buildTranscript, exchangesOf, stepOf } from './model';

suite('exchangesOf question-answering attribution', () => {
  let ordinal = 0;
  const item = (kind: Item['kind'], turnId: string | null, payload: Record<string, unknown>, more: Partial<Item> = {}): Item => ({
    sessionId: 's1',
    itemId: `i${++ordinal}`,
    turnId,
    ordinal,
    revision: 1,
    kind,
    payload,
    hidden: false,
    createdAt: ordinal * 1000,
    updatedAt: ordinal * 1000,
    ...more,
  });
  const turn = (id: string, n: number, source: Turn['source'] = 'user', state: Turn['state'] = 'ended'): Turn => ({
    id,
    sessionId: 's1',
    ordinal: n,
    source,
    state,
    stopReason: null,
    createdAt: n * 1000,
    startedAt: n * 1000,
    endedAt: state === 'running' ? null : n * 1000 + 500,
    treeBefore: null,
    treeAfter: null,
  });
  const actions: ItemActions = { cwd: '/work/project', openLink: () => undefined, openFile: () => undefined, openDiff: () => undefined, answer: () => undefined };
  const stepTitle = (one: Item) => String(one.payload.title ?? '');
  const render = (exchange: ReturnType<typeof exchangesOf>[number]) => renderToStaticMarkup(createElement(ExchangeView, { exchange, actions, agent: 'Lead' }));

  setup(() => {
    ordinal = 0;
  });

  test('single card-answered question keeps its own attribution and does not leak onto the next normal message', () => {
    const turns = [turn('t1', 1), turn('t2', 2, 'system'), turn('t3', 3)];
    const items = [
      item('user_message', 't1', { text: 'Start the investigation' }),
      item('assistant_message', 't1', { text: 'Two approaches are possible.' }),
      item('question', 't1', {
        questionId: 'q1',
        questionKind: 'choice',
        title: 'Which approach do you want?',
        options: [{ id: 'A', label: 'Approach A' }, { id: 'B', label: 'Approach B' }],
        state: 'answered',
        answer: 'A',
        origin: 'runtime',
      }),
      item('user_message', 't2', { text: 'The user answered "Which approach do you want?":\n\nApproach A', source: 'system', from: 'user' }),
      item('assistant_message', 't2', { text: 'Proceeding with Approach A.' }),
      item('user_message', 't3', { text: 'Now check the test suite' }),
      item('assistant_message', 't3', { text: 'All green.' }),
    ];

    const exchanges = exchangesOf(buildTranscript(turns, items), '/work/project', stepTitle);
    assert.equal(exchanges[1].opening?.kind, 'you');
    assert.deepEqual(exchanges[1].opening?.kind === 'you' && [exchanges[1].opening.text, exchanges[1].opening.answering], ['Approach A', 'Which approach do you want?']);
    assert.match(render(exchanges[1]), /↩ Answering Lead: Which approach do you want\?/);

    assert.equal(exchanges[2].opening?.kind, 'you');
    assert.deepEqual(exchanges[2].opening?.kind === 'you' && [exchanges[2].opening.text, exchanges[2].opening.answering], ['Now check the test suite', undefined]);
    assert.doesNotMatch(render(exchanges[2]), /Answering/);
  });

  test('card-answered question with no wake message in this chat (shownOnly, consent, gate, or loose item) never leaks onto the next normal message', () => {
    const turns = [turn('t1', 1), turn('t2', 2)];
    const items = [
      item('user_message', 't1', { text: 'Build the slice' }),
      item('question', 't1', {
        questionId: 'q1',
        questionKind: 'choice',
        title: 'Keep these changes?',
        options: [{ id: 'keep', label: 'Keep' }],
        state: 'answered',
        answer: 'keep',
        shownOnly: true,
        origin: 'runtime',
      }),
      item('question', null, {
        questionId: 'q2',
        questionKind: 'choice',
        title: 'Run the check?',
        options: [{ id: 'yes', label: 'Yes' }],
        state: 'answered',
        answer: 'yes',
        consent: { key: 'check:1', label: 'Run it' },
        origin: 'runtime',
      }),
      item('user_message', 't2', { text: 'How is the roadmap looking?' }),
      item('assistant_message', 't2', { text: 'Slice 04 is next.' }),
    ];

    const exchanges = exchangesOf(buildTranscript(turns, items), '/work/project', stepTitle);
    assert.deepEqual(exchanges[1].opening?.kind === 'you' && [exchanges[1].opening.text, exchanges[1].opening.answering], ['How is the roadmap looking?', undefined]);
    assert.doesNotMatch(render(exchanges[1]), /Answering/);
  });

  test('multi-question deck keeps its deck attribution and does not leak onto the next normal message', () => {
    const turns = [turn('t1', 1), turn('t2', 2, 'system'), turn('t3', 3)];
    const items = [
      item('user_message', 't1', { text: 'Prepare the release' }),
      item('assistant_message', 't1', { text: 'I need three answers first.' }),
      item('question', 't1', { questionId: 'q1', questionKind: 'choice', title: 'Restart backend?', options: [{ id: 'Yes', label: 'Yes' }, { id: 'No', label: 'No' }], state: 'answered', answer: 'Yes', origin: 'runtime' }),
      item('question', 't1', { questionId: 'q2', questionKind: 'text', title: 'Which characters?', options: [], state: 'answered', answer: 'Tammy and Amazon', origin: 'runtime' }),
      item('question', 't1', { questionId: 'q3', questionKind: 'choice', title: 'Add regression test?', options: [{ id: 'Yes', label: 'Yes' }, { id: 'No', label: 'No' }], state: 'cancelled', skipped: true, origin: 'runtime' }),
      item('user_message', 't2', {
        text: 'The user answered your 3 questions together (2 answered, 1 skipped):\n\n1. "Restart backend?"\nAnswer: Yes',
        source: 'system',
        from: 'user',
        answers: [
          { question: 'Restart backend?', answer: 'Yes' },
          { question: 'Which characters?', answer: 'Tammy and Amazon' },
          { question: 'Add regression test?', answer: null },
        ],
      }),
      item('assistant_message', 't2', { text: 'Got all three.' }),
      item('user_message', 't3', { text: 'Unrelated follow-up message' }),
      item('assistant_message', 't3', { text: 'Sure thing.' }),
    ];

    const exchanges = exchangesOf(buildTranscript(turns, items), '/work/project', stepTitle);
    assert.deepEqual(exchanges[1].opening?.kind === 'you' && [exchanges[1].opening.answering, exchanges[1].opening.answers?.length], ['3 questions', 3]);
    assert.match(render(exchanges[1]), /↩ Answering Lead: 3 questions/);

    assert.deepEqual(exchanges[2].opening?.kind === 'you' && [exchanges[2].opening.text, exchanges[2].opening.answering], ['Unrelated follow-up message', undefined]);
    assert.doesNotMatch(render(exchanges[2]), /Answering/);
  });

  test('in-chat answer to an open question attributes only that reply and clears before the next message', () => {
    for (const settled of [{ state: 'answered', answer: 'Use 8080', options: [] }, { state: 'cancelled', options: [{ id: '8080', label: '8080' }] }]) {
      ordinal = 0;
      const turns = [turn('t1', 1), turn('t2', 2, 'mail'), turn('t3', 3), turn('t4', 4)];
      const items = [
        item('user_message', 't1', { text: 'Configure the dev server' }),
        item('question', 't1', {
          questionId: 'q1',
          questionKind: settled.options.length ? 'choice' : 'text',
          title: 'Which port should it listen on?',
          inChat: true,
          origin: 'runtime',
          ...settled,
        }),
        item('user_message', 't2', { text: '[worker_done] Helper finished checking ports', source: 'mail' }),
        item('assistant_message', 't2', { text: 'Noted.' }),
        item('user_message', 't3', { text: 'Use 8080' }),
        item('assistant_message', 't3', { text: 'Configured for port 8080.' }),
        item('user_message', 't4', { text: 'Now show git status' }),
        item('assistant_message', 't4', { text: 'Working tree is clean.' }),
      ];

      const exchanges = exchangesOf(buildTranscript(turns, items), '/work/project', stepTitle);
      assert.equal(exchanges[1].opening?.kind, 'report');
      assert.deepEqual(exchanges[2].opening?.kind === 'you' && [exchanges[2].opening.text, exchanges[2].opening.answering], ['Use 8080', 'Which port should it listen on?']);
      assert.match(render(exchanges[2]), /↩ Answering Lead: Which port should it listen on\?/);

      assert.deepEqual(exchanges[3].opening?.kind === 'you' && [exchanges[3].opening.text, exchanges[3].opening.answering], ['Now show git status', undefined]);
      assert.doesNotMatch(render(exchanges[3]), /Answering/);
    }
  });

  test('a file shown and a slice started through Relay reach the reply however the AI tool names the step, and a command is never one', () => {
    const shown = (show: Record<string, unknown>, build: Record<string, unknown>) => {
      ordinal = 0;
      const items = [
        item('user_message', 't1', { text: 'Show me the diagram' }),
        item('tool_call', 't1', { ...show, state: 'completed', rawInput: { path: 'docs/diagram.svg' } }),
        item('tool_call', 't1', { ...build, state: 'completed', rawInput: { slice: 'milestones/m1/1-a.md' } }),
        item('assistant_message', 't1', { text: 'Here it is.' }),
      ];
      const [exchange] = exchangesOf(buildTranscript([turn('t1', 1)], items), '/work/project', stepTitle);
      return [exchange.shown, exchange.built];
    };
    const found = [['docs/diagram.svg'], ['milestones/m1/1-a.md']];
    for (const title of ['relay: show_file', 'mcp__relay__show_file', 'Run mcp_relay_show_file']) {
      assert.deepEqual(shown({ title }, { title: title.replace('show_file', 'slice_build') }), found, title);
    }
    assert.deepEqual(shown({ title: 'Relay: show diagram', runnerTool: 'mcp__relay__show_file' }, { title: 'Start it', runnerTool: 'mcp__relay__slice_build' }), found, 'by tool name');
    assert.deepEqual(shown({ title: 'relay: show_file', toolKind: 'execute' }, { title: 'relay: slice_build', toolKind: 'execute' }), [[], []], 'a command');
    const command = item('tool_call', 't1', { title: 'relay status', toolKind: 'execute', state: 'completed' });
    assert.deepEqual([stepOf(command, '/work/project', stepTitle)?.kind, stepTitle(command)], ['run', 'relay status']);
  });
});
