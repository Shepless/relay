import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { KnowledgePack } from '../orchestration/tools';
import type { CommandRunner } from '../commands/CommandRunner';
import type { UpkeepHost } from '../knowledge/Upkeep';
import type { TaskKnowledge } from '../orchestration/knowledge';
import { Runtime } from '../Runtime';
import type { Tier } from '../review/risk';
import type { Session } from '../../shared/contracts/journal';
import type { NextRoute, SessionRoute } from '../sessions/SessionManager';
import type { LogFacts, RuntimeLog } from '../store/StoreCore';
import { NodeProcessInspector, NodeProcessSpawner, STARTED_BY, type ProcessInspector, type ProcessSpawner } from '../processes/ProcessSpawner';
import { spawnInProcessFakeAgent, type InProcessFakeAgent } from './fakeAcpAgent';

const FAKE_AGENT_SCRIPT = path.join(__dirname, 'fakeAcpAgent.js');
const FAKE_PID_BASE = 900_000_000;
let nextFakePid = FAKE_PID_BASE;

/** What runtime tests replace the outside world with: a clock that only moves when told, ids that count up, a log that remembers. */
export class TestWorld {
  time = 1000;
  private counter = 0;
  readonly logged: { level: 'info' | 'warn'; event: string; facts: LogFacts }[] = [];
  readonly dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-runtime-test-'));
  readonly storePath = path.join(this.dir, 'relay.db');
  private readonly opened: Runtime[] = [];
  private readonly inProcessFakes = new Map<number, InProcessFakeAgent>();
  /** When true, spawns real OS child processes for `fakeAcpAgent.js` instead of running `FakeAgent` in-process over PassThrough streams. */
  realAgentProcesses = false;

  /** When set, every reading of the clock is one later than the last, so the order of events shows in their times. */
  ticking = false;
  readonly clock = { now: () => (this.ticking ? ++this.time : this.time) };
  readonly ids = { next: () => `id-${++this.counter}` };
  readonly log: RuntimeLog = {
    info: (event, facts = {}) => void this.logged.push({ level: 'info', event, facts }),
    warn: (event, facts = {}) => void this.logged.push({ level: 'warn', event, facts }),
  };

  /** Extra arguments for the fake runner (see fakeAcpAgent.ts), and what a session is told first. */
  fakeArgs: string[] = [];
  preamble: string | undefined;
  /** The agents of this world, each with what its fake runner does for a task and for other mail. */
  /** The agent in charge (the team's default agent), when a test wants one: it is given the agent in charge's own tools. */
  inCharge: string | undefined = undefined;
  agents: Record<string, { onDispatch?: Record<string, unknown>[]; onMail?: Record<string, unknown>[]; handoffs?: string[]; maxRounds?: number }> = { Lead: {}, Coder: {}, Critic: {} };
  packs: KnowledgePack[] = [];
  resumeBusyWaitMs: number | undefined;
  /** How long after a reply usage is read: at once here, unless a test is about the wait. */
  usageQuietMs = 0;
  /** How long after a knowledge check failed it is tried once more: a moment here. */
  upkeepRetryMs = 100;
  /** How long the store must be quiet before the room moved payloads left is given back: a moment here. */
  storeQuietMs = 50;
  /** The new core's pipeline, quick here: an idle agent is given up on, and something blocked tried again, in a moment. */
  pipelineTiming: { tickMs?: number; staleMs?: number; retryMs?: number; answerMs?: number; silentMs?: number } = { staleMs: 250, retryMs: 300, answerMs: 600 };
  /** Tests see what a restart leaves behind unless they set this (the product's default is to carry on). */
  continueAfterRestart = false;
  /** Whether an approved slice is merged by the engine itself. The product's default is yes; here a test says so, since most tests of merging drive it step by step. */
  autoMerge = false;
  /** The project's roadmap, when a test has one: its milestones and the specs of their slices. */
  milestones: { key: string; title: string; slices: string[]; ticked?: string[]; titles?: Record<string, string> }[] | undefined;
  /** The owner chose "Release by itself", and "Open pull requests instead of merging" (both off unless a test says so). */
  releaseByItself = false;
  pullRequests = false;
  /** What Codex's own files say its limits are. */
  codexUsage: { label: string; usedPercent: number; resetsAt?: number }[] | undefined;
  /** Tests run with cards unless they set this to 'auto' (the product's default). */
  permissions: 'auto' | 'ask' = 'ask';
  /** Settings › Chats: a chat left untouched this long counts as done (0: never). Read each time, as the product does. */
  chatsDoneAfterMs = 0;
  /** What each agent's file asks for (model, effort, mode, read-only). */
  /** The specs a workflow's sign-off stage marked as agreed. */
  readonly agreed: string[] = [];
  /** The workflows a chat can start, when a test has any. */
  workflows: import('../workflows/Workflows').WorkflowDef[] = [];
  /** A slice's acceptance items and the ruling on them, when a test has a spec. */
  acceptance?: ConstructorParameters<typeof Runtime>[0]['acceptance'];
  specApproved?: (input: { root: string; specPath: string; specText: string }) => void;
  /** Writes an accepted suggestion, when a test has somewhere to write it. */
  applyProposal?: (proposal: { kind: string; topic: string | null; title: string | null; text: string; agent: string }) => Promise<string | null>;
  /** The host's side of knowledge upkeep, when a test has knowledge to keep up. */
  upkeepHost?: UpkeepHost;
  /** What the resolver would find for a task, when a test has knowledge to give. */
  taskKnowledge?: (input: { session: { agentName: string }; taskText: string; role: string }) => TaskKnowledge[];
  nextRouteFor?: (session: { agentName: string; runner: Record<string, unknown> | null }, tried?: { runner: string; model?: string }[]) => NextRoute | undefined;
  /** Where a chat runs when the owner picks another AI tool for it: here any tool, on the scripted runner. */
  routeTo?: (session: { agentName: string }, runner: string, model: string | undefined) => SessionRoute | undefined = (session, runner, model) => ({ runner, runnerKind: runner === 'Antigravity' ? 'antigravity' : 'generic', model, why: `You moved ${session.agentName} to ${runner}.`, tag: 'moved' });
  routeFor?: (agentName: string, need: { differFromSession?: string; secondOpinion?: boolean; /** The size of the check it is part of, for a reviewer (D.7: its effort follows it). */ tier?: Tier; round?: number }) => SessionRoute | undefined;
  /** Keep Relay's own record of folders that are not in git, as the product does. */
  records = false;
  settings: Record<string, { model?: string; effort?: string; access?: 'read' | 'auto' | 'ask'; readOnly?: boolean }> = {};
  limits: { maxDepth?: number; maxParallel?: number } = {};
  /** What a slice's plan says of how it is built: here its reviewer is Critic unless a test says otherwise. */
  slicePlan: (cwd: string, specPath: string) => { title?: string; outcome?: string; lanes: string[]; reviewers: string[]; reverts?: string; restoreData?: string } | undefined = () => ({ lanes: [], reviewers: ['Critic'] });
  /** What a project says about its paths, for the size of a check. */
  riskRules: (project: string) => import('../review/risk').RiskRules = () => ({});
  /** Reviewers a path rule requires for a set of changed files. */
  requiredReviewers: (files: string[]) => { agent: string; reason: string }[] = () => [];
  /** What listens on each port of "this computer", for a product's start. */
  ports: Record<number, { pid: string; command: string }> = {};
  /** Ports whose product's address does not answer (`addressAnswers`). */
  silent = new Set<number>();
  /** How long a refresh of the running product after a merge waits for more merges (5 s when not set). */
  refreshTiming: { settleMs?: number; answerMs?: number } | undefined;
  roadmap = 'Milestone v1: 2 slices';
  /** Set to script what project commands (setup, the check) do, instead of running them. */
  commands: CommandRunner | undefined;
  /** The app-wide test slots, when a test has them (two worlds may share one, as two engines share the main process's). */
  testSlots: ConstructorParameters<typeof Runtime>[0]['testSlots'];
  /** Start no AI tool by itself until the owner sends a message (RELAY_NO_PROBE=1). */
  quiet = false;
  /** The AI tool a session's agent is started on now, when a test moves an agent to another tool (`launchKindFor`). */
  launchKind: ((session: Session) => string | undefined) | undefined;
  /** What starts processes, when a test counts them. */
  spawner: ConstructorParameters<typeof Runtime>[0]['spawner'];
  /** Where agents' profile roots are made, when a test has one (a folder of this world's). */
  profilesHome: string | undefined;
  /** The Relay home this world's runtime is, when a test has two (left out: the run's own, `RELAY_HOME`). */
  relayHome: string | undefined;

  /** Opens a runtime on this world's database file; opening twice in a row is "a restart". Its runner is the scripted fake. */
  open(): Runtime {
    const useInProcess = !this.realAgentProcesses && !this.spawner && !this.profilesHome && !this.relayHome;
    const realSpawner = new NodeProcessSpawner();
    const realInspector = new NodeProcessInspector();
    const fakes = this.inProcessFakes;
    const spawner: ProcessSpawner | undefined = useInProcess
      ? {
          spawn: (spec) => {
            if (spec.command === process.execPath && spec.args[0] === FAKE_AGENT_SCRIPT && !spec.args.includes('--fail-start')) {
              const pid = ++nextFakePid;
              const fake = spawnInProcessFakeAgent(spec, pid);
              fakes.set(pid, fake);
              return fake.handle;
            }
            return realSpawner.spawn(spec);
          },
        }
      : this.spawner;
    const inspector: ProcessInspector | undefined = useInProcess
      ? {
          inspect: (pid) => {
            if (pid >= FAKE_PID_BASE) {
              const fake = fakes.get(pid);
              return fake?.alive() ? { startedAt: fake.startedAt, command: fake.command } : undefined;
            }
            return realInspector.inspect(pid);
          },
          groupAlive: (pid) => (pid >= FAKE_PID_BASE ? (fakes.get(pid)?.alive() ?? false) : realInspector.groupAlive(pid)),
          kill: (pid, signal) => (pid >= FAKE_PID_BASE ? (fakes.get(pid)?.kill(signal) ?? false) : realInspector.kill(pid, signal)),
          killOne: (pid, signal) => (pid >= FAKE_PID_BASE ? (fakes.get(pid)?.kill(signal) ?? false) : realInspector.killOne(pid, signal)),
          strays: (pid) => (pid >= FAKE_PID_BASE ? [] : realInspector.strays(pid)),
          straysAsync: async (pid) => (pid >= FAKE_PID_BASE ? [] : realInspector.straysAsync(pid)),
          browsers: (home, copies) => realInspector.browsers(home, copies),
          browsersAsync: (home, copies) => realInspector.browsersAsync(home, copies),
          carriesHome: (pid, home) => {
            if (pid >= FAKE_PID_BASE) {
              const fake = fakes.get(pid);
              const stamped = fake?.env[STARTED_BY];
              return stamped ? stamped === home : undefined;
            }
            return realInspector.carriesHome(pid, home);
          },
        }
      : undefined;

    const runtime = new Runtime({
      storePath: this.storePath,
      clock: this.clock,
      quiet: this.quiet,
      spawner,
      inspector,
      profilesHome: this.profilesHome,
      relayHome: this.relayHome,
      ids: this.ids,
      log: this.log,
      launchFor: (session) => {
        const agent = this.agents[session.agentName] ?? {};
        const preset = (name: string, steps: Record<string, unknown>[] | undefined) => (steps ? [`--${name}=${Buffer.from(JSON.stringify(steps)).toString('base64')}`] : []);
        return {
          command: process.execPath,
          args: [FAKE_AGENT_SCRIPT, ...this.fakeArgs, ...preset('on-dispatch', agent.onDispatch), ...preset('on-mail', agent.onMail)],
          shell: 'none',
        };
      },
      agents: () => Object.entries(this.agents).map(([name, agent]) => ({ name, runnerKind: 'generic', handoffs: agent.handoffs, maxRounds: agent.maxRounds, ...(name === this.inCharge ? { isDefault: true } : {}) })),
      launchKindFor: (session) => this.launchKind?.(session),
      knowledgeFor: () => this.packs,
      knowledgeUpkeep: this.upkeepHost,
      acceptance: this.acceptance,
      workflowsFor: () => this.workflows,
      agreeSpec: (input) => (this.agreed.push(input.specPath), undefined),
      specApproved: (input) => this.specApproved?.(input),
      applyProposal: this.applyProposal,
      knowledgeForTask: this.taskKnowledge ? async (input) => this.taskKnowledge?.(input) ?? [] : undefined,
      mcpServer: { script: path.join(__dirname, '..', '..', 'mcp', 'server.js'), command: process.execPath },
      limits: this.limits,
      worktreesHome: path.join(this.dir, 'worktrees'),
      backupsOf: () => path.join(this.dir, 'backups'),
      portOwner: async (port) => this.ports[port],
      // (a product the scripted commands start answers at once, unless a test says its address is silent)
      addressAnswers: async (url) => !this.silent.has(Number(/:(\d+)/.exec(url.replace(/^\w+:\/\//, ''))?.[1] ?? 0)),
      readFailedStarts: false,
      refreshTiming: this.refreshTiming,
      recordsHome: this.records ? path.join(this.dir, 'records') : undefined,
      commands: this.commands,
      testSlots: this.testSlots,
      commandShell: 'none',
      requiredReviewersFor: (files) => this.requiredReviewers(files),
      slicePlan: (cwd, specPath) => this.slicePlan(cwd, specPath),
      // (never the owner's own: a test writes this one when it is about Antigravity's setting)
      antigravitySettings: path.join(this.dir, 'antigravity-settings.json'),
      riskRules: (project) => this.riskRules(project),
      roadmapStatus: () => this.roadmap,
      preambleFor: () => this.preamble,
      settingsFor: (session) => this.settings[session.agentName],
      routeFor: (agentName, need) => this.routeFor?.(agentName, need),
      nextRouteFor: (session, tried) => this.nextRouteFor?.(session, tried),
      routeTo: (session, runner, model) => this.routeTo?.(session, runner, model),
      permissions: () => this.permissions,
      chatsDoneAfterMs: () => this.chatsDoneAfterMs,
      autoMerge: () => this.autoMerge,
      releaseByItself: () => this.releaseByItself,
      pullRequestMode: () => this.pullRequests,
      roadmapFor: () => this.milestones,
      continueAfterRestart: this.continueAfterRestart,
      runnerCommandFor: (kind) => (kind === 'antigravity' ? 'agy' : undefined),
      readCodexUsage: async () => this.codexUsage,
      timing: { stopGraceMs: 300, termGraceMs: 400, killGraceMs: 400, pollMs: 5, resumeBusyWaitMs: this.resumeBusyWaitMs, usageQuietMs: this.usageQuietMs, storeQuietMs: this.storeQuietMs, upkeepRetryMs: this.upkeepRetryMs, pipeline: this.pipelineTiming },
    });
    this.opened.push(runtime);
    return runtime;
  }

  warnings(event: string): LogFacts[] {
    return this.logged.filter((line) => line.level === 'warn' && line.event === event).map((line) => line.facts);
  }

  events(event: string): LogFacts[] {
    return this.logged.filter((line) => line.event === event).map((line) => line.facts);
  }

  /** Opens a runtime and starts its tool server, as the host does. */
  async start(): Promise<Runtime> {
    const runtime = this.open();
    await runtime.start();
    return runtime;
  }

  /** Closes every runtime this world opened, and the runners they started. */
  async shutdown(): Promise<void> {
    for (const runtime of this.opened.splice(0)) {
      await runtime.shutdown().catch(() => undefined);
    }
    this.dispose();
  }

  dispose(): void {
    for (const runtime of this.opened) {
      runtime.close();
    }
    for (const fake of this.inProcessFakes.values()) {
      fake.kill('SIGKILL');
    }
    this.inProcessFakes.clear();
    // (a process a test started may still be writing as it goes: the folder is tried again, not left to fail the test after it)
    fs.rmSync(this.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

/** Project commands that do not run: each call takes the next scripted result (the last one repeats). */
export class ScriptedCommands implements CommandRunner {
  readonly calls: { cwd: string; command: string }[] = [];
  /** The environment each call added, in the same order. */
  readonly envs: (Record<string, string> | undefined)[] = [];
  constructor(private readonly results: { code: number | null; tail?: string; timedOut?: boolean }[]) {}
  async run(input: { cwd: string; command: string; env?: Record<string, string> }) {
    this.calls.push({ cwd: input.cwd, command: input.command });
    this.envs.push(input.env);
    const result = this.results[Math.min(this.calls.length - 1, this.results.length - 1)];
    return { code: result.code, timedOut: result.timedOut ?? false, tail: result.tail ?? '' };
  }
}
