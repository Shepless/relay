import * as assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import type { LoopStory, NeedsYou, Work, WorkNode } from '../../../src/shared/contracts/dashboard';
import type { Item } from '../../../src/shared/contracts/journal';
import { TurnView, type ItemActions } from '../chat/Items';
import { AgentNode, LoopCard, elapsed } from '../ui';
import { chatTitle, titleFrom } from '../../../src/shared/title';
import type { Session } from '../../../src/shared/contracts/journal';
import { HealthCard } from './Health';
import { SetupCard, setupShown } from './Setup';
import { HistoryRow, NeedsYouRow, UsageFooter, WorkCard, pendingCount, showsChanges, stepStatus, stepsOf } from './Cockpit';
import type { Subscription } from '../../../src/shared/contracts/subscriptions';
import type { KnowledgeMap, KnowledgeTopic } from '../../../src/shared/contracts/knowledge';
import type { TopicEdit } from '../../../src/shared/contracts/knowledge';
import { KnowledgeList, ToApprove, TopicCard, UpkeepSettings, summaryLine } from './Knowledge';
import { TopicForm } from './TopicEditor';
import { SubscriptionCard, tightest } from './Subscriptions';
import type { Plan, PlanMilestone, PlanSlice } from '../../../src/shared/contracts/plan';
import { Landing, MilestoneCard, PlanNext, PlanView, RecentlyCompleted, SliceRow, completedWork, nextSlices, stepsIn, type PlanActions } from './Plan';
import { RoadmapMap } from './PlanMap';
import type { JobNode, JobView } from '../../../src/shared/contracts/jobView';
import { Inspector, JobGraph } from '../board/JobGraph';
import { fitTo, layoutGraph, layoutGroups, zoomAt } from '../graph/layout';

const node = (agent: string, more: Partial<WorkNode> = {}): WorkNode => ({ sessionId: agent.toLowerCase(), agent, headline: null, state: 'idle', activity: 'Ready', since: null, reasons: [], result: null, dispatchId: null, startedAt: null, endedAt: null, verdict: null, children: [], ...more });
const actions = { openChat: () => undefined, stop: () => undefined };
const story = (more: Partial<LoopStory> = {}): LoopStory => ({ loopId: 'l1', runId: 'r1', title: 'Add the parser', state: 'running', tries: 2, maxTries: 3, lines: [{ attempt: 1, text: 'Coder built it · tests failed (2) → sent back' }, { attempt: 2, text: 'Coder is fixing' }], dispatchIds: ['d1', 'd2'], endedReason: null, reportPath: null, startedAt: 0, endedAt: null, ...more });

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
    assert.match(html, /<span class="node-agent">Lead<\/span><span class="node-headline">Ship the parser<\/span><span class="pill tone-working">Waiting for 2 agents<\/span>/);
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
    const working = renderToStaticMarkup(<AgentNode node={node('Coder', { state: 'working', since: 0, reasons: ['opus · high', 'attempt 2', 'read only'], result: '**Requested → Done**\n- parser → added' })} from="Lead" now={0} actions={actions} open />);
    assert.match(working, /<span class="work-pill">opus · high<\/span><span class="work-pill">attempt 2<\/span><span class="work-pill">read only<\/span>/);
    assert.match(working, /<strong>Requested → Done<\/strong>/);
    assert.match(working, /Open its chat<\/button><button type="button" class="rb rb-danger rb-sm">.*Stop<\/button>/);
    const done = renderToStaticMarkup(<AgentNode node={node('Coder', { state: 'done' })} from="Lead" now={0} actions={actions} open />);
    assert.match(done, /No result yet\./);
    assert.equal(done.includes('Stop'), false);
  });

  test('what needs you names the agent and carries its one action', () => {
    const need = (more: Partial<NeedsYou>): NeedsYou => ({ kind: 'answer', text: 'Run npm test?', agent: 'Critic', sessionId: 's', chatId: 's', runId: null, questionId: 'q', gateId: null, options: [{ id: 'once', label: 'Allow once' }, { id: 'no', label: 'Refuse' }], ...more });
    const row = (value: NeedsYou) => renderToStaticMarkup(<NeedsYouRow need={value} onAnswer={() => undefined} onDecide={() => undefined} onContinue={() => undefined} onOpen={() => undefined} />);
    assert.match(row(need({})), /<b>Critic<\/b> needs your answer: Run npm test\?<\/span><button type="button" class="rb rb-secondary rb-sm">Allow once<\/button><button type="button" class="rb rb-secondary rb-sm">Refuse<\/button>/);
    assert.match(row(need({ kind: 'decision', agent: 'Lead', text: 'Ship without docs?', options: [{ id: 'yes', label: 'yes' }] })), /<b>Lead<\/b> needs your decision: Ship without docs\?/);
    const cut = row(need({ kind: 'cut_off', agent: 'Coder', text: 'Was cut off when the window closed and could not be continued.', options: [] }));
    assert.match(cut, /<b>Coder<\/b> was cut off: .*<button type="button" class="rb rb-primary rb-sm">Continue<\/button>/);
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

  test('a piece of work on the Dashboard reads as steps anyone can follow: what is happening now, a total time, then one line per step with a colour, an outcome and its time', () => {
    const designer = node('UIDesigner', { headline: 'Mock-up variations', state: 'done', dispatchId: 'd9', startedAt: 0, endedAt: 130_000 });
    const firstBuild = node('Coder', { headline: 'Build the calculator', state: 'done', dispatchId: 'd1', startedAt: 130_000, endedAt: 400_000 });
    const review = node('Reviewer', { headline: 'Review the final files', state: 'done', dispatchId: 'd7', verdict: 'changes_needed', startedAt: 500_000, endedAt: 590_000 });
    const fixer = node('Coder2', { agent: 'Coder', sessionId: 'coder2', headline: 'Fix the findings', state: 'done', dispatchId: 'd20', startedAt: 600_000, endedAt: 700_000 });
    const checker = node('Reviewer2', { agent: 'Reviewer', sessionId: 'reviewer2', headline: 'Review: Fix the findings', state: 'working', activity: 'Thinking', since: 700_000, dispatchId: 'd21', startedAt: 700_000 });
    const built = story({ loopId: 'l1', title: 'Build the calculator', state: 'approved', tries: 2, dispatchIds: ['d1'], startedAt: 130_000, endedAt: 490_000 });
    const fixing = story({ loopId: 'l2', title: 'Fix the findings', state: 'running', tries: 1, maxTries: 2, lines: [{ attempt: 1, text: 'Coder built it' }], dispatchIds: ['d20', 'd21'], startedAt: 600_000, endedAt: null });
    const work: Work = { sessionId: 'lead', title: 'Ask the designer for a calculator', runId: 'r1', active: true, stage: 'working', why: '', asks: false, startedAt: 0, endedAt: null, root: node('Lead', { activity: 'Finished its reply', children: [designer, firstBuild, review, fixer, checker] }), loops: [built, fixing], updatedAt: 0 };
    assert.deepEqual(stepsOf(work).map((part) => [part.story?.title ?? part.nodes[0].agent, stepStatus(part).tone, stepStatus(part).word]), [
      ['UIDesigner', 'done', 'Done'],
      // Approved, but it took a second try: amber, and it says so
      ['Build the calculator', 'waiting', 'Approved after 2 tries'],
      ['Reviewer', 'waiting', 'Asked for changes'],
      ['Fix the findings', 'working', 'Working'],
    ]);
    const html = renderToStaticMarkup(<WorkCard work={work} now={724_000} actions={actions} onOpenJob={() => undefined} />);
    // The chat's own words as the title, the total so far, and one sentence on what is happening now
    assert.match(html, /class="work-title" title="Open the chat">Ask the designer for a calculator<\/button>.*<span class="work-total" title="How long it has been going">.*12m 04s<\/span>/);
    assert.match(html, /<div class="work-now tone-working">.*<span>Reviewer is working\. Lead carries on when it reports back\.<\/span><\/div>/);
    // One line per step: number, who and what, how it came out, how long it took
    assert.match(html, /<details class="step tone-done"><summary><span class="step-no">1<\/span>.*<b>UIDesigner<\/b><span class="step-title">Mock-up variations<\/span><\/span><span class="pill tone-done">Done<\/span><span class="node-time" title="How long this step took">2m 10s<\/span>/);
    assert.match(html, /<details class="step tone-waiting"><summary><span class="step-no">2<\/span>.*<b>Build, check and review<\/b><span class="step-title">Build the calculator<\/span><\/span><span class="pill tone-waiting">Approved after 2 tries<\/span><span class="node-time" title="How long this step took">6m 00s<\/span>/);
    assert.match(html, /<span class="step-no">3<\/span>.*<b>Reviewer<\/b>.*<span class="pill tone-waiting">Asked for changes<\/span><span class="node-time"[^>]*>1m 30s<\/span>/);
    // The step under way says who is doing what right now, and its clock is running
    assert.match(html, /<details class="step tone-working"><summary><span class="step-no">4<\/span>.*<span class="pill tone-working">Working<\/span><span class="node-time" title="How long this step has been going">2m 04s<\/span><span class="step-now">Reviewer: Thinking<\/span><\/summary>/);
    assert.equal(html.split('class="step ').length - 1, 4);
    // How steps can come out, each as a colour and plain words
    const one = (state: WorkNode['state'], more: Partial<WorkNode> = {}) => stepStatus({ story: undefined, nodes: [node('X', { state, ...more })] });
    assert.deepEqual([one('waiting'), one('failed'), one('cut_off'), one('done', { verdict: 'approved' })].map((status) => [status.tone, status.word]), [['waiting', 'Needs you'], ['failed', 'Problem'], ['failed', 'Cut off'], ['done', 'Approved']]);
    const loop = (more: Partial<LoopStory>) => stepStatus({ story: story(more), nodes: [] });
    assert.deepEqual([loop({ state: 'approved', tries: 1 }), loop({ state: 'approved', tries: 1, endedReason: 'not_reviewed' }), loop({ state: 'changes_needed' }), loop({ state: 'running', tries: 2, maxTries: 3 })].map((status) => [status.tone, status.word]), [['done', 'Approved first time'], ['done', 'Built and tested'], ['failed', 'Changes still needed'], ['working', 'Working, try 2 of 3']]);
    // Finished work, and work that needs the user
    const done = renderToStaticMarkup(<WorkCard work={{ ...work, active: false, endedAt: 800_000, root: node('Lead', { children: [designer] }), loops: [] }} now={999_999} actions={actions} onOpenJob={() => undefined} />);
    assert.match(done, /How long it took, start to finish">.*13m 20s<\/span>.*<div class="work-now tone-done">.*Finished\. Lead is waiting for your next message\./);
    // A chat that is waiting on the user: why it is theirs, what it asks with its buttons, then Reply and Mark as done
    const need: NeedsYou = { kind: 'answer', text: 'Which design?', agent: 'Lead', sessionId: 'lead', chatId: 'lead', runId: null, questionId: 'q', gateId: null, options: [{ id: 'a', label: 'Design A' }, { id: 'b', label: 'Design B' }] };
    const turn = { needs: [need], onAnswer: () => undefined, onDecide: () => undefined, onContinue: () => undefined, onDone: () => undefined };
    const yours = renderToStaticMarkup(<WorkCard work={{ ...work, active: false, stage: 'your_turn', why: 'Lead asked you: Which design?', asks: true, endedAt: 800_000, root: node('Lead', { children: [designer] }), loops: [] }} now={0} actions={actions} onOpenJob={() => undefined} turn={turn} />);
    assert.match(yours, /<div class="work-now tone-waiting">.*<span>Lead asked you: Which design\?<\/span><\/div><div class="dz-row urgent">.*Design A<\/button><button type="button" class="rb rb-secondary rb-sm">Design B<\/button>.*<div class="turn-actions"><button type="button" class="rb rb-primary rb-sm">.*Reply<\/button><button type="button" class="rb rb-secondary rb-sm" title="Nothing more to do here\. It leaves the Dashboard and stays in History; a message to it opens it again\.">.*Mark as done<\/button><\/div>/);
    const quiet = renderToStaticMarkup(<WorkCard work={{ ...work, active: false, stage: 'your_turn', why: 'Lead finished. It is waiting for your next message.', asks: false, endedAt: 1, root: node('Lead'), loops: [] }} now={0} actions={actions} onOpenJob={() => undefined} turn={{ ...turn, needs: [] }} />);
    assert.match(quiet, /<div class="work-now tone-idle">.*Lead finished\. It is waiting for your next message\./);
    assert.equal(quiet.includes('dz-row'), false);
    const asks = renderToStaticMarkup(<WorkCard work={{ ...work, root: node('Lead', { state: 'waiting', activity: 'Waiting for you: Which port?' }), loops: [] }} now={0} actions={actions} onOpenJob={() => undefined} />);
    assert.match(asks, /<div class="work-now tone-waiting">.*Lead needs you\. Which port\?/);
  });

  test('a subscription is one line until it is opened: its name, agents at work, and the limit closest to running out', () => {
    const row = (label: string, usedPercent: number, resetsAt: number | null = null) => ({ runnerKind: 'claude', label, usedPercent, resetsAt, status: null, updatedAt: 0 });
    const sub = { name: 'Claude Code', kind: 'claude', account: { label: null, email: 'someone@example.com', plan: 'Max' }, command: 'npx @agentclientprotocol/claude-agent-acp@latest', working: 2, usageSupported: true, limits: [row('Current session', 12), row('Current week (all models)', 91.4, 86_400_000)], models: [{ id: 'opus', label: 'Opus 5.5' }], modelsState: 'read' as const, version: { kind: 'fixed' as const, current: '0.108.1', available: null, trying: null, note: null } as Subscription['version'], agents: ['Lead', 'Coder'] };
    const none = { update: () => undefined, refresh: () => undefined, readModels: () => undefined, signIn: () => undefined, edit: () => undefined, remove: () => undefined };
    assert.equal(tightest(sub.limits)?.label, 'Current week (all models)');
    const html = renderToStaticMarkup(<SubscriptionCard sub={sub} reading={false} actions={none} />);
    // Collapsed by default, with the summary line carrying the essentials
    assert.match(html, /^<details class="sub"><summary>.*<span class="sub-name">Claude Code<\/span><span class="pill tone-working">2 working<\/span>.*<span class="sub-top" title="Current week \(all models\): 91% used"><span class="bar full"><i style="width:91\.4%"><\/i><\/span><b>91%<\/b><\/span><\/summary>/);
    // Opened: every limit with when it starts again, the models, who runs on it, how it is started, and what can be done
    assert.match(html, /<span class="limit-label">Current session<\/span><span class="limit-value">12%<\/span>/);
    assert.match(html, /<span class="limit-label">Current week \(all models\) · starts again [^<]+<\/span><span class="limit-value">91%<\/span><span class="bar full" role="progressbar"/);
    assert.match(html, /<span class="tag" title="opus">Opus 5\.5<\/span>/);
    assert.match(html, /<span class="tag">Lead<\/span><span class="tag">Coder<\/span>/);
    assert.match(html, /<div class="sub-account" title="Who this AI tool says is signed in">.*someone@example\.com · Max plan<\/div>/);
    assert.match(html, /<code class="command">npx @agentclientprotocol\/claude-agent-acp@latest<\/code>/);
    assert.match(html, /Sign in<\/button>.*Edit<\/button><button type="button" class="rb rb-danger rb-sm">.*Remove<\/button>/);
    // A tool that reports nothing says so, and offers no refresh
    const quiet = renderToStaticMarkup(<SubscriptionCard sub={{ ...sub, name: 'Other', kind: 'generic', usageSupported: false, limits: [], models: [], modelsState: 'failed', version: { kind: 'own', current: null, available: null, trying: null, note: null }, agents: [], working: 0 }} reading={false} actions={none} />);
    // Its models could not be read: said, with what to do about it
    assert.match(quiet, /It could not be asked what models it offers\. It may need signing in/);
    assert.match(renderToStaticMarkup(<SubscriptionCard sub={{ ...sub, models: [], modelsState: 'reading' }} reading={false} actions={none} />), /Asking it what models it offers…/);
    assert.match(quiet, /<span class="hint">usage not reported<\/span>/);
    assert.match(quiet, /Other does not tell Relay how much is used\./);
    assert.equal(quiet.includes('Read usage again'), false);
  });

  test('a subscription\'s version is said plainly, with the one thing to do about it', () => {
    const base = { name: 'Claude Code', kind: 'claude', account: null, command: 'npx x', working: 0, usageSupported: true, limits: [], models: [], modelsState: 'read' as const, agents: [] };
    const none = { update: () => undefined, refresh: () => undefined, readModels: () => undefined, signIn: () => undefined, edit: () => undefined, remove: () => undefined };
    const draw = (version: Partial<Subscription['version']>) => renderToStaticMarkup(<SubscriptionCard sub={{ ...base, version: { kind: 'fixed', current: '0.108.1', available: null, trying: null, note: null, ...version } }} reading={false} actions={none} />);
    // Up to date: nothing to do, and no badge on the closed card
    const current = draw({});
    assert.match(current, /<div class="version-line good">.*Version <b>0\.108\.1<\/b>\. Up to date\. It stays on this version until you choose to update\./);
    assert.equal(/Update available|Update to/.test(current), false);
    // A newer tested version: a badge on the closed card, and one button
    const newer = draw({ available: '0.109.0' });
    assert.match(newer, /<summary>.*<span class="pill tone-waiting">Update available<\/span>/);
    assert.match(newer, /You are on <b>0\.108\.1<\/b>\. Version <b>0\.109\.0<\/b> is available\..*<button type="button" class="rb rb-primary rb-sm">.*Update to 0\.109\.0<\/button>.*only switches if it starts/);
    // While it is tried, nothing else is offered
    const trying = draw({ available: '0.109.0', trying: '0.109.0', note: { text: 'old', bad: false, undo: null } });
    assert.match(trying, /<span class="pill tone-working">Updating…<\/span>.*Trying 0\.109\.0….*keeps working on its current version meanwhile/);
    assert.equal(/Update to|old/.test(trying), false);
    // What the update did, and a way back when it worked
    assert.match(draw({ current: '0.109.0', note: { text: 'Claude Code is now on 0.109.0. It was tried first and it started.', bad: false, undo: '0.108.1' } }), /<div class="version-note" role="status">.*now on 0\.109\.0.*<button type="button" class="rb rb-link">Go back to 0\.108\.1<\/button>/);
    assert.match(draw({ available: '0.109.0', note: { text: '0.109.0 did not start, so Claude Code stays on 0.108.1. Nothing was changed.', bad: true, undo: null } }), /<div class="version-note bad" role="status">.*Nothing was changed\./);
    // Taking every release: the risk is said, and the safe choice is one button
    const floating = draw({ kind: 'newest', current: null, available: '0.108.1' });
    assert.match(floating, /<div class="version-line warn">.*Always the newest version.*stops working until it is fixed.*Stay on 0\.108\.1, the tested version<\/button>/);
    assert.equal(floating.includes('Update available'), false);
    assert.match(draw({ kind: 'own', current: null }), /Claude Code looks after its own updates\. There is nothing to do here\./);
  });

  test('the Knowledge tab is the map of what agents know: what needs a look comes first, and each topic says what it covers, whose it is and how much it is used', () => {
    const topic = (name: string, more: Partial<KnowledgeTopic> = {}): KnowledgeTopic => ({ name, title: name, description: null, scope: 'project', everyone: false, dir: `/k/${name}`, files: 2, tokens: 1500, covers: [], owners: [], verified: null, toCheck: [], given: 0, saved: 0, tokensGiven: 0, lastGivenAt: null, upkeep: { state: 'none', kind: null, why: '', since: null, sessionId: null }, ...more });
    const none = { openChat: () => undefined, refresh: () => undefined, open: () => undefined, everyone: () => undefined };
    const ingest = topic('Ingest', { description: 'How files are read in', covers: ['src/ingest'], owners: ['Coder'], verified: '2026-10-01', toCheck: [{ kind: 'missing-ref', text: 'overview.md points to src/old.ts, which no longer exists.', file: 'overview.md' }], given: 3, saved: 2, tokensGiven: 12400 });
    const card = renderToStaticMarkup(<TopicCard topic={ingest} actions={none} />);
    assert.match(card, /^<details class="sub topic needs"><summary>.*<span class="sub-name" title="How files are read in">Ingest<\/span>.*<span class="pill tone-waiting">1 to check<\/span><\/summary>/);
    assert.match(card, /overview\.md points to src\/old\.ts, which no longer exists\./);
    assert.match(card, /2 files, about 1\.5k tokens in full\. Last confirmed correct on 2026-10-01\./);
    assert.match(card, /<span class="tag" title="A task that names a file under this path starts with this topic">src\/ingest<\/span>/);
    assert.match(card, /<span class="tag">Coder<\/span>/);
    assert.match(card, /Given to agents 3 times \(about 12k tokens\), and left out 2 times because the agent already had it\./);
    const basics = renderToStaticMarkup(<TopicCard topic={topic('Basics', { everyone: true, scope: 'shared' })} actions={none} />);
    assert.match(basics, /<span class="work-pill" title="Its essentials are given to every agent">everyone<\/span><span class="work-pill" title="Shared by all your projects">shared<\/span>.*<span class="pill tone-done">Up to date<\/span>/);
    assert.match(basics, /It names no part of the project, so it is only given when a task or an agent names it\./);
    assert.match(basics, /Every agent gets its essentials\..*Not given to any agent yet\..*Not for everyone<\/button>/);
    // Upkeep that is waiting or under way shows on the closed card; either kind can be started by hand
    const waiting = renderToStaticMarkup(<TopicCard topic={topic('Old', { upkeep: { state: 'waiting', kind: 'deep', why: 'it is past its review date', since: null, sessionId: null } })} actions={none} />);
    assert.match(waiting, /<span class="pill tone-idle" title="it is past its review date">Waiting for deep research<\/span>/);
    assert.match(waiting, /Waiting for deep research, because it is past its review date\. Relay starts it by itself when no agent is busy, within its daily limit; or start it now below\./);
    assert.match(waiting, /Quick check<\/button><button type="button" class="rb rb-secondary rb-sm" title="An agent reads the code this topic covers and rewrites the topic properly, on a strong model\. Takes longer and uses more of your allowance\.">.*Research in depth<\/button>/);
    const running = renderToStaticMarkup(<TopicCard topic={topic('Busy', { upkeep: { state: 'running', kind: 'quick', why: '', since: 1000, sessionId: 's9' } })} actions={none} />);
    assert.match(running, /<span class="pill tone-working" title="An agent is confirming what was flagged">.*Being checked<\/span>/);
    // With the clock running: how long it has been going, on the row and inside, and a way to its chat
    const timed = renderToStaticMarkup(<TopicCard topic={topic('Busy', { upkeep: { state: 'running', kind: 'deep', why: '', since: 1000, sessionId: 's9' } })} actions={none} now={76_000} />);
    assert.match(timed, /Being researched · 1m 15s<\/span>/);
    assert.match(timed, /<div class="upkeep-now">.*An agent is researching this topic and rewriting it\. Started 1m 15s ago\. Its edits are yours to keep or undo when it finishes\.<\/span><button type="button" class="rb rb-link">Open its chat<\/button>/);
    // While Relay's own check runs, each row says so
    assert.match(renderToStaticMarkup(<TopicCard topic={topic('Zed')} actions={none} checking />), /<span class="pill tone-working" title="Relay is looking for files this topic points to that are gone or changed\. No AI is used\.">.*Checking<\/span>/);
    // The summary reads right for one topic or many
    assert.deepEqual([summaryLine(1, 0), summaryLine(1, 1), summaryLine(2, 0), summaryLine(2, 2), summaryLine(3, 0), summaryLine(3, 1), summaryLine(3, 2), summaryLine(3, 3)], [
      'Your topic is up to date.',
      'Your topic needs a look.',
      'Both topics are up to date.',
      'Both topics need a look.',
      'All 3 topics are up to date.',
      '1 of 3 topics needs a look.',
      '2 of 3 topics need a look.',
      'All 3 topics need a look.',
    ]);
    assert.equal(running.split('disabled=""').length - 1, 2);
    // A topic shared by all projects is not this project's to rewrite
    assert.equal(basics.includes('Research in depth'), false);
    const how = renderToStaticMarkup(<UpkeepSettings map={{ topics: [], checkedAt: 0, checking: false, hasProject: true, mode: 'ask', runsOn: { quick: 'Antigravity · gemini-4-hydrogen · low', deep: 'Antigravity · gemini-4-carbon · high' } }} onChange={() => undefined} />);
    assert.match(how, /Relay asks before an agent updates a topic\..*Quick checks run on Antigravity · gemini-4-hydrogen · low\. Deep research runs on Antigravity · gemini-4-carbon · high\..*Change<\/button>/);
    const map: KnowledgeMap = { topics: [topic('Zed'), ingest, topic('Basics')], checkedAt: 0, checking: false, hasProject: true, mode: 'automatic', runsOn: { quick: '', deep: '' } };
    const list = renderToStaticMarkup(<KnowledgeList map={map} filter="" actions={none} />);
    assert.match(list, /1 of 3 topics needs a look\..*Not checked yet\./);
    assert.deepEqual([...list.matchAll(/<span class="sub-name"[^>]*>([^<]+)</g)].map((match) => match[1]), ['Ingest', 'Basics', 'Zed']);
    assert.deepEqual([...renderToStaticMarkup(<KnowledgeList map={map} filter="coder" actions={none} />).matchAll(/<span class="sub-name"[^>]*>([^<]+)</g)].map((match) => match[1]), ['Ingest']);
    assert.match(renderToStaticMarkup(<KnowledgeList map={{ ...map, topics: [topic('A'), topic('B')] }} filter="" actions={none} />), /Both topics are up to date\./);
    assert.match(renderToStaticMarkup(<KnowledgeList map={{ ...map, topics: [] }} filter="" actions={none} />), /No knowledge yet.*what your agents should know about this project without being told each time/);
  });

  test('a topic\'s page says what it is, when agents get it, how it is kept right, and lists its files to open', () => {
    const topic: TopicEdit = { name: 'payments', scope: 'project', settings: { title: 'Payments', description: 'How cards are taken', covers: ['src/pay'], everyone: false, reviewEvery: '90d', minEffort: '', reviewers: ['Security', 'Gone'] }, files: [{ rel: 'overview.md', heading: 'How it works', tokens: 1500 }], owners: ['Coder'], agents: ['Coder', 'Security'], upkeep: { state: 'none', kind: null, why: '', since: null, sessionId: null } };
    const none = () => undefined;
    const html = renderToStaticMarkup(<TopicForm topic={topic} settings={topic.settings} onChange={none} onOpenFile={none} onAddFile={none} onOpenAgent={none} />);
    assert.match(html, /<span class="field-label">Name<\/span><input type="text" value="Payments"\/>/);
    assert.match(html, /<input type="text" aria-label="Path 1" placeholder="src\/payments" value="src\/pay"\/>.*Add a path<\/button>/);
    assert.match(html, /An agent whose task names a file under one of these starts with this topic\./);
    assert.match(html, /<button type="button" class="tag link-tag" title="Open Coder">Coder<\/button>/);
    assert.match(html, /<option value="90d" selected="">Every 90 days<\/option>/);
    // Reviewers are ticked from the team; one that is gone can still be unticked
    assert.match(html, /<input type="checkbox"\/>Coder<\/label><label class="check"><input type="checkbox" checked=""\/>Security<\/label><label class="check"><input type="checkbox" checked=""\/>Gone \(not found\)<\/label>/);
    assert.match(html, /<button type="button" class="topic-file" title="Open this file">.*<span class="file-ref">overview\.md<\/span><span class="topic-file-heading">How it works<\/span><span class="node-time">about 1\.5k tokens<\/span><\/button>.*Add a file<\/button>/);
    assert.match(renderToStaticMarkup(<TopicForm topic={{ ...topic, files: [], owners: [] }} settings={{ ...topic.settings, covers: [] }} onChange={none} onOpenFile={none} onAddFile={none} onOpenAgent={none} />), /No files yet\./);
  });

  test('what agents suggest for the project\'s knowledge waits for a yes or no', () => {
    const html = renderToStaticMarkup(
      <ToApprove
        proposals={[
          { id: 'p1', kind: 'note', agent: 'Coder', sessionId: 's', topic: 'ingest', title: null, text: 'Files over 2 MB are skipped on purpose.', why: 'It looked like a bug twice.', createdAt: 0 },
          { id: 'p2', kind: 'topic', agent: 'Lead', sessionId: null, topic: null, title: 'Payments', text: 'How card payments are taken and refunded', why: null, createdAt: 1 },
        ]}
        onResolve={() => undefined}
      />,
    );
    assert.match(html, /<h2>To approve <span class="count">2<\/span><\/h2>/);
    assert.match(html, /<b>Coder<\/b> suggests a note for <b>ingest<\/b>.*<div class="proposal-text">Files over 2 MB are skipped on purpose\.<\/div><div class="hint">Why: It looked like a bug twice\.<\/div>.*title="Adds it to the topic&#x27;s notes">.*Accept<\/button><button type="button" class="rb rb-secondary rb-sm" title="Nothing is written">.*Reject<\/button>/);
    assert.match(html, /<b>Lead<\/b> suggests a new topic, <b>Payments<\/b>.*How card payments are taken and refunded.*title="Creates the topic, ready to be written"/);
    assert.equal(renderToStaticMarkup(<ToApprove proposals={[]} onResolve={() => undefined} />), '');
  });

  test('the Dashboard\'s footer shows the limit closest to running out for each AI tool', () => {
    const row = (runnerKind: string, label: string, usedPercent: number) => ({ runnerKind, label, usedPercent, resetsAt: null, status: null, updatedAt: 0 });
    const html = renderToStaticMarkup(<UsageFooter usage={[row('claude', 'Session', 12), row('claude', 'Week', 93), row('codex', 'Week', 75)]} onOpen={() => undefined} />);
    assert.match(html, /^<footer class="ck-footer" aria-label="Usage"><button type="button" class="q-chip hot" title="Claude Code: Week, 93% used\. Open Subscriptions\."><span>Claude Code<\/span>.*<b>93%<\/b><\/button><button type="button" class="q-chip warm"[^>]*><span>Codex<\/span>/);
    assert.match(renderToStaticMarkup(<UsageFooter usage={[]} onOpen={() => undefined} />), /Usage has not been read yet/);
  });

  test('a chat is listed by its title: the name the user gave it, else what was first asked; a helper by its agent', () => {
    assert.deepEqual([chatTitle({ runner: null }), chatTitle({ runner: { autoTitle: 'Add a parser' } }), chatTitle({ runner: { autoTitle: 'Add a parser', title: ' Parser work ' } }), chatTitle({ runner: { autoTitle: 'Add a parser', title: '' } })], [undefined, 'Add a parser', 'Parser work', 'Add a parser']);
    assert.deepEqual([titleFrom('\n  Add a parser \nwith tests'), titleFrom('x'.repeat(100)).length, titleFrom('  \n')], ['Add a parser', 80, '']);
    const chat = (more: Partial<Session>): Session => ({ id: 's', agentName: 'Lead', runnerKind: 'claude', runnerSessionId: null, worktreeId: null, parentSessionId: null, dispatchId: null, state: 'working', cwd: null, runner: null, baseTree: null, createdAt: 0, updatedAt: 0, doneAt: null, ...more });
    const draw = (session: Session, helper = false) => renderToStaticMarkup(<HistoryRow session={session} helper={helper} onOpen={() => undefined} onTitle={() => undefined} />);
    const named = draw(chat({ runner: { autoTitle: 'Add a parser', title: 'Parser work' } }));
    assert.match(named, /<span class="chat-title" title="Parser work">Parser work<\/span><span role="button" tabindex="0" class="rb-icon rb-icon-plain rb-sm title-pencil" title="Name this chat"/);
    assert.match(named, /<span class="hist-who" title="Lead">Lead<\/span><span class="pill tone-working">Working<\/span>/);
    assert.match(draw(chat({})), /<span class="chat-title unnamed" title="Untitled chat">Untitled chat<\/span>/);
    const helper = draw(chat({ agentName: 'Coder', parentSessionId: 'lead', state: 'stopped' }), true);
    assert.match(helper, /class="hist-row helper".*<span class="node-agent">Coder<\/span>.*Closed/);
    assert.equal(helper.includes('title-pencil'), false);
    // A chat with helpers is one line with a way to open it: closed to begin with, and it says how many helped
    const withHelpers = (expanded: boolean) => renderToStaticMarkup(<HistoryRow session={chat({})} helper={false} helpers={3} expanded={expanded} onToggle={() => undefined} onOpen={() => undefined} onTitle={() => undefined} />);
    assert.match(withHelpers(false), /<button type="button" class="rb-icon rb-icon-plain rb-sm hist-toggle"[^>]*aria-label="Show the 3 agent chats that helped"[^>]*aria-expanded="false"[^>]*><span class="codicon codicon-chevron-right"/);
    assert.match(withHelpers(false), /<span class="hist-who" title="Lead, with 3 agent chats that helped">Lead \+3<\/span>/);
    assert.match(withHelpers(true), /aria-label="Hide the agents that helped"[^>]*aria-expanded="true"[^>]*><span class="codicon codicon-chevron-down"/);
    assert.equal(draw(chat({})).includes('<button type="button" class="rb-icon rb-icon-plain rb-sm hist-toggle"'), false);
    // An open chat says so; one marked done says so and can be reopened
    assert.match(draw(chat({ state: 'idle' })), /<span class="pill tone-idle">Open<\/span>/);
    const finished = renderToStaticMarkup(<HistoryRow session={chat({ state: 'stopped', doneAt: 5 })} helper={false} onOpen={() => undefined} onTitle={() => undefined} onReopen={() => undefined} />);
    assert.match(finished, /<span class="pill tone-done">Done<\/span><button type="button" class="rb rb-link" title="Put this chat back on the Dashboard">Reopen<\/button>/);
    // Only a chat the user started can be deleted from the list, and only when the list offers it
    const offered = (session: Session, isHelper: boolean) => renderToStaticMarkup(<HistoryRow session={session} helper={isHelper} onOpen={() => undefined} onTitle={() => undefined} onDelete={() => undefined} />).includes('Delete this chat');
    assert.deepEqual([offered(chat({}), false), offered(chat({ parentSessionId: 'lead' }), true), named.includes('Delete this chat')], [true, false, false]);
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
    // The build's first try, which did not pass, is one red line; the try under way has its own small heading
    assert.match(html, /<div class="tl-row ev tone-failed loop-try"><span class="tl-mark st-failed" aria-hidden="true"><\/span><span class="ev-who">Try 1<\/span><span class="ev-what">Coder built it · tests failed \(2\) → sent back<\/span><\/div><div class="tl-sep"><span>Add the parser · try 2 of 3<\/span><span class="tl-sep-note">Coder is fixing<\/span><\/div>/);
    // The builder appears once, as one line that opens; the helper outside the build has a line of its own
    assert.equal(html.split('Lead → Coder').length - 1, 1);
    assert.match(html, /<details class="tl-row ev handover-line tone-working"><summary><span class="tl-mark st-working" aria-hidden="true"><\/span><span class="ev-who">Lead → Coder<\/span><span class="ev-what">Add the parser<\/span><span class="pill tone-working">Working<\/span>.*Right now: Run npm test/);
    assert.match(html, /<details class="tl-row ev handover-line tone-done"><summary><span class="tl-mark st-done" aria-hidden="true"><\/span><span class="ev-who">Lead → Scout<\/span><span class="ev-what">Find the grammar<\/span><span class="pill tone-done">Done<\/span>/);
    // While it runs there is no closing line; once approved, one line says so, with the report and the job
    assert.equal(html.includes('loop-end'), false);
    const ended = renderToStaticMarkup(<TurnView block={block as unknown as Parameters<typeof TurnView>[0]['block']} actions={{ ...chat, loops: new Map([['l1', story({ state: 'approved', reportPath: '/r.md', endedAt: 5 })]]) }} />);
    assert.match(ended, /<div class="tl-row ev tone-done loop-end"><span class="tl-mark st-done" aria-hidden="true"><\/span><span class="ev-who">Approved<\/span><span class="ev-what">on try 2<\/span><button type="button" class="rb rb-link">Report<\/button><button type="button" class="rb rb-link">Open the job<\/button><\/div>/);
  });
  const planActions: PlanActions = { build: () => undefined, review: () => undefined, agree: () => undefined, tick: () => undefined, open: () => undefined, openChat: () => undefined, planMilestone: () => undefined, planRoadmap: () => undefined, cancel: () => undefined };
  const slice = (more: Partial<PlanSlice> = {}): PlanSlice => ({ specPath: '.relay/milestones/m1/01-parser.md', specFile: '01-parser.md', title: 'Add the parser', hasSpec: true, step: 1, needs: [], unlocks: [], status: 'agreed', checked: false, blockedOn: [], acceptance: { total: 3, met: null }, report: null, noTests: false, landing: null, runId: null, sessionId: null, ...more });
  const milestone = (more: Partial<PlanMilestone> = {}): PlanMilestone => ({ id: 'm1', title: 'First release', status: 'In progress', tone: 'working', hint: 'Some slices are done. Build the next one.', summary: [], roadmapPath: '.relay/milestones/m1/roadmap.md', total: 2, done: 1, canPlan: false, next: null, ready: [], serial: false, planning: null, slices: [slice({ status: 'shipped', title: 'Set up' }), slice()], ...more });
  const plan = (more: Partial<Plan> = {}): Plan => ({ title: 'Parser project', hasRoadmap: true, hasProject: true, planning: null, parallel: true, limit: 3, check: 'npm test', news: [], recent: [], milestones: [milestone()], total: 2, done: 1, problems: [], ...more });

  test('a slice says where it stands in plain words and offers the one next thing to do', () => {
    const row = (value: PlanSlice, asking?: 'draft' | 'drifted') => renderToStaticMarkup(<SliceRow slice={value} asking={asking} actions={planActions} />);
    assert.match(row(slice()), /Add the parser<\/button><span class="pill tone-waiting"[^>]*> Ready to build<\/span><button type="button" class="rb rb-secondary rb-sm"[^>]*>.*Build<\/button>/);
    // A spec that is not agreed can be agreed there and then, without building it
    assert.match(row(slice({ status: 'draft' })), /Not agreed<\/span><button type="button" class="rb rb-secondary rb-sm"[^>]*>.*Agree<\/button><button[^>]*>.*Build<\/button>/);
    assert.match(row(slice({ status: 'drifted' })), /Changed since agreed.*Agree<\/button>/);
    assert.equal(row(slice()).includes('Agree</button>'), false);
    const building = row(slice({ status: 'building', sessionId: 's1' }));
    assert.match(building, /relay-mark.*Being built<\/span>.*Open its chat/);
    assert.equal(building.includes('Build</button>'), false);
    const done = row(slice({ status: 'verified', acceptance: { total: 3, met: 3 }, report: { path: '.relay/reports/r.md', date: '2026-11-19', verdict: 'approved', tries: 2 } }));
    assert.match(done, /3 of 3 checks met.*Built and checked.*title="Job report from 2026-11-19: approved, 2 tries".*Report<\/button>/);
    assert.equal(done.includes('Build</button>'), false);
    // A project with no tests says so on a finished slice
    assert.deepEqual([done.includes('no test run'), row(slice({ status: 'verified', noTests: true })).includes('<span class="work-pill" title="No test run was recorded'), row(slice({ noTests: true })).includes('no test run')], [false, true, false]);
    assert.match(row(slice({ acceptance: { total: 1, met: null }, blockedOn: ['Set up', 'Add the lexer'] })), /<div class="plan-slice locked">.*<input type="checkbox"[^>]*disabled=""\/><span class="plan-lock" title="Locked until 2 slices are done: Set up, Add the lexer\.">.*codicon-lock/);
  });

  test('a spec that is not agreed is not built without a yes: agree it, have it reviewed, read it, or cancel', () => {
    const asked = renderToStaticMarkup(<SliceRow slice={slice({ status: 'draft' })} asking="draft" actions={planActions} />);
    assert.match(asked, /This spec has not been agreed yet\..*Agree and build<\/button>.*Have it reviewed first<\/button>.*Agree only<\/button>.*Read the spec<\/button>.*Cancel<\/button>/);
    assert.match(renderToStaticMarkup(<SliceRow slice={slice({ status: 'drifted' })} asking="drifted" actions={planActions} />), /This spec was changed after it was agreed\./);
    assert.equal(renderToStaticMarkup(<SliceRow slice={slice({ status: 'draft' })} actions={planActions} />).includes('Agree and build'), false);
  });

  test('a milestone shows how far along it is; one with no slices can be planned; a project with no plan is offered one', () => {
    const card = renderToStaticMarkup(<MilestoneCard milestone={milestone()} actions={planActions} />);
    assert.match(card, /<details class="sub plan-milestone">.*First release.*width:50%.*1 of 2 done.*In progress/);
    const finished = renderToStaticMarkup(<MilestoneCard milestone={milestone({ done: 2, status: 'Done', tone: 'done' })} actions={planActions} />);
    assert.match(finished, /<details class="sub plan-milestone">.*<span class="pill tone-done"[^>]*> Done<\/span>/);
    const empty = renderToStaticMarkup(<MilestoneCard milestone={milestone({ slices: [], total: 0, done: 0, canPlan: true, status: 'Needs planning', tone: 'waiting', hint: 'It has not been broken into slices yet. Plan it to get slices that can be built.' })} actions={planActions} />);
    assert.match(empty, /<details class="sub plan-milestone">.*Needs planning.*has not been broken into slices yet.*Plan this milestone/);
    const view = renderToStaticMarkup(<PlanView plan={plan({ problems: ['m2: no roadmap.md'] })} actions={planActions} />);
    assert.match(view, /<b>Parser project<\/b>.*1 of 2 slices done.*One thing in the plan files could not be read:.*m2: no roadmap\.md/);
    const none = renderToStaticMarkup(<PlanView plan={plan({ hasRoadmap: false, milestones: [] })} actions={planActions} />);
    assert.match(none, /No plan yet.*Plan a roadmap with Lead/);
    assert.match(renderToStaticMarkup(<PlanView plan={plan({ hasRoadmap: false, milestones: [], planning: 's1' })} actions={planActions} />), /Your plan is being written.*Open its chat/);
    assert.match(renderToStaticMarkup(<PlanView plan={plan({ problems: ['a', 'b', 'c', 'd', 'e', 'f', 'g'] })} actions={planActions} />), /7 things in the plan files could not be read:.*<li>e<\/li><li>and 2 more<\/li>/);
  });

  test('a milestone with slices that need others is shown as steps, with one button to build what is next', () => {
    const a = slice({ specPath: 'a.md', title: 'Parser', status: 'verified', unlocks: ['c.md'] });
    const b = slice({ specPath: 'b.md', title: 'Window', unlocks: ['c.md'] });
    const c = slice({ specPath: 'c.md', title: 'Graph screen', step: 2, needs: ['a.md', 'b.md'], blockedOn: ['Window'], unlocks: ['d.md'] });
    const d = slice({ specPath: 'd.md', title: 'Trace', step: 3, needs: ['c.md'], blockedOn: ['Graph screen'] });
    const stepped = milestone({ slices: [a, b, c, d], total: 4, done: 1, next: 'b.md' });
    assert.deepEqual(stepsIn(stepped.slices).map((step) => [step.n, step.slices.length, step.done, step.open]), [[1, 2, false, true], [2, 1, false, false], [3, 1, false, false]]);
    const card = renderToStaticMarkup(<MilestoneCard milestone={stepped} actions={planActions} />);
    assert.match(card, /<span>Step 1<\/span><\/div>.*<span>Step 2<\/span><\/div>.*<span>Step 3<\/span><\/div>/);
    // Kept short: no sentence per step, no chips, no second button for the same slice, and closed until opened
    assert.deepEqual(['Build next', 'Nothing needed first', 'After step', 'Needs 1', 'Unlocks 1', 'Point at a slice', 'Show map', ' open=""'].filter((text) => card.includes(text)), []);
    // Only the next slice's own button is the strong one
    assert.equal(card.split('class="rb rb-primary rb-sm"').length - 1, 1);
    assert.equal(card.split('Build</button>').length - 1, 1);
    // Pointing at a slice lights up what it needs and what it unlocks, and dims the rest
    const pointed = renderToStaticMarkup(<MilestoneCard milestone={stepped} actions={planActions} focused="c.md" />);
    assert.match(pointed, /plan-slice finished link-needed.*plan-slice link-needed.*plan-slice locked link-this.*plan-slice locked link-unlocked/);
    // Pointing adds nothing inside a row (a row that grew under the pointer would flicker)
    const rows = (html: string) => html.slice(html.indexOf('plan-step')).replace(/ link-(this|needed|unlocked|other)/g, '');
    assert.equal(rows(pointed), rows(card));
    assert.equal(renderToStaticMarkup(<MilestoneCard milestone={stepped} actions={planActions} focused="a.md" />).split('link-other').length - 1, 2);
    // Slices that need nothing of each other are a plain list, with no step headings
    assert.equal(renderToStaticMarkup(<MilestoneCard milestone={milestone()} actions={planActions} />).includes('Step 1'), false);
    // A slice that waits on another is locked: faded, with a lock, and nothing on it can be pressed
    const locked = renderToStaticMarkup(<SliceRow slice={c} actions={planActions} />);
    assert.match(locked, /<div class="plan-slice locked">.*disabled=""\/><span class="plan-lock" title="Locked until &quot;Window&quot; is done\.">/);
    assert.equal(locked.includes('Build</button>'), false);
    assert.equal(renderToStaticMarkup(<SliceRow slice={slice({ blockedOn: ['Window'], status: 'building', sessionId: 's1' })} actions={planActions} />).includes('plan-slice locked'), false);
  });

  test('a milestone being planned says so; a slice listed before its spec is written cannot be built yet', () => {
    const unwritten = slice({ hasSpec: false, status: 'draft', specFile: '04-shell.md', acceptance: { total: 0, met: null } });
    const card = renderToStaticMarkup(<MilestoneCard milestone={milestone({ status: 'Being planned', tone: 'working', planning: 's1', slices: [slice({ status: 'draft' }), unwritten] })} actions={planActions} />);
    assert.match(card, /relay-mark.*Being planned.*still being planned\..*Open its chat/);
    assert.match(card, /Not agreed.*Build<\/button>.*Spec being written/);
    const row = renderToStaticMarkup(<SliceRow slice={unwritten} actions={planActions} />);
    assert.match(row, /<span class="plan-slice-title">Add the parser<\/span><span class="pill tone-idle"[^>]*>No spec yet<\/span>/);
    assert.equal(row.includes('Build</button>'), false);
  });
  const jobNode = (id: string, more: Partial<JobNode> = {}): JobNode => ({ id, kind: 'agent', agent: 'Coder', title: 'Add the parser', role: 'build', state: 'done', word: 'Built', tone: 'done', attempt: 1, loopId: 'l1', sessionId: `s-${id}`, startedAt: 0, endedAt: 65_000, activity: '', detail: { task: 'Write **a.txt**', why: ['opus · high'], knowledge: [], tools: [], files: [], result: null, tests: null, problem: null }, ...more });
  const job = (): JobView => ({
    runId: 'r1',
    title: 'Ship the parser',
    nodes: [
      jobNode('lead', { kind: 'lead', role: 'lead', agent: 'Lead', title: 'Ship the parser', word: 'In charge', tone: 'working', state: 'working', endedAt: null, loopId: null }),
      jobNode('b1'),
      jobNode('c1', { kind: 'tests', role: 'check', agent: 'Tests', title: 'npm test', word: 'Failed (2)', tone: 'failed', state: 'failed', sessionId: null, detail: { task: 'Runs the project\'s tests: npm test', why: [], knowledge: [], tools: [], files: [], result: null, tests: { command: 'npm test', passed: 3, failed: 2 }, problem: null } }),
      jobNode('b2', { word: 'Fixing', tone: 'working', state: 'working', attempt: 2, endedAt: null, activity: 'Edit src/parser.ts', detail: { task: 'Fix the failing check', why: ['opus · high', 'read only'], knowledge: [{ name: 'ingest', reason: 'covers src/parser.ts' }], tools: [{ name: 'Read files', count: 4 }, { name: 'Edited files', count: 2 }], files: ['src/parser.ts'], result: 'Fixed the **empty input** case', tests: null, problem: null } }),
    ],
    edges: [{ from: 'lead', to: 'b1', kind: 'gave' }, { from: 'b1', to: 'c1', kind: 'then' }, { from: 'c1', to: 'b2', kind: 'back' }],
    timeline: [{ at: 0, text: 'Lead gave "Add the parser" to Coder', nodeId: 'b1', tone: 'working' }, { at: 70_000, text: 'Tests failed: 2 failing', nodeId: 'c1', tone: 'failed' }, { at: 90_000, text: '"Add the parser" was approved', nodeId: null, tone: 'done' }],
  });

  test('a graph is laid out by itself: every box has its own place, in the order the arrows run, and every arrow a line', () => {
    const view = job();
    const down = layoutGraph({ nodes: view.nodes.map((entry) => ({ id: entry.id, data: entry })), edges: view.edges }, { direction: 'TB', width: 220, height: 78 });
    const y = (id: string) => down.nodes.find((entry) => entry.id === id)?.y ?? -1;
    assert.deepEqual([y('lead') < y('b1'), y('b1') < y('c1'), y('c1') < y('b2')], [true, true, true]);
    const across = layoutGraph({ nodes: view.nodes.map((entry) => ({ id: entry.id, data: entry })), edges: [...view.edges, { from: 'gone', to: 'b1', kind: 'then' }] }, { direction: 'LR', width: 220, height: 78 });
    const x = (id: string) => across.nodes.find((entry) => entry.id === id)?.x ?? -1;
    assert.deepEqual([x('lead') < x('b1'), x('b1') < x('c1'), x('c1') < x('b2')], [true, true, true]);
    // An arrow to a box that is not there is left out, not drawn to nowhere
    assert.equal(across.edges.length, 3);
    assert.ok(across.edges.every((edge) => /^M\d+ \d+( L\d+ \d+)+$/.test(edge.path)));
    assert.ok(across.width > 3 * 220 && across.height >= 78);
    // The canvas: zooming keeps the point under the pointer where it is, within limits; fitting shows everything, centred, never enlarged
    const zoomed = zoomAt({ x: 10, y: 20, k: 1 }, { x: 110, y: 120 }, 2);
    assert.deepEqual(zoomed, { k: 2, x: -90, y: -80 });
    assert.deepEqual([(110 - zoomed.x) / zoomed.k, (120 - zoomed.y) / zoomed.k], [(110 - 10) / 1, (120 - 20) / 1]);
    assert.deepEqual([zoomAt(zoomed, { x: 0, y: 0 }, 10).k, zoomAt(zoomed, { x: 0, y: 0 }, 0.001).k], [2, 0.25]);
    assert.deepEqual(fitTo({ width: 2000, height: 500 }, { width: 1032, height: 600 }), { k: 0.5, x: 16, y: 175 });
    assert.deepEqual(fitTo({ width: 200, height: 100 }, { width: 1000, height: 600 }), { k: 1, x: 400, y: 250 });
    const canvas = renderToStaticMarkup(<JobGraph view={view} onOpenChat={() => undefined} wide />);
    assert.match(canvas, /<div class="graph-canvas" role="group" aria-label="The job, step by step"><div class="graph" style="[^"]*transform:translate\(0px, 0px\) scale\(1\)">.*aria-label="Zoom in".*aria-label="Zoom out".*aria-label="Fit everything in view".*<span class="graph-zoom">100%<\/span>/);
  });

  test('the job view draws each step as a box that says who, what and how it went, with the story of the job under it', () => {
    const html = renderToStaticMarkup(<JobGraph view={job()} onOpenChat={() => undefined} wide />);
    assert.match(html, /<div class="job wide">.*gave the work.*next step.*sent back.*Drag to move around; pinch, or hold Ctrl and scroll, to zoom\. Click a box to see more\./);
    assert.match(html, /class="job-node tone-edge-done">.*<span class="job-node-agent">Coder<\/span>.*<span class="job-node-time">1m 05s<\/span>.*Add the parser<\/span><span class="pill tone-done"> Built<\/span>/);
    assert.match(html, /<span class="job-node-agent">Tests<\/span>.*npm test.*<span class="pill tone-failed"> Failed \(2\)<\/span>/);
    assert.match(html, /<span class="work-pill">try 2<\/span>.*relay-mark.*Fixing/);
    assert.match(html, /class="graph-line kind-back" d="M[^"]+" marker-end="url\(#graph-arrow-back\)"/);
    assert.match(html, /What happened<\/h2><ol class="job-timeline"><li class="tone-dot-working">.*Lead gave &quot;Add the parser&quot; to Coder<\/button>.*Tests failed: 2 failing.*<span class="job-line">&quot;Add the parser&quot; was approved<\/span>/);
    // Nothing is picked until a box is clicked
    assert.equal(html.includes('job-inspector'), false);
    assert.match(renderToStaticMarkup(<JobGraph view={job()} onOpenChat={() => undefined} wide={false} initial="c1" />), /<div class="job">.*aria-pressed="true".*<aside class="job-inspector" aria-label="Tests: npm test">.*What ran.*3 passed, 2 failed/);
  });

  test('a picked step shows what it was asked, how it ran, what it was given to know, what it did and what it reported', () => {
    const html = renderToStaticMarkup(<Inspector node={job().nodes[3]} onOpenChat={() => undefined} onClose={() => undefined} />);
    assert.match(html, /<b>Coder<\/b><span class="work-pill">try 2<\/span><span class="pill tone-working">Fixing<\/span>/);
    assert.match(html, /Edit src\/parser\.ts.*What it was asked.*Fix the failing check.*What it reported.*<strong>empty input<\/strong>.*How it ran.*opus · high.*read only.*Knowledge it was given.*ingest.*covers src\/parser\.ts.*What it did.*Read files × 4.*Edited files × 2.*Files it changed \(1\).*src\/parser\.ts.*Open its chat/);
    const tests = renderToStaticMarkup(<Inspector node={job().nodes[2]} onOpenChat={() => undefined} onClose={() => undefined} />);
    assert.equal(tests.includes('Open its chat'), false);
  });

  test('the whole roadmap is one map: every milestone in order as a frame, with its slices inside and an arrow to each slice that needs another', () => {
    const first = milestone({ id: 'm1', title: 'Scientific', status: 'Done', tone: 'done', done: 2, total: 2, slices: [slice({ specPath: 'm1/a.md', title: 'Keys', status: 'shipped' })] });
    const a = slice({ specPath: 'a.md', title: 'Parser', unlocks: ['c.md'] });
    const b = slice({ specPath: 'b.md', title: 'Window', unlocks: ['c.md'] });
    const c = slice({ specPath: 'c.md', title: 'Graph screen', step: 2, needs: ['a.md', 'b.md'], blockedOn: ['Parser', 'Window'] });
    const second = milestone({ id: 'm2', title: 'Graph mode', slices: [a, b, c], total: 3, done: 0, next: 'a.md' });
    const third = milestone({ id: 'm3', title: 'Units', status: 'Needs planning', tone: 'waiting', hint: 'It has not been broken into slices yet.', slices: [], total: 0, done: 0, canPlan: true });
    const all = plan({ milestones: [first, second, third] });
    const html = renderToStaticMarkup(<RoadmapMap plan={all} actions={planActions} />);
    // One canvas holds everything
    assert.equal(html.split('class="graph-canvas').length - 1, 1);
    assert.match(html, /Milestone 1<\/span><span class="map-node-title">Scientific<\/span>.*Milestone 2<\/span><span class="map-node-title">Graph mode<\/span>.*Milestone 3<\/span><span class="map-node-title">Units<\/span>.*Needs planning.*No slices yet/);
    assert.match(html, /<span class="map-node-title">Keys<\/span>.*<span class="work-pill">next<\/span>.*<span class="map-node-title">Parser<\/span>.*<span class="map-node-title">Window<\/span>.*<span class="map-node tone-edge-idle locked">.*Needs 2.*<span class="map-node-title">Graph screen<\/span>/);
    assert.deepEqual([html.split('graph-line kind-then').length - 1, html.split('graph-line kind-next').length - 1], [2, 2]);
    // It opens on the first milestone that is not finished, with the next thing to build
    assert.match(html, /<div class="plan-map-picked"><div class="plan-map-milestone"><b>Graph mode<\/b>.*Build next: Parser<\/button>/);
    // A picked slice can be acted on from there; a locked one cannot be built
    const picked = renderToStaticMarkup(<RoadmapMap plan={all} actions={planActions} initial="c.md" />);
    assert.match(picked, /<b>Graph mode<\/b>.*<div class="plan-slice locked">.*Graph screen.*Needs first: Parser, Window\./);
    assert.match(renderToStaticMarkup(<RoadmapMap plan={all} actions={planActions} initial="a.md" />), /<div class="plan-slice">.*Parser.*Build<\/button>.*Unlocks: Graph screen\./);
    // With a slice picked there is one build button, not two that do the same thing
    assert.equal(renderToStaticMarkup(<RoadmapMap plan={all} actions={planActions} initial="a.md" />).includes('Build next'), false);
    assert.match(renderToStaticMarkup(<RoadmapMap plan={all} actions={planActions} initial="m3" />), /<b>Units<\/b>.*Plan this milestone<\/button>.*It has not been broken into slices yet\./);
    // Frames sit side by side in roadmap order, and every slice sits inside its own frame
    const placed = layoutGroups(all.milestones.map((entry) => ({ id: entry.id, data: entry, nodes: entry.slices.map((item) => ({ id: item.specPath, data: item })), edges: entry.slices.flatMap((item) => item.needs.map((from) => ({ from, to: item.specPath, kind: 'then' }))) })), { width: 230, height: 74, header: 66, pad: 16, gap: 64, minWidth: 300 });
    assert.deepEqual(placed.groups.map((group, index) => index === 0 || group.x >= placed.groups[index - 1].x + placed.groups[index - 1].width + 64), [true, true, true]);
    const frame = (id: string) => placed.groups.find((group) => group.id === id) as (typeof placed.groups)[number];
    const inside = (id: string, group: string) => { const node = placed.nodes.find((entry) => entry.id === id) as (typeof placed.nodes)[number]; const box = frame(group); return node.x >= box.x && node.x + node.width <= box.x + box.width && node.y >= box.y + 66 && node.y + node.height <= box.y + box.height; };
    assert.deepEqual([inside('m1/a.md', 'm1'), inside('a.md', 'm2'), inside('c.md', 'm2')], [true, true, true]);
    assert.ok(placed.edges.every((edge) => /^M-?\d+ -?\d+( L-?\d+ -?\d+)+$/.test(edge.path)));
    // The map is offered from the Plan tab
    assert.equal(renderToStaticMarkup(<PlanView plan={all} actions={{ ...planActions, map: () => undefined }} />).includes('Show map'), true);
  });
  test('the Changes tab counts every changed file still waiting for a keep or an undo, across chats', () => {
    assert.deepEqual([pendingCount([]), pendingCount([{ files: ['a', 'b', 'c'] }, { files: ['d'] }])], [0, 4]);
  });
  test('what Relay noticed about itself: problems first, in plain words, with a report to copy; nothing when all is well', () => {
    const finding = (kind: 'open_job' | 'lost_reply', severity: 'problem' | 'warning', what: string) => ({ kind, severity, what, count: 1, ids: ['ab12cd34'], at: 0 });
    const report = { now: [finding('open_job', 'warning', 'A job is still marked as under way.'), finding('lost_reply', 'problem', 'A reply is marked as under way, but no agent is running for it.')], earlier: [], checkedAt: 0, file: null };
    const html = renderToStaticMarkup(<HealthCard report={report} now={120_000} onCopy={() => undefined} onClear={() => undefined} />);
    assert.match(html, /<h2>Relay noticed a problem<\/h2>.*Copy report<\/button><button type="button" class="rb rb-link">Dismiss<\/button>/);
    assert.ok(html.indexOf('no agent is running') < html.indexOf('still marked as under way'));
    assert.match(html, /2 min ago · ab12cd34/);
    assert.match(html, /Kept on this computer only/);
    assert.equal(renderToStaticMarkup(<HealthCard report={{ ...report, now: [] }} now={0} onCopy={() => undefined} onClear={() => undefined} />), '');
  });

  test('the setup card: what is left first, each with its button; what is right folded away; shown only while something is left or it was asked for', () => {
    const items = [
      { id: 'check' as const, state: 'todo' as const, title: 'Tests', detail: 'Relay does not know how to test this project.', actions: [{ id: 'useCheck', label: 'Use scripts/dev/ship-checks.sh' }, { id: 'setCheck', label: 'Something else…' }] },
      { id: 'agents' as const, state: 'ok' as const, title: 'Agents', detail: 'Every agent file can be read.', actions: [] },
      { id: 'changes' as const, state: 'note' as const, title: '3 uncommitted changes', detail: 'Commit them first.', actions: [{ id: 'scm', label: 'Open Source Control' }] },
    ];
    const setup = { root: '/p', items, open: false, openedAt: null, hidden: false };
    const html = renderToStaticMarkup(<SetupCard setup={setup} onFix={() => undefined} onHide={() => undefined} onTeam={() => undefined} />);
    assert.match(html, /<h2>Set up this project · 1 to do<\/h2><span class="spacer"><\/span><button type="button" class="rb rb-link">Not now<\/button>/);
    assert.match(html, /<b>Tests<\/b>.*<button type="button" class="rb rb-primary rb-sm">Use scripts\/dev\/ship-checks\.sh<\/button><button type="button" class="rb rb-secondary rb-sm">Something else…<\/button>.*<b>3 uncommitted changes<\/b>.*<details class="setup-ok"><summary>Already set up \(1\)<\/summary>/);
    assert.deepEqual(
      [setupShown(setup), setupShown({ ...setup, hidden: true }), setupShown({ ...setup, items: items.filter((item) => item.state !== 'todo') }), setupShown({ ...setup, items: [], open: true }), setupShown({ ...setup, root: null })],
      [true, false, false, true, false],
    );
    const done = renderToStaticMarkup(<SetupCard setup={{ ...setup, items: [items[1]], open: true }} onFix={() => undefined} onHide={() => undefined} onTeam={() => undefined} />);
    assert.match(done, /<h2>This project is set up<\/h2>.*Close<\/button>.*<details class="setup-ok" open="">/);
  });

  test('the Changes tab shows only while something waits there, or while the user is on it', () => {
    const none = { chats: [{ files: [] }], copies: [{ files: [] }] };
    assert.deepEqual(
      [showsChanges(none, false), showsChanges(none, true), showsChanges({ ...none, chats: [{ files: ['a'] }] }, false), showsChanges({ ...none, copies: [{ files: ['b'] }] }, false)],
      [false, true, true, true],
    );
  });
  test('the Dashboard\'s Next lists what can be built now, then specs waiting to be agreed; locked, built and running slices are left out', () => {
    const a = slice({ specPath: 'm1/a.md', title: 'Convert' });
    const b = slice({ specPath: 'm1/b.md', title: 'Stats' });
    const draft = slice({ specPath: 'm1/c.md', title: 'Trig', status: 'draft' });
    const locked = slice({ specPath: 'm1/d.md', title: 'Memory', blockedOn: ['Trig'] });
    const running = slice({ specPath: 'm1/e.md', title: 'Logs', status: 'building', runId: 'r1' });
    const built = slice({ specPath: 'm1/f.md', title: 'Keypad', status: 'verified' });
    const both = plan({ milestones: [milestone({ ready: ['m1/a.md', 'm1/b.md'], slices: [draft, a, b, locked, running, built] })] });
    assert.deepEqual(nextSlices(both).map((entry) => [entry.slice.title, entry.ready]), [['Convert', true], ['Stats', true], ['Trig', false]]);
    const html = renderToStaticMarkup(<PlanNext plan={both} actions={{ ...planActions, buildReady: () => undefined }} />);
    assert.match(html, /<section class="dz" aria-label="Next"><div class="dz-head"><h2>Next<\/h2><span class="spacer"><\/span><button[^>]*>.*Build all 2 ready in First release<\/button>/);
    assert.match(html, /Convert<\/button><span class="next-where">First release<\/span><\/span><button type="button" class="rb rb-primary rb-sm"[^>]*>.*Build<\/button>/);
    assert.match(html, /Trig<\/button><span class="next-where">First release · spec to agree<\/span><\/span><button type="button" class="rb rb-secondary rb-sm"[^>]*>.*Agree<\/button>/);
    // Agreed but not buildable now (builds at the most allowed, or files that may meet): it waits its turn, never "agree" again
    const waiting = renderToStaticMarkup(<PlanNext plan={plan({ milestones: [milestone({ ready: ['m1/a.md'], slices: [a, b] })] })} actions={{ ...planActions, buildReady: () => undefined }} said={{ text: '3 builds are already under way.', bad: true }} />);
    assert.match(waiting, /Stats<\/button><span class="next-where">First release · waits its turn<\/span><\/span><button type="button" class="rb rb-secondary rb-sm"[^>]*>.*Build<\/button>/);
    assert.equal(waiting.includes('Agree'), false);
    assert.equal(waiting.includes('Build all'), false);
    assert.match(waiting, /<div class="problem" role="alert">3 builds are already under way\.<\/div>/);
    // A milestone still being planned is not offered, and nothing at all when nothing can be worked on
    assert.equal(renderToStaticMarkup(<PlanNext plan={plan({ milestones: [milestone({ planning: 's9', ready: ['m1/a.md'], slices: [a, draft] })] })} actions={planActions} />), '');
    assert.equal(renderToStaticMarkup(<PlanNext plan={plan({ milestones: [milestone({ slices: [built, locked] })] })} actions={planActions} />), '');
  });
  test('Recently completed: the last five finished, newest first, a slice\'s own chat once', () => {
    const news = [{ specPath: 'a.md', title: 'Operator precedence engine', at: 50, sessionId: 's1', reportPath: '.relay/reports/r.md' }];
    const chats = [1, 2, 3, 4, 5, 6].map((n) => ({ sessionId: `c${n}`, title: `Chat ${n}`, startedAt: n, endedAt: n * 10 }));
    const items = completedWork(news, [{ sessionId: 's1', title: 'Build: Operator precedence engine', startedAt: 1, endedAt: 50 }, ...chats]);
    assert.deepEqual(items.map((item) => item.title), ['Chat 6', 'Operator precedence engine', 'Chat 5', 'Chat 4', 'Chat 3']);
    const html = renderToStaticMarkup(<RecentlyCompleted items={items} now={60_050} actions={planActions} />);
    assert.match(html, /^<section class="dz" aria-label="Recently completed"><div class="dz-head"><h2>Recently completed<\/h2><\/div>/);
    assert.match(html, /Operator precedence engine<\/button><span class="next-where">Built and checked · 1 min ago<\/span><\/span><button type="button" class="rb rb-link">Report<\/button>/);
    assert.match(html, /Chat 6<\/button><span class="next-where">Done · 1 min ago<\/span>/);
    assert.equal(renderToStaticMarkup(<RecentlyCompleted items={[]} now={0} actions={planActions} />), '');
  });
  test('a project Relay cannot test says so on the Plan tab, with the way to fix it', () => {
    const can = { ...planActions, setCheck: () => undefined };
    assert.match(renderToStaticMarkup(<PlanView plan={plan({ check: null })} actions={can} />), /<div class="plan-nocheck" role="status">.*Relay does not know how to run this project&#x27;s tests, so builds are not tested by Relay\.<\/span><button type="button" class="rb rb-secondary rb-sm">Set the test command<\/button>/);
    const known = renderToStaticMarkup(<PlanView plan={plan({ check: 'node --test calculator/' })} actions={can} />);
    assert.match(known, /Tests: <code>node --test calculator\/<\/code>.*Change<\/button>/);
    assert.equal(known.includes('plan-nocheck'), false);
  });
  test('slices that do not need each other can be built together; finished work says where it stands on its way into the project', () => {
    const can = { ...planActions, buildReady: () => undefined, land: () => undefined, fixLanding: () => undefined };
    const a = slice({ specPath: 'a.md', title: 'Parser' });
    const b = slice({ specPath: 'b.md', title: 'Window' });
    const together = renderToStaticMarkup(<MilestoneCard milestone={milestone({ slices: [a, b], ready: ['a.md', 'b.md'], next: 'a.md' })} actions={can} open />);
    assert.match(together, /<button type="button" class="rb rb-primary rb-sm"[^>]*>.*Build all 2 that are ready<\/button>/);
    // One ready slice needs no second button; nor does a project where builds run one at a time
    assert.equal(renderToStaticMarkup(<MilestoneCard milestone={milestone({ slices: [a, b], ready: ['a.md'] })} actions={can} open />).includes('Build all'), false);
    const row = (landing: PlanSlice['landing']) => renderToStaticMarkup(<Landing slice={slice({ status: 'verified', landing })} actions={can} />);
    assert.match(row({ state: 'adding', files: [], text: '' }), /relay-mark.*Adding its work to your project: combining it with what was added since, and testing again\./);
    assert.equal(row({ state: 'adding', files: [], text: '' }).includes('<button'), false);
    assert.match(row({ state: 'waiting', files: [], text: '' }), /not in your project yet\..*<button type="button" class="rb rb-primary rb-sm">Add to my project<\/button>/);
    assert.match(row({ state: 'clash', files: ['calculator/calculator.js'], text: '' }), /<div class="plan-landing stopped" role="status">.*Not added: it clashes with work added to your project since it began\. Files: calculator\/calculator\.js\.<\/span><button[^>]*>Have it fixed<\/button><button type="button" class="rb rb-secondary rb-sm">Try again<\/button>/);
    assert.match(row({ state: 'tests_failed', files: [], text: '2 failing' }), /the tests fail\.<\/span><button[^>]*>Have it fixed<\/button>/);
    const blocked = row({ state: 'blocked', files: [], text: 'Your project folder has changes of its own in the way.' });
    assert.match(blocked, /Not added\. Your project folder has changes of its own in the way\.<\/span><button type="button" class="rb rb-secondary rb-sm">Try again<\/button>/);
    assert.equal(blocked.includes('Have it fixed'), false);
    assert.equal(row(null), '');
  });
});
