import { viewPatch, type ViewPatch } from '@relay-v3/contract';
import { openGlobalStore } from '@relay-v3/storage';
import { setImmediate } from 'node:timers/promises';
import { expect, test, vi } from 'vitest';
import { Multiplexer } from './multiplexer';
import { pullSummaryProject, pullSummaryView } from './project-served';

test('host-pr-summary-view shares cold reads, skips unchanged polls and follows recovery until the last browser closes', async ({ onTestFinished }) => {
  let now = 1000;
  const { conn, store } = openGlobalStore(':memory:', () => now);
  onTestFinished(() => conn.db.close());
  const projectId = 'p';
  store.projects.add({ id: projectId, name: 'P', path: '/p', position: 0 });
  const pulls = store.githubPulls;
  const pullSummary = vi.fn(pullSummaryView(conn, store));
  const engines = { hold: vi.fn(), send: vi.fn() };
  const mux = new Multiplexer({
    global: {}, engines, readView: () => { throw new Error('Unexpected system view'); },
    project: { views: { pullSummary }, rpcs: {}, streams: {} },
  });
  const stop = conn.onChange(({ table, entityId }) => {
    const id = pullSummaryProject(table, entityId);
    if (id !== undefined) mux.projectChanged('pullSummary', id);
  });
  onTestFinished(stop);
  function follow() {
    const patches: ViewPatch[] = [];
    const socket = mux.connect({
      isLocal: true, close: () => undefined,
      send: text => { patches.push(viewPatch.parse(JSON.parse(text))); },
    });
    socket.message(JSON.stringify({ type: 'view.sub', subId: 'work', view: { name: 'pullSummary', projectId } }));
    return { patches, close: socket.closed };
  }
  const a = follow();
  const b = follow();
  await setImmediate();
  expect(pullSummary).toHaveBeenCalledTimes(1);
  expect(a.patches[0]?.view.value).toEqual({ repo: null, partial: false, pulls: [] });

  pulls.setProjectRepo(projectId, 'o/r');
  await setImmediate();
  expect(a.patches.at(-1)?.view.value).toEqual({ repo: 'o/r', partial: false, pulls: [] });
  pulls.syncProjectPulls(projectId, [{
    repo: 'o/r', prNumber: 7, prKind: 'milestone', localId: 'm', title: 'Change', branch: 'branch', url: 'https://github.com/o/r/pull/7',
  }]);
  await setImmediate();
  expect(a.patches.at(-1)?.view.value).toMatchObject({ pulls: [{ prNumber: 7, state: null }] });

  const observe = (state: string) => pulls.recordObservation(projectId, 7, {
    headSha: 'abc', ci: 'failure', conflict: null, review: null, summary: { state, detail: 'private' }, nextAt: now,
  });
  observe('OPEN');
  await setImmediate();
  const open = a.patches.at(-1)?.view.value;
  expect(open).toMatchObject({ pulls: [{ state: 'OPEN', stale: false, ciFailed: true }] });
  now++;
  observe('OPEN');
  mux.projectChanged('pullSummary', projectId);
  await setImmediate();
  expect(a.patches).toHaveLength(4);

  pulls.recordFailure(pulls.listDue(now, 1)[0]!, now);
  await setImmediate();
  expect(a.patches.at(-1)?.view.value).toMatchObject({ pulls: [{ state: 'OPEN', stale: true }] });
  observe('OPEN');
  await setImmediate();
  expect(a.patches.at(-1)).toMatchObject({ rev: 5, view: { value: open } });
  expect(b.patches).toEqual(a.patches);

  a.close();
  observe('MERGED');
  await setImmediate();
  expect(a.patches).toHaveLength(6);
  expect(b.patches.at(-1)?.view.value).toMatchObject({ pulls: [{ state: 'MERGED' }] });
  b.close();
  pullSummary.mockClear();
  pulls.setProjectRepo(projectId, null);
  await setImmediate();
  expect(pullSummary).not.toHaveBeenCalled();
  expect(engines.hold).not.toHaveBeenCalled();
  expect(engines.send).not.toHaveBeenCalled();
});
