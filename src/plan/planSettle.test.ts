import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ChangeEvent } from '../shared/contracts/runtimeApi';
import { StoreCore } from '../runtime/store/StoreCore';
import { MIGRATIONS } from '../runtime/store/migrations';
import { buildActs } from './planBuild';
import { planSettle } from './planSettle';
import type { PlanHost } from './planTypes';

/** Settling finished slices and draining the queue read only the slices that matter, and only when something could have changed. */
suite('Housekeeping looks only at the slices it needs', () => {
  let root: string;
  let core: StoreCore;
  let listeners: ((event: ChangeEvent) => void)[];
  let disposers: (() => void)[];
  let looks: number;
  let turns: { state: string; startedAt: number | null; createdAt: number }[];
  // (timers held here and run by `tick`: what was scheduled runs at once, with no real wait)
  const real = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };
  let due: Map<number, () => void>;
  const tick = () => [...due].forEach(([handle, run]) => (due.delete(handle), run()));
  const roadmap = () => path.join(root, 'roadmap.md');
  const row = (id: string, state: string) => core.run("INSERT INTO slices (id, project, spec_path, state, run_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, 0)", id, root, `m/${id}.md`, state, `r-${id}`);
  const emit = (event: Partial<ChangeEvent>) => listeners.forEach((listener) => listener({ op: 'update', id: 'x', ...event } as ChangeEvent));
  const host = (over: Partial<PlanHost> = {}): PlanHost => {
    const ticked = (file: string) => fs.readFileSync(roadmap(), 'utf8').includes(`[x] \`${file}\``);
    const slices = ['01-a', '02-b'].map((id) => ({ specPath: `m/${id}.md`, specFile: `${id}.md`, checked: ticked(`${id}.md`) }));
    return {
      env: { state: { get: () => undefined, set: () => undefined }, settings: { tickWhenDone: () => true }, onDispose: (dispose: () => void) => disposers.push(dispose) },
      runtime: { core, onChange: (listener: (event: ChangeEvent) => void) => (listeners.push(listener), () => undefined), chatBusy: () => false, journal: { listTurns: () => turns } },
      rootOf: () => (looks++, root),
      load: () => ({ roadmap: { milestones: [{ roadmapPath: 'roadmap.md', get slices() { return slices.map((slice) => ({ ...slice, checked: ticked(slice.specFile) })); } }] } }),
      changed: () => undefined,
      ...over,
    } as unknown as PlanHost;
  };

  setup(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-settle-'));
    fs.writeFileSync(roadmap(), '# M\n\n- [ ] `01-a.md` A\n- [ ] `02-b.md` B\n');
    core = new StoreCore({ path: path.join(root, 'relay.db'), clock: { now: () => 0 }, migrations: MIGRATIONS });
    listeners = [];
    disposers = [];
    looks = 0;
    turns = [];
    due = new Map();
    let next = 0;
    globalThis.setTimeout = ((run: () => void) => (due.set(++next, run), next)) as never;
    globalThis.clearTimeout = ((handle: number) => due.delete(handle)) as never;
  });
  teardown(() => {
    globalThis.setTimeout = real.setTimeout;
    globalThis.clearTimeout = real.clearTimeout;
    disposers.forEach((dispose) => dispose());
    core.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('a burst of chat changes with nothing handed over causes no settle pass; one handed over is tried again once its chat is done', () => {
    const settler = planSettle(host());
    tick();
    const after = looks;
    for (let i = 0; i < 50; i++) {
      emit({ table: 'turns' });
      emit({ table: 'sessions' });
      emit({ table: 'runs' });
    }
    tick();
    assert.equal(looks, after, 'no settle pass for chat changes');
    let again = 0;
    settler.handed.set('k', { sessionId: 's', at: 10, again: async () => void again++ });
    turns = [{ state: 'done', startedAt: 20, createdAt: 20 }];
    emit({ table: 'turns' });
    tick();
    assert.deepEqual([looks, again, settler.handed.size], [after + 1, 1, 0]);
  });

  test('a slice that becomes done is ticked, and a failed slice cut off by a restart is picked up when the queue drains', async () => {
    row('01-a', 'building');
    row('02-b', 'building');
    planSettle(host());
    tick();
    assert.doesNotMatch(fs.readFileSync(roadmap(), 'utf8'), /\[x\]/);
    core.run("UPDATE slices SET state = 'done' WHERE id = '01-a'");
    core.run("UPDATE slices SET state = 'failed', reason = 'Relay restarted part-way' WHERE id = '02-b'");
    emit({ table: 'slices' });
    tick();
    assert.match(fs.readFileSync(roadmap(), 'utf8'), /\[x\] `01-a\.md`[^]*\[ \] `02-b\.md`/);

    const retried: string[] = [];
    const records = { get: (_root: string, specPath: string) => core.get('SELECT state, reason FROM slices WHERE spec_path = ?', specPath), wasCutOff: () => true };
    const acts = buildActs(host({ runtime: { core, sliceRecords: records } as never, queue: [], calls: { retry: async (specPath: string) => void retried.push(specPath) } as never }));
    await acts.drain();
    assert.deepEqual(retried, ['m/02-b.md']);
  });
});
