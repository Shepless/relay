// Test-only: never imported by a program. The assembled engine the delivery exit gate (M40/11) and the M43 resilience
// gate drive: the real `Worktrees` + `worktree-setup`, `liveAdapters`, `MergeQueue`, `WorkflowRunner`,
// `PipelineCoordinator`, `ToolServer`, `ChatRunner`, `WakeScheduler` and the `worker_read`, `task_done` and `verdict` tools, on a real temp git repository,
// with a fast in-memory ACP runner whose every turn is answered by the test's `onTurn`.
import { seedPrimaryLead } from '../views/fixture';
import { isModelStepType, type Workflow, type WorkflowStep } from '@relay-v3/contract';
import { BlobStore, openProjectDatabase, writeProjectChecks, type SqlConnection } from '@relay-v3/storage';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { mockRunner, toolTokenOf } from '../acp/fixture';
import type { AcpSessionOptions, RelayMcp } from '../acp/session';
import { ChatRunner, ToolServer, verdictTool, WakeScheduler, Worktrees } from '../index';
import { subscription } from '../routing/fixture';
import type { ToolCaller, ToolOutcome } from '../tools/server';
import { taskDoneTool } from '../tools/task-done';
import { workerReadTool } from '../tools/worker-read';
import { ChatQueue } from '../views/chat-queue';
import { projectHandlers } from '../views/project-handlers';
import { wakeDelivery } from '../views/chat-writes';
import type { LeaseClient, Snapshots } from '../views/session';
import { liveAdapters } from './adapters';
import { PipelineCoordinator } from './coordinator';
import { workflow } from './fixture';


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
    conn, blobs, worktrees, snapshots, onMail: (sessionId) => scheduler.notify(sessionId), ...adapters,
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
