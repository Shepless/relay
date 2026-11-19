import * as assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import type { LoopStory, NeedsYou, Work, WorkNode } from '../../../src/shared/contracts/dashboard';
import type { Item } from '../../../src/shared/contracts/journal';
import { TurnView, type ItemActions } from '../chat/Items';
import { AgentNode, LoopCard, elapsed } from '../ui';
import { NeedsYouRow, UsageCards, WorkCard } from './Cockpit';

const node = (agent: string, more: Partial<WorkNode> = {}): WorkNode => ({ sessionId: agent.toLowerCase(), agent, headline: null, state: 'idle', activity: 'Ready', since: null, reasons: [], result: null, dispatchId: null, children: [], ...more });
const actions = { openChat: () => undefined, stop: () => undefined };
const story = (more: Partial<LoopStory> = {}): LoopStory => ({ loopId: 'l1', runId: 'r1', title: 'Add the parser', state: 'running', tries: 2, maxTries: 3, lines: [{ attempt: 1, text: 'Coder built it · tests failed (2) → sent back' }, { attempt: 2, text: 'Coder is fixing' }], dispatchIds: ['d1', 'd2'], endedReason: null, reportPath: null, ...more });

suite('Cockpit and agent cards', () => {
  test('an agent row says who gave it the work, what the work is, its state as a word, and what it is doing; helpers nest under it', () => {
    const tree = node('Lead', {
      headline: 'Ship the parser',
      children: [
        node('Coder', { headline: 'Add the parser', state: 'working', activity: 'Edit src/parser.ts', since: 1_000, dispatchId: 'd1', children: [node('Scout', { headline: 'Find the grammar', state: 'done', activity: 'Finished its reply' })] }),
        node('Critic', { headline: 'Review it', state: 'waiting', activity: 'Waiting for you: Run npm test?' }),
      ],
    });
    const html = renderToStaticMarkup(<AgentNode node={tree} from={undefined} now={66_000} actions={actions} />);
    assert.match(html, /<span class="node-agent">Lead<\/span><span class="node-headline">Ship the parser<\/span><span class="pill tone-idle">Idle<\/span>/);
    assert.match(html, /<span class="node-agent">Lead → Coder<\/span><span class="node-headline">Add the parser<\/span><span class="pill tone-working">Working<\/span><span class="node-time">1m 05s<\/span>/);
    assert.match(html, /<div class="node-activity tone-working">Edit src\/parser\.ts<\/div>/);
    assert.match(html, /<span class="node-agent">Coder → Scout<\/span>.*<span class="pill tone-done">Done<\/span>/);
    assert.match(html, /<span class="pill tone-waiting">Waiting for you<\/span>/);
    // Only a working agent shows the turning mark and a timer; nothing is open until clicked
    assert.equal(html.split('relay-mark').length - 1, 1);
    assert.equal(html.includes('node-detail'), false);
    assert.deepEqual([elapsed(0, 9_000), elapsed(0, 65_000), elapsed(0, 3_700_000)], ['9s', '1m 05s', '1h 01m']);
  });

  test('an opened agent row shows why, its result, and the two things you can do: open its chat, or stop it while it works', () => {
    const working = renderToStaticMarkup(<AgentNode node={node('Coder', { state: 'working', since: 0, reasons: ['opus · high', 'attempt 2', 'can look, cannot change'], result: '**Requested → Done**\n- parser → added' })} from="Lead" now={0} actions={actions} open />);
    assert.match(working, /<span class="work-pill">opus · high<\/span><span class="work-pill">attempt 2<\/span><span class="work-pill">can look, cannot change<\/span>/);
    assert.match(working, /<strong>Requested → Done<\/strong>/);
    assert.match(working, /Open its chat<\/button><button type="button" class="btn sm danger">.*Stop<\/button>/);
    const done = renderToStaticMarkup(<AgentNode node={node('Coder', { state: 'done' })} from="Lead" now={0} actions={actions} open />);
    assert.match(done, /No result yet\./);
    assert.equal(done.includes('Stop'), false);
  });

  test('what needs you names the agent and carries its one action', () => {
    const need = (more: Partial<NeedsYou>): NeedsYou => ({ kind: 'answer', text: 'Run npm test?', agent: 'Critic', sessionId: 's', runId: null, questionId: 'q', gateId: null, options: [{ id: 'once', label: 'Allow once' }, { id: 'no', label: 'Refuse' }], ...more });
    const row = (value: NeedsYou) => renderToStaticMarkup(<NeedsYouRow need={value} onAnswer={() => undefined} onDecide={() => undefined} onContinue={() => undefined} onOpen={() => undefined} />);
    assert.match(row(need({})), /<b>Critic<\/b> needs your answer: Run npm test\?<\/span><button type="button" class="btn sm">Allow once<\/button><button type="button" class="btn sm">Refuse<\/button>/);
    assert.match(row(need({ kind: 'decision', agent: 'Lead', text: 'Ship without docs?', options: [{ id: 'yes', label: 'yes' }] })), /<b>Lead<\/b> needs your decision: Ship without docs\?/);
    const cut = row(need({ kind: 'cut_off', agent: 'Coder', text: 'Was cut off when the window closed and could not be continued.', options: [] }));
    assert.match(cut, /<b>Coder<\/b> was cut off: .*<button type="button" class="btn sm primary">Continue<\/button>/);
  });

  test('a build, check and review is one card told try by try, in plain words', () => {
    const running = renderToStaticMarkup(<LoopCard story={story()} />);
    assert.match(running, /<details class="loop tone-working" open="">/);
    assert.match(running, /Build, check and review: Add the parser<\/span><span class="pill tone-working">under way, try 2 of 3<\/span>/);
    assert.match(running, /<span class="node-round">Try 1<\/span><span>Coder built it · tests failed \(2\) → sent back<\/span>/);
    const approved = renderToStaticMarkup(<LoopCard story={story({ state: 'approved' })} />);
    assert.match(approved, /<details class="loop tone-done">.*<span class="pill tone-done">approved on try 2<\/span>/);
    assert.match(renderToStaticMarkup(<LoopCard story={story({ state: 'changes_needed', tries: 3 })} />), /changes needed after 3 tries/);
    assert.equal(/round|loop<|receipt|verdict/i.test(running.replace(/class="[^"]*"/g, '')), false);
  });

  test('a piece of work on the Dashboard is its title, its running build, check and review, and its tree', () => {
    const work: Work = { sessionId: 'lead', title: 'Ship the parser', runId: 'r1', active: true, root: node('Lead', { children: [node('Coder', { state: 'working', since: 0 })] }), loops: [story(), story({ loopId: 'l0', state: 'approved', title: 'Earlier' })], updatedAt: 0 };
    const html = renderToStaticMarkup(<WorkCard work={work} now={0} actions={actions} onOpenJob={() => undefined} />);
    assert.match(html, /<button type="button" class="work-title" title="Open the chat">Ship the parser<\/button>/);
    assert.match(html, /title="Open the job: every task, test and review"/);
    assert.equal(html.includes('Earlier'), false);
    assert.match(html, /Lead → Coder/);
  });

  test('usage is a bar per limit, grouped by AI tool, with when it starts again', () => {
    const html = renderToStaticMarkup(
      <UsageCards
        rows={[
          { runnerKind: 'claude', label: '5-hour limit', usedPercent: 91.4, resetsAt: null, updatedAt: 0 },
          { runnerKind: 'claude', label: 'Weekly limit', usedPercent: 12, resetsAt: null, updatedAt: 0 },
          { runnerKind: 'codex', label: 'Weekly limit', usedPercent: 75, resetsAt: null, updatedAt: 0 },
        ] as Parameters<typeof UsageCards>[0]['rows']}
      />,
    );
    assert.match(html, /<span class="work-title">Claude Code<\/span>.*<span class="limit-value">91% used<\/span><span class="bar full"><i style="width:91\.4%"><\/i><\/span>/);
    assert.match(html, /<span class="work-title">Codex<\/span>.*<span class="bar high">/);
  });

  test('in a chat, a helper is drawn live from the work tree, and helpers of a build, check and review are inside its one card', () => {
    let ordinal = 0;
    const notice = (payload: Record<string, unknown>): Item => ({ sessionId: 's1', itemId: `n${++ordinal}`, turnId: 't1', ordinal, revision: 1, kind: 'notice', payload, hidden: false, createdAt: 0, updatedAt: 0 });
    const coder = node('Coder', { headline: 'Add the parser', state: 'working', activity: 'Run npm test', since: 0, dispatchId: 'd2' });
    const scout = node('Scout', { headline: 'Find the grammar', state: 'done', dispatchId: 'd9' });
    const chat: ItemActions = {
      cwd: '/work',
      openLink: () => undefined,
      openFile: () => undefined,
      openDiff: () => undefined,
      answer: () => undefined,
      agent: 'Lead',
      nodes: new Map([['d2', coder], ['d9', scout]]),
      loops: new Map([['l1', story()]]),
      inLoop: new Set(['d1', 'd2']),
      openJob: () => undefined,
    };
    const block = { turn: undefined, opening: undefined, summary: undefined, edits: [], entries: [notice({ noticeKind: 'loop', loopId: 'l1' }), notice({ noticeKind: 'worker', dispatchId: 'd1' }), notice({ noticeKind: 'worker', dispatchId: 'd2' }), notice({ noticeKind: 'worker', dispatchId: 'd9' })] };
    const html = renderToStaticMarkup(<TurnView block={block as unknown as Parameters<typeof TurnView>[0]['block']} actions={chat} />);
    // The builder appears once, inside the card; the helper outside it has its own card
    assert.equal(html.split('Lead → Coder').length - 1, 1);
    assert.match(html, /<details class="loop tone-working" open="">.*Lead → Coder.*<\/details>/);
    assert.match(html, /<div class="chat-node">.*Lead → Scout.*<span class="pill tone-done">Done<\/span>/);
    assert.match(html, /Open the job/);
  });
});
