import * as assert from 'node:assert/strict';
import type { Runtime } from '../Runtime';
import type { Outcome } from '../store/StoreCore';
import { TestWorld } from '../testing/harness';
import { callTool } from './tools';
import { orchestrationHelpers, report, value, waitFor } from './orchestrationFixture';

suite('Orchestration', function () {
  this.timeout(40000);
  let world: TestWorld;
  let runtime: Runtime;
  const { open, said, runWithTask, dispatchesOf, worker } = orchestrationHelpers(() => ({ world, runtime }));

  setup(async () => {
    world = new TestWorld();
    world.ticking = true;
  });
  teardown(() => world.shutdown());

  test('pack text reaches a session at most once per content; a second dispatch to the same session carries none', async () => {
    world.packs = [{ name: 'chat', summary: 'How the chat is built; read before touching webview/app', text: 'PACK-TEXT-ALPHA', hash: 'h1' }];
    world.preamble = 'RULES';
    world.agents.Coder.onDispatch = [{ echoPrompt: true }, { relay: { tool: 'knowledge_get', args: { pack: 'chat' } } }, { relay: { tool: 'knowledge_get', args: { pack: 'chat' } } }, report('succeeded')];
    runtime = await world.start();
    const lead = await open('Lead');
    const { runId, taskId } = runWithTask(lead, 'first');
    value(runtime.orchestrator.workerStart(lead.id, { taskId, agent: 'Coder' }));
    await waitFor('the first report', () => runtime.orchestration.getTask(taskId)?.state === 'completed');
    const coder = worker(dispatchesOf(runId)[0].id);
    await runtime.sessions.settled(coder.id);

    // The same session gets a second task
    const { taskId: second } = value(runtime.orchestrator.taskCreate(lead.id, { runId, title: 'second', spec: 'more' })) as { taskId: string };
    value(runtime.orchestrator.workerStart(lead.id, { taskId: second, agent: 'Coder', sessionId: coder.id }));
    await waitFor('the second report', () => runtime.orchestration.getTask(second)?.state === 'completed');
    await runtime.sessions.settled(coder.id);

    const [first, firstGets, , again, secondGets] = [said(coder)[0].split('knowledge_get: ')[0], ...said(coder)[0].split('knowledge_get: ').slice(1), ...said(coder)[1].split('knowledge_get: ')];
    // The first prompt carries the rules and the index line, never the pack's text
    assert.ok(first.includes('RULES') && first.includes('- chat: How the chat is built; read before touching webview/app'));
    assert.equal(first.includes('PACK-TEXT-ALPHA'), false);
    assert.match(firstGets, /^\{"pack":"chat","hash":"h1","text":"PACK-TEXT-ALPHA"\}/);
    // The second prompt carries neither rules, nor index, nor text; and the pack is not sent again
    assert.equal(/RULES|knowledge-index|PACK-TEXT-ALPHA/.test(again), false, again);
    assert.match(secondGets, /^\{"pack":"chat","hash":"h1","unchanged":true/);
    const texts = said(coder).join('\n').split('PACK-TEXT-ALPHA').length - 1;
    assert.equal(texts, 1);
    assert.equal(dispatchesOf(runId).filter((dispatch) => dispatch.sessionId === coder.id).length, 2);

    // New content is a new delivery; asking again on purpose is allowed
    world.packs = [{ ...world.packs[0], text: 'PACK-TEXT-BETA', hash: 'h2' }];
    assert.match((await callTool(runtime.tools, coder.id, 'knowledge_get', { pack: 'chat' })).text, /"hash":"h2","text":"PACK-TEXT-BETA"/);
    assert.match((await callTool(runtime.tools, coder.id, 'knowledge_get', { pack: 'chat', again: true })).text, /"text":"PACK-TEXT-BETA"/);
    assert.deepEqual(runtime.orchestration.listKnowledgeDeliveries(coder.id).map((delivery) => [delivery.packName, delivery.packHash]), [
      ['chat', 'h1'],
      ['chat', 'h2'],
    ]);
  });

  test('what an agent suggests for knowledge is added at once, never asked about; only one that could not be written waits, to be settled once', async () => {
    world.packs = [{ name: 'ingest', summary: 'How files are read in', text: 'x', hash: 'h' }];
    const written: unknown[] = [];
    let fail = true;
    world.applyProposal = async (proposal) => (fail ? 'The disk is full.' : (written.push([proposal.kind, proposal.topic, proposal.title, proposal.text, proposal.agent]), null));
    runtime = await world.start();
    const coder = await open('Coder');
    const call = (tool: string, args: Record<string, unknown>) => callTool(runtime.tools, coder.id, tool, args);
    assert.match((await call('propose_note', { pack: 'ingest', note: 'Files over 2 MB are skipped on purpose.', why: 'It looked like a bug twice.' })).text, /Noted in the project's knowledge\. Carry on/);
    assert.match((await call('propose_knowledge', { title: 'Payments', covers: 'How card payments are taken and refunded' })).text, /Noted/);
    // A note needs a topic that exists
    assert.deepEqual(await call('propose_note', { pack: 'nope', note: 'Something worth knowing here.' }), { text: 'Refused: there is no pack named nope. Packs: ingest. To suggest a new one, use propose_knowledge.', isError: true });
    const waiting = value(await runtime.request('proposals.list', {}) as Outcome<{ id: string; kind: string; agent: string; topic: string | null; title: string | null; why: string | null }[]>);
    assert.deepEqual(waiting.map((proposal) => [proposal.kind, proposal.agent, proposal.topic, proposal.title, proposal.why]), [['note', 'Coder', 'ingest', null, 'It looked like a bug twice.'], ['topic', 'Coder', null, 'Payments', null]]);
    assert.deepEqual(written, []);
    // (those two could not be written, so they wait.) Accepting writes it; if writing fails it is still waiting and the user is told why
    assert.deepEqual(value(await runtime.request('proposals.resolve', { id: waiting[0].id, accept: true }) as Outcome<{ problem: string | null }>), { problem: 'The disk is full.' });
    fail = false;
    // (settling it is announced at once, so the list on screen drops it without waiting for other work)
    const heard: string[] = [];
    const off = runtime.onChange((event) => event.table === 'proposals' && heard.push(`${event.op} ${event.id}`));
    assert.deepEqual(value(await runtime.request('proposals.resolve', { id: waiting[0].id, accept: true }) as Outcome<{ problem: string | null }>), { problem: null });
    off();
    assert.deepEqual(heard, [`update ${waiting[0].id}`]);
    assert.deepEqual(written, [['note', 'ingest', null, 'Files over 2 MB are skipped on purpose.', 'Coder']]);
    // Rejecting writes nothing; neither can be settled twice
    assert.deepEqual(value(await runtime.request('proposals.resolve', { id: waiting[1].id, accept: false }) as Outcome<{ problem: string | null }>), { problem: null });
    assert.deepEqual(value(await runtime.request('proposals.resolve', { id: waiting[0].id, accept: true }) as Outcome<{ problem: string | null }>), { problem: 'That suggestion has already been dealt with.' });
    assert.deepEqual([written.length, value(await runtime.request('proposals.list', {}) as Outcome<unknown[]>).length], [1, 0]);
    // Written at once when it can be: nothing waits, and nothing is asked
    await call('propose_note', { pack: 'ingest', note: 'Empty files are read as no rows.' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual([written.at(-1), value(await runtime.request('proposals.list', {}) as Outcome<unknown[]>).length], [['note', 'ingest', null, 'Empty files are read as no rows.', 'Coder'], 0]);
  });

  test('a worker starts its task with the knowledge that fits it, once; its card says what it was given and why', async () => {
    const asked: string[] = [];
    world.taskKnowledge = ({ session, taskText, role }) => {
      asked.push(`${session.agentName}/${role}/${taskText.includes('the spec')}`);
      return [
        { name: 'ingest', summary: 'How files are read in', hash: 'h1', reason: 'the task names a file it covers', tier: 'full', text: 'INGEST RULES', contents: 'ingest contents' },
        { name: 'ui', summary: 'The look', hash: 'h2', reason: 'its words match the task', tier: 'line', text: 'UI TEXT', contents: 'ui contents' },
      ];
    };
    world.agents.Coder.onDispatch = [{ echoPrompt: true }, { relay: { tool: 'report_done', args: { taskId: '$task', dispatchId: '$dispatch', outcome: 'succeeded', summary: 'done' } } }];
    runtime = await world.start();
    const lead = await open('Lead');
    const { runId, taskId } = runWithTask(lead);
    value(runtime.orchestrator.workerStart(lead.id, { taskId, agent: 'Coder' }));
    await waitFor('the worker to read its task', () => dispatchesOf(runId).length === 1 && !!dispatchesOf(runId)[0].sessionId && said(worker(dispatchesOf(runId)[0].id)).length > 0);
    const coder = worker(dispatchesOf(runId)[0].id);
    await runtime.sessions.settled(coder.id);
    const first = said(coder)[0];
    assert.match(first, /the spec[\s\S]*\n\n<knowledge>\nRelay picked this project knowledge for your task\. Prefer it to what you remember\.\n\n## ingest \(the task names a file it covers\)\n\nINGEST RULES\n\nMay also be relevant\. Read one with knowledge_get only if you need it:\n- ui: The look \(its words match the task\)\n<\/knowledge>/);
    assert.equal(first.includes('UI TEXT'), false);
    assert.deepEqual(asked, ['Coder/build/true']);
    // Recorded against the chat, and said on its card
    assert.deepEqual(runtime.orchestration.listKnowledgeDeliveries(coder.id).map((entry) => [entry.packName, entry.packHash]), [['ingest', 'h1']]);
    const work = await runtime.request('session.work', { sessionId: lead.id });
    assert.deepEqual(work.ok && work.value.root.children[0].reasons, ['Knowledge: ingest (the task names a file it covers), ui (its words match the task)']);
    // A second task to the same chat carries none of what it already has
    const again = value(runtime.orchestrator.taskCreate(lead.id, { runId, title: 'more', spec: 'the spec again', role: 'build' })) as { taskId: string };
    await runtime.orchestrator.quiet();
    await waitFor('the first task to be reported', () => runtime.orchestration.getTask(taskId)?.state === 'completed');
    await runtime.sessions.settled(coder.id);
    value(runtime.orchestrator.workerStart(lead.id, { taskId: again.taskId, agent: 'Coder', sessionId: coder.id }));
    const before = said(coder).length;
    await waitFor('the second task to be read', () => said(coder).length > before);
    await runtime.sessions.settled(coder.id);
    const second = said(coder).slice(before).join('');
    assert.match(second, /the spec again/);
    assert.equal(second.includes('INGEST RULES'), false);
    assert.match(second, /- ui: The look/);
    await runtime.orchestrator.quiet();
  });
});
