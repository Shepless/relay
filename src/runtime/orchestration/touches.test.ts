import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Runtime } from '../Runtime';
import { linksOf, type Touch } from '../../shared/touched';
import type { RelayActions } from './relayActions';
import { callTool, TOUCHES, type ToolContext } from './tools';

/**
 * The links under a reply (the owner, 2026-11-30, docs/design/mockups/question-cards.html, C) are made only from the
 * Relay calls of the turn that went through: each tool says what it touched in one table beside the tools (`TOUCHES`),
 * and `linksOf` makes the row. A refused call adds nothing; a reply with no Relay call has no row.
 */
suite('Links under a reply: what Relay\'s own tools touched', () => {
  /** A chat agent calling Relay's tools, with each answer as the script says (a refusal for slice_mark, as in tiktok). */
  function world(refuse: Set<string>) {
    const touched: Touch[] = [];
    const said = (problem?: string) => async () => (problem ? { problem } : { problem: null, said: 'Done.' });
    const actions = new Proxy({}, { get: (_target, name: string) => said(refuse.has(name) ? `${name} was refused: the slice is done already` : undefined) }) as unknown as RelayActions;
    const context = {
      session: () => ({ id: 'lead', agentName: 'Lead', dispatchId: null, runner: {} }),
      relay: () => actions,
      procedures: { roadmapStatus: () => ({ ok: true, value: { text: 'The roadmap.' } }) },
      mayCoordinate: () => false,
      touched: (_caller: string, touches: Touch[]) => void touched.push(...touches),
    } as unknown as ToolContext;
    return { touched, call: (name: string, args: Record<string, unknown> = {}) => callTool(context, 'lead', name, args) };
  }

  test('one slice started: that slice and the Board (C1)', async () => {
    const { touched, call } = world(new Set());
    await call('slice_build', { slice: '.relay/milestones/M1/19-presence.md' });
    assert.deepEqual(linksOf(touched), [{ to: 'slice', specPath: '.relay/milestones/M1/19-presence.md' }, { to: 'board' }]);
  });

  test('19 refused slice_mark calls add nothing; of the three items opened with roadmap_item, the slice is the link, the milestones only read are none (C2)', async () => {
    const { touched, call } = world(new Set(['mark']));
    for (let n = 1; n <= 19; n++) {
      const answer = await call('slice_mark', { slice: `.relay/milestones/M1/${String(n).padStart(2, '0')}-x.md`, as: 'done', reason: 'Its work is on main, I checked the files.' });
      assert.equal(answer.isError, true);
    }
    await call('roadmap_item', { milestone: 'M1' });
    await call('roadmap_item', { slice: '.relay/milestones/M1/19-presence.md' });
    await call('roadmap_item', { milestone: 'side-requests' });
    assert.deepEqual(linksOf(touched), [{ to: 'slice', specPath: '.relay/milestones/M1/19-presence.md' }]);
  });

  test('the owner\'s reply in tiktok, 2026-11-30: a slice started, its card shown, two milestones read: Board alone', async () => {
    const { touched, call } = world(new Set());
    await call('roadmap_item', { milestone: 'side-requests' });
    await call('roadmap_item', { milestone: 'M2' });
    await call('slice_build', { slice: '.relay/milestones/side-requests/08-per-worker-truncate.md' });
    // (the card's path as the call wrote it, with "./": the same slice)
    assert.deepEqual(linksOf(touched, undefined, ['./.relay/milestones/side-requests/08-per-worker-truncate.md']), [{ to: 'board' }]);
    // (no card where the reply is shown, a chat's own tab: the slice is linked, once)
    assert.deepEqual(linksOf(touched), [{ to: 'slice', specPath: '.relay/milestones/side-requests/08-per-worker-truncate.md' }, { to: 'board' }]);
  });

  test('a milestone is linked only for what was done to it: planned, changed, tried again or released; only read, the Roadmap when nothing else is linked', () => {
    assert.deepEqual(linksOf([{ kind: 'item', milestone: 'M1' }]), [{ to: 'roadmap' }]);
    assert.deepEqual(linksOf([{ kind: 'item', milestone: 'M1' }, { kind: 'slice', specPath: 'a.md' }], undefined, ['a.md']), [{ to: 'board' }]);
    assert.deepEqual(linksOf([{ kind: 'milestone', id: 'M1' }, { kind: 'item', milestone: 'M1' }]), [{ to: 'milestone', id: 'M1' }]);
    assert.deepEqual(linksOf([{ kind: 'release', milestone: 'M1' }, { kind: 'item', milestone: 'M2' }]), [{ to: 'release', milestone: 'M1' }]);
    // (a slice read that the reply shows a card for is not linked either)
    assert.deepEqual(linksOf([{ kind: 'item', specPath: 'a.md' }, { kind: 'item', specPath: 'b.md' }], undefined, ['a.md']), [{ to: 'slice', specPath: 'b.md' }]);
  });

  test('only the whole roadmap read, and Relay\'s health (which has no page): the Roadmap alone (C2b)', async () => {
    const { touched, call } = world(new Set());
    await call('roadmap_status');
    await call('relay_health');
    assert.deepEqual(linksOf(touched), [{ to: 'roadmap' }]);
  });

  test('a reply with no Relay call has no links; several slices acted on are the Board; what no longer exists is left out', () => {
    assert.deepEqual(linksOf([]), []);
    assert.deepEqual(linksOf([{ kind: 'slice', specPath: 'a.md' }, { kind: 'slice', specPath: 'b.md' }]), [{ to: 'board' }]);
    assert.deepEqual(linksOf([{ kind: 'item', specPath: 'gone.md' }, { kind: 'run' }], (link) => link.to !== 'slice'), [{ to: 'run' }]);
    // (the table, beside the tools: a milestone planned, the product started, knowledge changed; status and health touch nothing)
    assert.deepEqual(TOUCHES.slice_save({ milestone: 'M2' }), [{ kind: 'milestone', id: 'M2' }]);
    assert.deepEqual(TOUCHES.product_run({ do: 'start' }), [{ kind: 'run' }]);
    assert.deepEqual(TOUCHES.product_run({ do: 'status' }), []);
    assert.deepEqual(TOUCHES.knowledge_status({ refresh: 'frontend' }), [{ kind: 'topic', name: 'frontend' }]);
    assert.equal(TOUCHES.relay_health, undefined);
  });

  test('what a call went through touched is kept with the reply under way, one notice for the turn, added to call by call; none outside a reply', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-touched-'));
    const runtime = new Runtime({ storePath: path.join(dir, 'relay.db') });
    try {
      const chat = runtime.journal.createSession({ agentName: 'Lead', runnerKind: 'generic', cwd: dir });
      runtime.tools.touched?.(chat.id, [{ kind: 'roadmap' }]);
      assert.deepEqual(runtime.journal.listItems(chat.id), [], 'no reply under way: nothing kept');
      const made = runtime.journal.createTurn({ sessionId: chat.id, source: 'user' });
      assert.ok(made.ok);
      runtime.journal.setTurnState(made.value.id, 'running');
      runtime.tools.touched?.(chat.id, [{ kind: 'slice', specPath: 'a.md' }]);
      runtime.tools.touched?.(chat.id, [{ kind: 'roadmap' }]);
      const kept = runtime.journal.listItems(chat.id);
      assert.deepEqual(kept.map((item) => [item.kind, item.turnId, item.payload]), [['notice', made.value.id, { noticeKind: 'touched', touched: [{ kind: 'slice', specPath: 'a.md' }, { kind: 'roadmap' }] }]]);
    } finally {
      await runtime.shutdown();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
