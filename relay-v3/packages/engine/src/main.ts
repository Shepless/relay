// The `relay-engine` program: owns its project's `project.db`, answers the server over IPC through one
// `EngineSession`, runs its chats live through the installed AI tools (each given relay-mcp, which reaches this
// engine's ToolServer and every Lead tool on loopback), builds and releases its slices live through one `PipelineCoordinator`, and exits once the session has drained, ended every runner, closed the
// database and stopped listening.
import type { EngineToServer } from '@relay-v3/contract';
import { BlobStore, openProjectDatabase, RoadmapExporter } from '@relay-v3/storage';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { currentBranch } from './git/git';
import { placeWorktrees } from './git/worktrees';
import { ChatRunner, defaultLeadRoute, EngineSession, parseEngineArgs, relayMcpCommand, serveLoopback, spawnRunner, ToolServer, verdictTool, WakeScheduler, Worktrees } from './index';
import { promptAssembler } from './knowledge/deliver';
import { liveAdapters } from './pipeline/adapters';
import { PipelineCoordinator } from './pipeline/coordinator';
import { acquireProjectLock, agentGroupKill } from './pipeline/watchdog';
import { detectSandbox, failedDetection, type SandboxStatus } from './sandbox/detect';
import { commandSandbox, optionBWorktrees, sandboxHostState, type SandboxHostState } from './sandbox/launch';
import { locateSandbox } from './sandbox/relay-sandbox';
import { assembleLeadTools } from './tools/lead-tools';
import { HostBridge } from './tools/preview';
import { ChatQueue } from './views/chat-queue';
import { wakeDelivery } from './views/chat-writes';
import { leasedBy, type LeaseClient } from './views/session';
import { settingsHandlers } from './views/settings-handlers';

const ENGINE_VERSION = '3.0.0';

const fail = (what: string) => (error: unknown): void => {
  console.error(`relay-engine: ${what}:`, error);
};

const { projectDir, repoDir } = parseEngineArgs(process.argv.slice(2));
// The host's sandbox, fail-closed (`sandbox/detect.ts`), read before any runner starts: every runner is held as it
// allows (`sandbox/launch.ts`), and every permission request reads it again, so a Docker socket mounted later or a
// failed probe takes `osReadOnly` away at once. Re-read every few minutes below; the server says whether its local
// sign-in is on.
const localProvider = process.env['RELAY_LOCAL_AUTH'] !== '0';
const detectHost = async (): Promise<SandboxStatus> => detectSandbox(localProvider);
let sandboxState: SandboxHostState | null = await detectHost().then((status) => sandboxHostState(status), (error: unknown) => {
  console.error('relay-engine: detecting the sandbox:', error);
  return null;
});
const sandbox = (): SandboxHostState | null => sandboxState;
const helperPath = sandboxState?.helper ?? locateSandbox();
const lock = await acquireProjectLock(projectDir);
process.once('exit', () => lock.release());
const conn = openProjectDatabase(join(projectDir, 'project.db'));
const blobs = new BlobStore(join(projectDir, 'blobs'));
const knowledge = { dir: join(projectDir, 'knowledge'), repoDir };
// Once the server has gone, `process.send` throws: what it would have been told is dropped, and the drain still closes.
const send = (message: EngineToServer): void => {
  if (process.connected) process.send?.(message);
};
// Agents' tools reach the host (previews, `global.db`, Docker) only over IPC, each call paired with its answer.
const bridge = new HostBridge(send);
// The tool server serves the runners the pipeline and Lead's own tools start: each reads it as its runner starts, once
// it is made below from those very tools.
const settings = settingsHandlers(conn, repoDir);
// Every agent's first prompt (a step's, a worker's, a fresh Lead thread's) is made one way: its role, the host's rules and
// this project's, and the knowledge packs for its role and lanes, each pack given recorded against its session.
const assemble = promptAssembler(conn, {
  knowledgeDir: knowledge.dir,
  globalRules: async () => (await bridge.host('host.appRules', { op: 'get' })).content,
  projectRules: async () => (await settings['roadmap.rules']({ op: 'get' })).content,
});
const mcp = {
  get server(): ToolServer { return tools; },
  get url(): string { return loopback.url; },
  mcpCommand: relayMcpCommand(fileURLToPath(import.meta.url)),
};
const leases: LeaseClient = {
  requestLease: (kind, runId, signal) => session.requestLease(kind, runId, signal),
  renewLease: (leaseId, kind) => session.renewLease(leaseId, kind),
  releaseLease: (leaseId) => session.releaseLease(leaseId),
};
const runner = new ChatRunner({
  conn, blobs, spawn: spawnRunner, cwd: repoDir, sandbox,
  // Each chat's runner starts on its subscription's launch, as the host last pushed them.
  subscriptions: () => session.snapshots.quota?.subscriptions ?? null,
  tools: mcp,
  // A chat with no model yet runs on the owner's default Lead route, else the host's first available model.
  defaultRoute: () => defaultLeadRoute(session.snapshots),
  // A fresh Lead thread is told its role, with the Lead agent's instructions as the host last pushed them.
  agents: () => session.snapshots.agents,
  // The owner's click on an approval card runs its action as their message is taken, and Lead is told how it went.
  executeApproval: (sessionId, only) => lead.executeApproval(sessionId, only),
  assemble,
  leases,
  // A chat with no turn left to take is woken by the mail kept for it meanwhile.
  onIdle: (sessionId) => scheduler.notify(sessionId),
});
// Mail wakes its recipient: at once when its chat is idle, else once its turn ends. The notes go in as Relay's own message,
// queued in the chat and run as its own turn; a restart drops any untaken wake turn while keeping the unread mail in `agent_mail`.
const scheduler = new WakeScheduler(conn, {
  busy: (sessionId) => runner.busy(sessionId),
  deliver: wakeDelivery(conn, new ChatQueue(conn, blobs, Date.now), runner),
}, blobs);
// Slices build in worktrees made from the branch the repository is on; a folder that is no git repository has none
// (said in the log), and a build there fails at its worktree with git's own error.
const head = await currentBranch(repoDir).catch((error: unknown) => {
  fail('reading the repository branch')(error);
  return null;
});
// Option B (an `os-full` host, `RELAY_OPTION_B=1`): build worktrees go under `AGENT_WORK_ROOT`, handed to `relay-agent`,
// whose builders then run as that UID. Hard-linked dependencies are made read-only only while the live detection still
// says Option B holds them (`separateUid`, asked each time, never a sticky environment variable): a host that has lost
// Option B since boot gets a full copy instead, which is safe under one UID.
const placement = placeWorktrees(projectDir, basename(projectDir), sandboxState);
const worktrees = new Worktrees(conn, { repoDir, mainBranch: head?.replace('refs/heads/', '') ?? 'main', worktreeRoot: placement.worktreeRoot }, Date.now, {
  // A build recipe's installs run under a `test` lease, contained by its budget and held under Landlock, as the project check does.
  lease: leasedBy(leases, 'test'),
  confine: (cwd, scratch) => commandSandbox(sandbox(), cwd, scratch),
  separateUid: () => placement.agentShared && optionBWorktrees(sandbox()),
}, placement);
const recipe = settings['release.recipe'];
const pipeline = new PipelineCoordinator({
  conn, blobs, worktrees, snapshots: () => session.snapshots,
  onMail: (sessionId) => scheduler.notify(sessionId),
  // The watchdog kills a coordinated worker it reaped, as it does a pipeline step (called only once sweeping starts, after `lead` is made).
  abortDispatch: (dispatchId, reason) => lead.abortDispatch(dispatchId, reason),
  // A crashed engine's Option B runners (UID 1001) are reaped as `relay-agent` through the helper: Relay's UID gets EPERM.
  agentKill: helperPath === null ? null : agentGroupKill(helperPath),
  ...liveAdapters({
    conn, blobs, worktrees, spawn: spawnRunner, tools: mcp, sandbox, snapshots: () => session.snapshots, now: Date.now,
    recipe: async () => (await recipe({ op: 'get' })).recipe, assemble, leases, bridge,
  }),
});
// Every Lead tool (the registry gives each session only those its role may call), and a reviewer's `verdict`. A tool
// that writes into a chat's turn reaches it through the runner; one that acts on the pipeline or chats goes through the
// session's own procedures, as the owner's window does. The engine's data folder is named after its project (`projectDataDir`).
const lead = assembleLeadTools({
  conn, blobs, knowledge, recordsDir: join(projectDir, 'records'), post: (sessionId, update): boolean => runner.post(sessionId, update),
  snapshots: () => session.snapshots, bridge, projectId: basename(projectDir), procedures: { answer: (name, input) => session.answer(name, input) },
  worktrees, spawn: spawnRunner, tools: mcp, sandbox, assemble, leases,
  // Mail is kept in project.db, read with `inbox`, and wakes its recipient.
  onMail: (sessionId) => scheduler.notify(sessionId),
});
const tools = new ToolServer({ ...lead.handlers, verdict: verdictTool(conn) });
const loopback = await serveLoopback(tools);
// Before anything is dispatched: what the last engine left running is ended as interrupted, and its worktrees tidied.
let pendingMailedLeads = await pipeline.recover();
const session: EngineSession = new EngineSession({
  // The server is our own parent process: production checks only each message's type; dev and tests check it in full.
  checkInFull: process.env['NODE_ENV'] !== 'production',
  conn,
  blobs,
  runner,
  pipeline,
  handlers: pipeline.handlers,
  onCarryOn: (subscriptionId) => pipeline.carryOn(subscriptionId),
  // Deliver crash-interruption wakes only after the server has pushed initial host snapshots (config, workflows, agents, quota).
  onQuota: () => {
    for (const sessionId of pendingMailedLeads) scheduler.notify(sessionId);
    pendingMailedLeads = [];
  },
  // Knowledge packs are kept in the project folder and checked against the repository.
  knowledge,
  exporter: new RoadmapExporter(conn, join(projectDir, 'records'), fail('exporting the records')),
  send,
  bridge,
  tools: lead,
  // A run of the project check from Project settings waits for a `test` lease, as the pipeline's checks do.
  leases,
  version: ENGINE_VERSION,
  onClosed: () => {
    loopback.close().catch(fail('closing the tool listener'));
    lock.release();
    if (process.connected) process.disconnect();
  },
});

process.on('message', (message) => void session.receive(message).catch(fail('handling a server message')));
// The host's sandbox for the owner's status and for every runner started from now on. Read again every few minutes,
// so a Docker socket mounted later or a transient probe failure does not leave it stale; a failed read is fail-closed.
const SANDBOX_REDETECT_MS = 5 * 60_000;
const reportSandbox = (): void => void detectHost()
  .then((status) => {
    sandboxState = sandboxHostState(status);
    send({ type: 'sync.sandbox', sandbox: status });
  }, (error: unknown) => {
    sandboxState = null;
    fail('detecting the sandbox')(error);
    // The server's view must fail closed too: never left showing the last good verdict.
    send({ type: 'sync.sandbox', sandbox: failedDetection(error) });
  });
send({ type: 'sync.sandbox', sandbox: sandboxState?.status ?? failedDetection(new Error('the first detection failed')) });
setInterval(reportSandbox, SANDBOX_REDETECT_MS).unref();
// The server went away without a drain: still leave the database and records complete.
process.on('disconnect', () => void session.drain().catch(fail('draining')));
