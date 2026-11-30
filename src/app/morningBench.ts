import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { CommandRunner } from '../runtime/commands/CommandRunner';
import { stateOf } from '../runtime/core/sliceLog';
import { useRecordsRoot } from '../runtime/records';
import { TestWorld } from '../runtime/testing/harness';
import { readSettings } from '../shared/settings';
import { createPlan, type PlanEnv } from '../plan/PlanService';
import { slicePlanOf } from '../plan/runtimeDeps';
import { screenViews } from '../plan/views';

/** What one scripted morning cost (docs/plans/performance.md, "Owner's morning, 2026-11-30"). */
export interface MorningMeasures {
  /** The engine's own CPU time over the morning, in ms (user and system). */
  cpuMs: number;
  /** How many times each view was made, and the time that took in all (ms). */
  builds: Record<string, { count: number; ms: number }>;
  /** Agent processes still alive at the end, after the engine's minute's trim. */
  agentsAlive: number;
  /** The store's size on disk at the end, in KB (its file and its write-ahead log). */
  storeKb: number;
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check: () => boolean, ms = 60_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) {
      throw new Error('the morning did not settle in time');
    }
    await wait(20);
  }
}

class Passing implements CommandRunner {
  async run() {
    return { code: 0, timedOut: false, tail: '' };
  }
}

/**
 * A fixed morning, scripted, on a real engine with fake agents: `chats` chats the owner started, each first asked with
 * a long message (a pasted picture's worth of text), each replying with `toolCalls` tool calls; half of them then
 * marked done; one slice built by the new core's pipeline from start to merge; then the engine's minute's trim. The
 * plan and the Dashboard are watched throughout, as the window watches them.
 */
export async function ownersMorning(options: { chats?: number; toolCalls?: number; firstMessageKb?: number } = {}): Promise<MorningMeasures> {
  const chats = options.chats ?? 12;
  const toolCalls = options.toolCalls ?? 20;
  const world = new TestWorld();
  world.ticking = true;
  world.permissions = 'auto';
  world.autoMerge = true;
  world.commands = new Passing();
  world.slicePlan = slicePlanOf as typeof world.slicePlan;
  fs.mkdirSync(path.join(world.dir, 'ws'));
  const repo = fs.realpathSync(path.join(world.dir, 'ws'));
  const records = path.join(fs.realpathSync(world.dir), 'records');
  useRecordsRoot((project) => (project === repo ? records : path.join(project, '.relay')));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'owner@example.test');
  git('config', 'user.name', 'Owner');
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'scratch', scripts: { test: 'node test.js' } }));
  fs.writeFileSync(path.join(repo, 'a.txt'), 'original\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'start');
  world.agents.Coder.onDispatch = [{ write: { path: 'a.txt', text: 'built\n' }, unless: 'what it does now' }];
  world.agents.Reviewer = { onDispatch: [{ relay: { tool: 'verdict', args: { verdict: 'approve' } } }] };
  const runtime = await world.start();
  const stops: (() => void)[] = [];
  try {
    await runtime.newCore.set(repo, true);
    await runtime.newCore.settled();
    const state = new Map<string, unknown>();
    const env: PlanEnv = {
      root: () => repo,
      watchRecords: () => () => undefined,
      state: { get: (key) => state.get(key) as never, set: (key, value) => void state.set(key, value) },
      settings: readSettings(() => undefined),
      leadAgent: () => 'Lead',
      openChat: () => undefined,
      openToRead: async () => undefined,
      ask: async () => undefined,
      confirm: async () => true,
      openExternal: async () => undefined,
      showText: async () => undefined,
      onDispose: (stop) => void stops.push(stop),
    };
    const plan = createPlan(env, runtime, () => undefined);
    plan.movePlan();
    // The views the window watches, each build counted and timed
    const builds: Record<string, { count: number; ms: number }> = {};
    const timed = async <T>(name: string, make: () => Promise<T> | T): Promise<T> => {
      const began = performance.now();
      try {
        return await make();
      } finally {
        builds[name] ??= { count: 0, ms: 0 };
        builds[name].count++;
        builds[name].ms += performance.now() - began;
      }
    };
    const request = runtime.request.bind(runtime);
    runtime.request = ((name: string, params: unknown) => (name === 'dashboard.get' ? timed('dashboard', () => request(name as never, params as never)) : request(name as never, params as never))) as typeof runtime.request;
    const views = screenViews({ runtime, handler: (name) => (name === 'host.plan.get' ? async () => timed('plan', () => plan.get()) : undefined) });
    stops.push(runtime.onChange((event) => views.changed(event)));
    stops.push(views.watch('plan', () => undefined), views.watch('dashboard', () => undefined));
    await wait(300);
    for (const name of Object.keys(builds)) {
      builds[name] = { count: 0, ms: 0 };
    }

    const cpu = process.cpuUsage();
    // The owner's chats, each first asked with a long message and answered with tool calls
    const big = 'x'.repeat((options.firstMessageKb ?? 200) * 1024);
    const script = JSON.stringify({ steps: [...Array.from({ length: toolCalls }, (_, n) => ({ tool: { id: `t${n}`, title: `Read file ${n}`, kind: 'read', status: 'completed' } })), { say: 'Done looking.' }] });
    const ids: string[] = [];
    for (let n = 0; n < chats; n++) {
      const opened = await runtime.request('session.open', { agentName: 'Lead', cwd: repo });
      if (!opened.ok) {
        throw new Error('a chat did not open');
      }
      ids.push(opened.value.id);
      await runtime.request('session.send', { sessionId: opened.value.id, text: `${big}\n\n${script}` });
    }
    await until(() => ids.every((id) => runtime.journal.getSession(id)?.state === 'idle'));
    for (const id of ids.slice(0, Math.floor(chats / 2))) {
      await runtime.request('session.setDone', { sessionId: id, done: true });
    }
    // One slice, built by the pipeline from start to merge
    const saved = await plan.saveSlice({ milestone: 'Side Requests', title: 'The parser', plan: '## Outcome\n\nThe parser works.\n\n## Acceptance\n\n- [ ] It parses (proof: tests | id: parses)\n\n## Tasks\n\n- [ ] Write it\n' }, 'Lead');
    await plan.build(saved.specPath as string);
    const sliceId = () => runtime.sliceRecords.get(repo, saved.specPath as string)?.id;
    await until(() => !!sliceId() && stateOf(runtime.pipeline.log.of(sliceId() as string)) === 'merged', 120_000);
    // A few more tool calls in the chats still open
    for (const id of ids.slice(Math.floor(chats / 2), Math.floor(chats / 2) + 2)) {
      await runtime.request('session.send', { sessionId: id, text: script });
    }
    await until(() => ids.every((id) => runtime.journal.getSession(id)?.state === 'idle' || runtime.journal.getSession(id)?.state === 'stopped'));
    await runtime.upkeep.quiet();
    await wait(500);
    // The engine's minute's trim
    await runtime.trimIdle();
    const used = process.cpuUsage(cpu);
    const agentsAlive = runtime.journal.listSessions().filter((session) => runtime.sessions.isLive(session.id)).length;
    const size = (file: string) => fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0;
    return { cpuMs: Math.round((used.user + used.system) / 1000), builds: Object.fromEntries(Object.entries(builds).map(([name, made]) => [name, { count: made.count, ms: Math.round(made.ms) }])), agentsAlive, storeKb: Math.round((size(world.storePath) + size(`${world.storePath}-wal`)) / 1024) };
  } finally {
    stops.forEach((stop) => stop());
    await world.shutdown();
    useRecordsRoot((project) => path.join(project, '.relay'));
  }
}
