// Test-only: never imported by a program. The assembled engine the delivery exit gate (M40/11) and the M43 resilience
// gate drive: the real `Worktrees` + `worktree-setup`, `liveAdapters`, `MergeQueue`, `WorkflowRunner`,
// `PipelineCoordinator`, `ToolServer`, `ChatRunner`, `WakeScheduler` and the `worker_read`, `task_done` and `verdict` tools, on a real temp git repository,
// with a fast in-memory ACP runner whose every turn is answered by the test's `onTurn`.
import { vi, type TestContext } from 'vitest';
import { randomUUID } from 'node:crypto';
import { ArchitectureService } from '../architecture/service';
import { activeReviews, setArchitectureEnabled, setAuditSchedule } from '../architecture/store';
import { EventDispatcher } from '../events/dispatcher';
import { listeners } from '../events/listeners';
import type { Listeners } from '../events/subscription';
import { fakeGitHub, tempRepo, testWorktrees } from '../git/fixture';
import { LEAD_CHAT, seedPrimaryLead } from '../views/fixture';
import { isModelStepType, serverToEngine, type RunId, type TriggerId, type Workflow, type WorkflowStep } from '@relay-v3/contract';
import { BlobStore, DomainEventsStore, openGlobalStore, openProjectDatabase, writeProjectChecks, type GlobalStore, type SqlConnection } from '@relay-v3/storage';
import { appendFileSync, mkdirSync, writeFileSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { mockRunner, toolTokenOf } from '../acp/fixture';
import type { AcpSessionOptions, RelayMcp } from '../acp/session';
import { ChatRunner, ToolServer, verdictTool, WakeScheduler, Worktrees } from '../index';
import { subscription } from '../routing/fixture';
import type { ToolCaller, ToolOutcome } from '../tools/server';
import { composeTools } from '../tools/actions';
import { pipelineTools, type PipelineToolPlaces } from '../tools/pipeline-tools';
import { HostBridge } from '../tools/preview';
import { taskDoneTool } from '../tools/task-done';
import { workerReadTool } from '../tools/worker-read';
import { ChatQueue } from '../views/chat-queue';
import { projectHandlers } from '../views/project-handlers';
import { wakeDelivery } from '../views/chat-writes';
import { EngineSession, type LeaseClient, type Snapshots, type EngineSessionOptions } from '../views/session';
import { liveAdapters } from './adapters';
import { PipelineCoordinator } from './coordinator';
import { reserveHandover } from '../views/handover-cutover';
import { TriggerEngine } from './triggers';
import { idleMergeQueue, scriptedAdapters, testClock, testProject, workflow } from './fixture';


export const OPUS = { runner: 'claude', model: 'opus' } as const;
const GEMINI = { runner: 'claude', model: 'gemini' } as const;
const CATALOG = [OPUS, GEMINI].map((slot) => ({ ...slot, available: true }));
const LEAD_CALLER: ToolCaller = { role: 'lead', sessionId: 'lead', dispatchId: null };

interface TurnContext {
  readonly cwd: string;
  readonly prompt: string;
  readonly token: string;
  say(text: string): void;
  callTool(name: string, args: unknown): Promise<ToolOutcome>;
}

type TurnHandler = (ctx: TurnContext) => Promise<void> | void;

interface AssembledEngine {
  readonly conn: SqlConnection;
  readonly blobs: BlobStore;
  readonly worktrees: Worktrees;
  readonly tools: ToolServer;
  readonly chat: ChatRunner;
  readonly queue: ChatQueue;
  readonly scheduler: WakeScheduler;
  readonly coordinator: PipelineCoordinator;
  readonly leadToken: string;
  close(): Promise<void>;
  crashClose(): void;
}

const ADD_RUN = "INSERT INTO runs (id, trigger_id, objective, pipeline_json, state, created_at, updated_at) VALUES (?, ?, ?, '{}', 'running', ?, ?)";
/** The playbook runner a trigger starts runs on: each run a plain `runs` row, left open. */
export const openRuns = (conn: SqlConnection, at: number) => ({
  runTriggered: ({ objective, triggerId, onInserted }: { objective: string; triggerId: TriggerId; onInserted: (runId: RunId, at: number) => void }) => {
    const runId = randomUUID() as RunId;
    const insert = () => {
      conn.prepare(ADD_RUN).run(runId, triggerId, objective, at, at);
      onInserted(runId, at);
      conn.changed('runs', runId);
    };
    if (conn.db.isTransaction) insert();
    else conn.transaction(insert);
    return { runId };
  },
});

// `structure` answers the Structure pass of a Deep audit; other passes read `findings`.
export const NO_QUALITY = JSON.stringify({ findings: [], approaches: [], structure: [] });
export const webRoles = [{ id: 'web', name: 'Web', partId: 'packages/web', paths: ['packages/web/src/screens/Home.ts'] }];
export const DRAWN_MAP = JSON.stringify({ systemSummary: 'Shows pages.', roles: webRoles });
/** The complete envelope a Reader owes: every receipt, the claims about its own files and a verdict per earlier finding. */
export function readerReply(prompt: string, text = NO_QUALITY, status = 'still_present'): string {
  let json: { findings?: { path: string }[]; approaches?: { files: string[] }[] };
  try { json = JSON.parse(text) as typeof json; } catch { return text; }
  const owns = (path: string): boolean => prompt.includes(`=== file ${JSON.stringify(path)}`);
  const earlier = prompt.split('\nEarlier findings:\n')[1]?.split(/\n(?!- id=)/)[0] ?? '';
  return JSON.stringify({
    receipts: [...prompt.matchAll(/^receipt: (\S+)$/gm)].map((match) => match[1]),
    bugs: (json.findings ?? []).filter(({ path }) => owns(path)),
    structure: [],
    approaches: (json.approaches ?? []).filter(({ files }) => files.every(owns)),
    priorVerdicts: [...earlier.matchAll(/^- id="([^"]+)"/gm)].map((match) => ({ id: match[1], status })),
  });
}

/** Keeps everything the synthesis pass was offered. */
export const synthesisReply = (prompt: string): string => JSON.stringify({
  keepFindings: [...prompt.matchAll(/^(F\d+) /gm)].map((match) => match[1]),
  keepApproaches: [...prompt.matchAll(/^(A\d+) /gm)].map((match) => match[1]),
  duplicates: [], reject: [],
});

/** The reply of any pass of a clean audit. */
export const cleanReply = ({ pass, prompt }: { readonly pass: string; readonly prompt: string }): string => {
  if (pass === 'map') return DRAWN_MAP;
  if (pass === 'reader') return readerReply(prompt);
  return pass === 'synthesis' ? synthesisReply(prompt) : NO_QUALITY;
};

/** The context window `model` reported in an earlier turn; a Deep audit cannot size a Reader without one. */
export function knownWindow(conn: SqlConnection, runner = 'claude', model = 'opus', size = 200_000): void {
  conn.db.prepare(`INSERT OR IGNORE INTO sessions (id, agent_name, runner_kind, model_id, state, created_at, updated_at)
    VALUES ('window-seed', 'Seed', 'claude', 'opus', 'closed', 1, 1)`).run();
  conn.db.prepare(`INSERT INTO turns (session_id, ordinal, source, state, runner_kind, model_id, context_size, created_at)
    VALUES ('window-seed', (SELECT count(*) + 1 FROM turns), 'system', 'done', ?, ?, ?, 1)`).run(runner, model, size);
}

export const architectSnapshots = () => ({ config: { settings: { leadDefault: { runner: 'claude', model: 'opus' } } }, workflows: null, quota: null } as const);

export async function dispatchPending(conn: ReturnType<typeof openProjectDatabase>, blobs: BlobStore, routes: Listeners) {
  const dispatcher = new EventDispatcher(conn, blobs, routes);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    dispatcher.start();
    await vi.advanceTimersByTimeAsync(1);
    await dispatcher.drain();
  } finally {
    vi.useRealTimers();
  }
}

export function scheduledAudit(conn: ReturnType<typeof openProjectDatabase>, root: string, repoDir: string, blobs: BlobStore,
  event: 'milestone_completed' | 'release_shipped' | 'after_merge') {
  setArchitectureEnabled(conn, true);
  setAuditSchedule(conn, { mode: 'event', event }, 12);
  knownWindow(conn);
  return auditEngine(conn, root, repoDir, blobs);
}

export function auditEngine(conn: ReturnType<typeof openProjectDatabase>, root: string, repoDir: string, blobs: BlobStore, record = false) {
  const architecture = new ArchitectureService({
    conn, repoDir, blobs, worktrees: testWorktrees(conn, root, repoDir), snapshots: architectSnapshots,
    analyzeRunner: async request => {
      if (record) {
        const reviews = activeReviews(conn);
        appendFileSync(join(root, 'analysis.log'), JSON.stringify([reviews.map(row => row.runId), request.pass]) + '\n');
      }
      return { model: null, text: cleanReply(request) };
    },
  });
  const routes = listeners(conn, blobs, architecture);
  return { architecture, routes };
}

export function pipelineFacts(conn: SqlConnection) {
  return conn.prepare(`SELECT kind, subject, json_extract(payload_json, '$.scope') AS scope
    FROM domain_events ORDER BY sequence`).all();
}

// Capture what a reader sees at the first qualifying commit, before a later write can hide a partial result.
export function firstSliceCommit<T>(conn: ReturnType<typeof openProjectDatabase>, read: () => T | undefined): () => T | undefined {
  let snapshot: T | undefined;
  const stop = conn.onChange(({ table }) => {
    if (table !== 'slices') return;
    snapshot = read();
    if (snapshot !== undefined) stop();
  });
  return () => snapshot;
}

export async function waitUntil(ready: () => boolean, timeoutMs = 12_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

export function writeIn(dir: string, relPath: string, content: string): void {
  mkdirSync(dirname(join(dir, relPath)), { recursive: true });
  writeFileSync(join(dir, relPath), content);
}

/** The ToolServer token `session/new`'s `mcpServers` payload hands over (through its token file). */
function tokenFromNew(params: unknown): string {
  const servers = (params as { mcpServers?: { env?: { name: string; value: string }[] }[] })?.mcpServers ?? [];
  for (const server of servers) {
    const found = toolTokenOf(server.env);
    if (found !== '') return found;
  }
  return '';
}

export function twoFamilyFlow(slug: 'docs' | 'feature', stepOverrides: Record<string, Partial<WorkflowStep>> = {}): Workflow {
  const base = workflow(slug);
  return {
    ...base,
    steps: base.steps.map((step) => ({
      ...step,
      models: isModelStepType(step.step_type) ? [OPUS, GEMINI] : [],
      ...stepOverrides[step.step_name],
    })),
  };
}

export function seedProject(conn: SqlConnection, checkCommand: string | null = null): void {
  conn.db.exec(`INSERT OR IGNORE INTO milestones (id, title, position, created_at, updated_at) VALUES ('m1', 'Delivery', 1, 1, 1);
    INSERT OR IGNORE INTO decisions (id, milestone_id, n, sentence, reason, created_at) VALUES ('d1', 'm1', 1, 'Clean delivery', 'Exit gate', 1);`);
  seedPrimaryLead(conn, 'lead', { model: 'opus' });
  if (checkCommand !== null) conn.transaction(() => writeProjectChecks(conn, [{ cwd: '.', command: checkCommand }]));
}

export function addPlannedSlice(conn: SqlConnection, id: string, kind: 'docs' | 'feature', spec = 'Deliver cleanly.'): void {
  conn.prepare(`INSERT INTO slices (id, milestone_id, title, position, slice_kind, workflow_slug, spec_markdown, state, created_at, updated_at)
    VALUES (?, 'm1', ?, (SELECT count(*) FROM slices) + 1, ?, ?, ?, 'planned', 1, 1)`).run(id, `Slice ${id}`, kind, kind, spec);
}

export function assembleEngine(options: {
  readonly root: string;
  readonly repo: string;
  readonly dbPath?: string;
  readonly workflows?: readonly Workflow[];
  readonly runnerPid?: () => number | undefined;
  /** Leases for the pipeline's own steps (`agent` turns, `test` checks): their budgets contain what the steps run. */
  readonly pipelineLeases?: LeaseClient;
  readonly onTurn: TurnHandler;
}): AssembledEngine {
  const conn = openProjectDatabase(options.dbPath ?? join(options.root, 'project.db'));
  conn.db.exec('PRAGMA synchronous = OFF');
  const blobs = new BlobStore(join(options.root, 'blobs'));
  const worktrees = new Worktrees(conn, { repoDir: options.repo, mainBranch: 'main', worktreeRoot: join(options.root, 'worktrees'), toolsRoot: join(options.root, 'environments') });
  const flows = options.workflows ?? [twoFamilyFlow('docs'), twoFamilyFlow('feature')];
  const snapshots = (): Snapshots => ({
    workflows: { workflows: flows, catalog: CATALOG },
    quota: { subscriptions: [subscription('claude', 0)] },
    config: null,
  });

  let nextSession = 1;
  const spawn: AcpSessionOptions['spawn'] = () => {
    let cwd = options.repo;
    let token = '';
    const sessionNum = nextSession++;
    const runner = mockRunner(0, {
      notification: () => undefined,
      request: async (method, params) => {
        if (method === 'initialize') return { agentCapabilities: { loadSession: true } };
        if (method === 'session/new') {
          cwd = (params as { cwd: string }).cwd;
          token = tokenFromNew(params);
          return { sessionId: `t-${sessionNum}`, configOptions: [{ id: 'model', category: 'model' }] };
        }
        if (method !== 'session/prompt') return {};
        const prompt = (params as { prompt: { text: string }[] }).prompt[0]?.text ?? '';
        const say = (text: string): void => {
          runner.peer.notify('session/update', { sessionId: `t-${sessionNum}`, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } });
        };
        await options.onTurn({ cwd, prompt, token, say, callTool: (name, args) => tools.call(token, name, args) });
        return { stopReason: 'end_turn', usage: { inputTokens: 12, outputTokens: 18 } };
      },
    });
    return { ...runner.child, pid: options.runnerPid?.() };
  };

  const mcp: RelayMcp = {
    get server(): ToolServer { return tools; },
    url: 'http://127.0.0.1:1',
    mcpCommand: ['relay-mcp'],
  };
  const chat = new ChatRunner({
    conn, blobs, spawn, cwd: options.repo,
    subscriptions: () => snapshots().quota?.subscriptions ?? null,
    tools: mcp, defaultRoute: () => OPUS,
    onIdle: (sessionId) => scheduler.notify(sessionId),
  });
  const queue = new ChatQueue(conn, blobs, Date.now);
  const scheduler = new WakeScheduler(conn, { busy: (id) => chat.busy(id), deliver: wakeDelivery(conn, queue, chat) }, blobs);
  const tools = new ToolServer({ worker_read: workerReadTool({ conn, blobs, pipeline: projectHandlers(conn, Date.now, blobs) }), task_done: taskDoneTool(conn, Date.now), verdict: verdictTool(conn) });
  const leadToken = tools.grant(LEAD_CALLER);
  const adapters = liveAdapters({
    conn, blobs, worktrees, spawn, tools: mcp, snapshots, now: Date.now, recordsDir: join(options.root, 'records'),
    deployment: () => Promise.resolve({ integrationKey: 'relay', mode: 'none' }),
    ...(options.pipelineLeases ? { leases: options.pipelineLeases } : {}),
  });
  const coordinator = new PipelineCoordinator({
    conn, blobs, worktrees, snapshots, ...adapters,
  });
  return {
    conn, blobs, worktrees, tools, chat, queue, scheduler, coordinator, leadToken,
    async close() {
      scheduler.close();
      await coordinator.close();
      await chat.close();
      if (conn.db.isOpen) conn.db.close();
    },
    crashClose() {
      scheduler.close();
      if (conn.db.isOpen) conn.db.close();
    },
  };
}

interface RoutingStores {
  readonly root: string;
  readonly repo: string;
  readonly blobs: BlobStore;
  readonly clock: ReturnType<typeof testClock>;
  readonly conn: ReturnType<typeof openProjectDatabase>;
  readonly hostConn: SqlConnection;
  readonly host: GlobalStore;
  restartHost(): void;
  restartProject(): ReturnType<typeof openProjectDatabase>;
}

/** Reopen the last committed state without a drain, final hint or implicit ACK. */
export function routingStores({ onTestFinished }: TestContext): RoutingStores {
  const { root, repo, cleanup } = tempRepo();
  const clock = testClock();
  const path = join(root, 'project.db');
  const openHost = () => openGlobalStore(join(root, 'global.db'), clock.now);
  let host = openHost();
  let conn = testProject(path);
  const blobs = new BlobStore(join(root, 'blobs'));
  host.store.projects.add({ id: 'p1', name: 'One', path: repo, position: 0 });
  onTestFinished(() => {
    if (conn.db.isOpen) conn.db.close();
    if (host.conn.db.isOpen) host.conn.db.close();
    cleanup();
  });
  return {
    root, repo, blobs, clock,
    get conn() { return conn; },
    get hostConn() { return host.conn; },
    get host() { return host.store; },
    restartHost() {
      host.conn.db.close();
      host = openHost();
    },
    restartProject() {
      conn.db.close();
      conn = openProjectDatabase(path, clock.now);
      return conn;
    },
  };
}

export function leadInbox(places: Pick<PipelineToolPlaces, 'conn' | 'repoDir' | 'recordsDir' | 'blobs' | 'now' | 'projectId' | 'hostInbox'>) {
  const tools = composeTools(pipelineTools({
    ...places, pipeline: {} as never, chats: {} as never, host: async () => { throw new Error('Unexpected host operation'); },
  }));
  return async (after?: unknown) => tools.chat!({ action: 'inbox', after }, { ...LEAD_CALLER, sessionId: LEAD_CHAT });
}

/** The server test drives the actual tool across IPC, keeping both package boundaries intact. */
function serveLeadInbox(root: string, at: number) {
  const projects = new Map<string, ReturnType<typeof testProject>>();
  const bridge = new HostBridge(frame => process.send!(frame));
  process.on('message', async (request: { type: string; projectId: string; after?: unknown }) => {
    if (request.type === 'host.answer') {
      const reply = serverToEngine.parse(request);
      if (reply.type === 'host.answer') bridge.receive(reply);
      return;
    }
    const { projectId, after } = request;
    if (projectId !== 'p1' && projectId !== 'p-b') throw new Error('Unknown Inbox project');
    let conn = projects.get(projectId);
    if (!conn) {
      conn = testProject();
      seedPrimaryLead(conn, LEAD_CHAT);
      projects.set(projectId, conn);
    }
    const read = leadInbox({ conn, blobs: new BlobStore(join(root, projectId)), repoDir: root, recordsDir: root,
      projectId, now: () => at, hostInbox: input => bridge.host('host.inbox', input) });
    process.send!({ type: 'result', page: await read(after) });
  });
  process.once('disconnect', () => {
    bridge.close(new Error('Host disconnected'));
    for (const conn of projects.values()) conn.db.close();
  });
}

export function pullSession(root: string, now: () => number, send: EngineSessionOptions['send'], beforeDrive?: () => void) {
  const conn = openProjectDatabase(join(root, 'project.db'), now);
  const blobs = new BlobStore(join(root, 'blobs'));
  const worktrees = testWorktrees(conn, root, join(root, 'repo'));
  class StopAtCommit extends PipelineCoordinator {
    override readonly pullRequestsMerged = () => beforeDrive!();
  }
  const Coordinator = beforeDrive ? StopAtCommit : PipelineCoordinator;
  const pipeline = new Coordinator({
    conn, blobs, worktrees, now, steps: scriptedAdapters().adapters, mergeQueue: idleMergeQueue(),
    snapshots: () => ({ workflows: null, quota: null, config: null }), settled: async () => undefined,
    milestoneLanding: { conn, worktrees, now, run: fakeGitHub(() => undefined).run,
      retest: async () => { throw new Error('Unexpected retest'); } },
    release: {
      notes: async () => { throw new Error('Unexpected notes'); },
      check: async () => { throw new Error('Unexpected check'); },
      publish: { publish: async () => { throw new Error('Unexpected publish'); } },
    },
  });
  return new EngineSession({ conn, blobs, now, send, pipeline, githubRepo: 'o/r', version: '3.0.0', onClosed: () => undefined });
}

type Boundary = 'before hint' | 'host commit' | 'before ACK' | 'after ACK' | 'before drive' | 'before acceptance' | 'published' | 'handover';

/** Runs only in the disposable child. A synchronous marker distinguishes the intended kill from a timeout. */
export async function runRoutingChild(root: string, at: number, boundary: Boundary | 'inbox') {
  if (boundary === 'inbox') return serveLeadInbox(root, at);
  const now = () => at;
  const stop = () => {
    writeSync(1, boundary);
    process.kill(process.pid, 'SIGKILL');
  };
  if (boundary === 'host commit') {
    const { store } = openGlobalStore(join(root, 'global.db'), now);
    const preview = { projectId: 'p1', url: null, pinned: false, config: null, lastActiveAt: 1 };
    // The first failure predates trigger activation. Both belong to the ACK, only the second starts a run.
    for (const occurredAt of [at - 1, at]) {
      store.previews.save({ ...preview, state: 'running' });
      store.previews.save({ ...preview, state: 'failed' }, { occurredAt, detail: 'web exited' });
    }
    return stop();
  }

  if (boundary === 'before drive') {
    const { store } = openGlobalStore(join(root, 'global.db'), now);
    const { repo, prNumber, generation } = store.pendingHandoffs.claimPulls()[0]!;
    const session = pullSession(root, now, message => {
      if (message.type === 'handoff.pullAck') throw new Error('ACK before landing');
    }, stop);
    return session.receive({ type: 'handoff.pull', repo, prNumber, generation });
  }
  const conn = openProjectDatabase(join(root, 'project.db'), now);
  const blobs = new BlobStore(join(root, 'blobs'));
  switch (boundary) {
    case 'before hint':
      conn.prepare(`INSERT INTO workflow_triggers (id, workflow_slug, objective, event_kind, created_at, updated_at)
        VALUES ('t', 'research', 'Investigate', 'preview_unhealthy', ?, ?)`).run(at, at);
      return stop();
    case 'before ACK':
    case 'after ACK': {
      const { store } = openGlobalStore(join(root, 'global.db'), now);
      const page = store.pendingHandoffs.claimPreviews()!;
      new TriggerEngine({ conn, workflows: () => [workflow('research')], playbooks: openRuns(conn, at), now });
      const session = new EngineSession({ conn, blobs, now, version: '3.0.0', onClosed: () => undefined, send(message) {
        if (message.type !== 'handoff.previewsAck') return;
        if (message.through !== page.failures.at(-1)!.sequence || page.attempt !== (boundary === 'before ACK' ? 1 : 2)) {
          throw new Error('Unexpected preview prefix or attempt');
        }
        if (boundary === 'after ACK' && !store.pendingHandoffs.acknowledgePreviews(page.projectId, message.through)) {
          throw new Error('Rejected preview ACK');
        }
        stop();
      } });
      return session.receive({ type: 'handoff.previews', failures: page.failures });
    }
    case 'handover':
      reserveHandover(conn, { sessionId: LEAD_CHAT, requestId: 'transfer', previousRequestId: null, draftRevision: 0,
        busy: () => false, readBlob: hash => blobs.read(hash), now: at });
      return stop();
    case 'before acceptance':
    case 'published':
      return runAuditChild(conn, root, blobs, at, boundary, stop);
  }
}

async function runAuditChild(
  conn: ReturnType<typeof openProjectDatabase>, root: string, blobs: BlobStore, at: number,
  boundary: 'before acceptance' | 'published', stop: () => void,
) {
  const { routes } = auditEngine(conn, root, join(root, 'repo'), blobs, true);
  const events = new DomainEventsStore(conn, blobs);
  const [due] = events.due('audit:release_shipped', at);
  const route = routes.get('audit:release_shipped')!;
  const claim = conn.transaction(() => events.claim(due!, at, route.revision(due!.destination)))!;
  const accept = await route.prepare({ ...claim, fact: events.read(claim.eventId)!, signal: new AbortController().signal });
  if (typeof accept !== 'function') throw new Error('Expected audit admission');
  if (boundary === 'before acceptance') return stop();
  conn.onChange(({ table }) => {
    if (table === 'architecture_snapshots' && conn.prepare("SELECT 1 FROM lead_background WHERE json_extract(detail, '$.published') IS NOT NULL").get()) stop();
  });
  conn.transaction(() => events.settle(claim, at, accept()));
}
