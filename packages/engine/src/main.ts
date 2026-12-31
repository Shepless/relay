// The `relay-engine` program: owns its project's `project.db`, answers the server over IPC through one
// `EngineSession`, runs its chats live through the installed AI tools (each given relay-mcp, which reaches this
// engine's ToolServer and every Lead tool on loopback), builds and releases its slices live through one `PipelineCoordinator`, and exits once the session has drained, ended every runner, closed the
// database and stopped listening.
import { randomUUID } from 'node:crypto';
import { WORKER_JOBS_FOLDER, type EngineToServer } from '@relay-v3/contract';
import { BlobStore, ExternalLinksStore, openProjectDatabase } from '@relay-v3/storage';
import { ENVIRONMENTS_FOLDER } from '@relay-v3/storage/machine-probe';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EventDispatcher } from './events/dispatcher';
import { listeners } from './events/listeners';
import { BtwRunner } from './acp/btw-runner';
import type { AcpSessionOptions } from './acp/session';
import { migrateKnowledgePacksToDocs } from './files/migrate';
import { promptAssembler } from './files/prompt';
import { ArchitectureService } from './architecture/service';
import { resolveTargetBranch } from './git/target-branch';
import { importLegacySetup } from './setup/legacy-import';
import { ChatRunner, defaultLeadRoute, EngineSession, parseEngineArgs, relayMcpCommand, serveLoopback, spawnRunner, ToolServer, verdictTool, WakeScheduler, Worktrees } from './index';
import { externalMcp } from './acp/external-mcp';
import { HandoverRunner } from './acp/handover-runner';
import { pairingIdleLimit } from './acp/pairing-place';
import { sessionRuntimeRoot, sweepSessionRuntime } from './acp/runtime-dir';
import { ProjectIntegrationsStore } from './integrations/registry';
import { AbTestRunner } from './pipeline/abtest-runner';
import { liveAdapters } from './pipeline/adapters';
import { connectedMachines } from './pipeline/machine-need';
import { PipelineCoordinator } from './pipeline/coordinator';
import { PlaybookRunner } from './pipeline/playbook-runner';
import { createRemoteJobs } from './pipeline/remote-jobs';
import { ReminderEngine } from './pipeline/reminders';
import { TriggerEngine } from './pipeline/triggers';
import { acquireProjectLock } from './pipeline/watchdog';
import { GithubActions } from './external/github-actions';
import { GithubPullList } from './external/github-pull-list';
import { readGithubRepo } from './external/github-api';
import { runCommand } from './git/github';
import { fetchRemoteBranch } from './git/merge-queue';
import { externalHandlers } from './sources/external-handlers';
import { workHandlers } from './sources/handlers';
import { LocalWorkSource } from './sources/local-work';
import { WorkService } from './sources/work';
import { WorkStarter } from './sources/start';
import { worktreeHandlers, worktreesSource } from './worktree-sessions/handlers';
import { WorktreeSessionService } from './worktree-sessions/service';
import { assembleLeadTools } from './tools/lead-tools';
import { HostBridge } from './tools/preview';
import { ChatQueue } from './views/chat-queue';
import { primaryLead } from './views/primary-lead';
import { ChatWrites, wakeDelivery } from './views/chat-writes';
import { recoverHandovers } from './views/handover-recovery';
import { leasedBy, parallelSlicesOf, withLease, type LeaseClient } from './views/session';
import { settingsHandlers } from './views/settings-handlers';
import { ENGINE_VERSION } from './version';

const fail = (what: string) => (error: unknown): void => {
  console.error(`relay-engine: ${what}:`, error);
};

const { projectDir, repoDir } = parseEngineArgs(process.argv.slice(2));
const lock = await acquireProjectLock(projectDir);
process.once('exit', () => lock.release());
// Sessions' credential files (tool tokens, MCP secrets) of an engine that was killed: this engine holds the lock, so none is live.
const runtimeRoot = sessionRuntimeRoot(projectDir);
sweepSessionRuntime(runtimeRoot);
// Knowledge packs become Living Docs before anything reads either; a failure leaves `knowledge/` in place to try again next start.
await migrateKnowledgePacksToDocs(projectDir).catch(fail('migrating knowledge packs to Living Docs'));
const conn = openProjectDatabase(join(projectDir, 'project.db'));
const blobs = new BlobStore(join(projectDir, 'blobs'));
const recordsDir = join(projectDir, 'records');
// Before anything can write a blob or start a handover: what the last engine was preparing is ended, its chat as it was.
recoverHandovers(conn, blobs);
conn.transaction(() => primaryLead(conn, Date.now));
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
// this project's, and the always-included Living Docs, each doc given recorded against its session.
const assemble = promptAssembler(conn, {
  recordsDir,
  globalRules: async () => (await bridge.host('global.rules', { op: 'get' })).content,
  projectRules: async () => (await settings['roadmap.rules']({ op: 'get' })).content,
});
const mcp = {
  get server(): ToolServer { return tools; },
  get url(): string { return loopback.url; },
  mcpCommand: relayMcpCommand(fileURLToPath(import.meta.url)),
  runtimeRoot,
};
const external = externalMcp({
  enabled: () => session.snapshots.mcp ?? [],
  resolve: async (serverIds) => (await bridge.host('host.mcp.resolve', { serverIds: [...serverIds] })).servers,
});
const leases: LeaseClient = {
  requestLease: (kind, runId, signal, remote, need) => session.requestLease(kind, runId, signal, remote, need),
  renewLease: (leaseId, kind, signal) => session.renewLease(leaseId, kind, signal),
  releaseLease: (leaseId) => session.releaseLease(leaseId),
};
const jobsDir = join(projectDir, WORKER_JOBS_FOLDER);
const remoteJobs = createRemoteJobs({
  repoDir, jobsDir, projectId: basename(projectDir), send,
});
const onAuthFailed = (subscriptionId: string, reason: string): void => {
  send({ type: 'subscription.authFailed', subscriptionId, reason });
};
// Fire-and-forget: a finished turn's usage for the host's ledger; `send` drops it once the server is gone (the next wake backfills it).
const onTurnUsage: AcpSessionOptions['onTurnUsage'] = (event) => send({ type: 'usage.turn', ...event });
const runner = new ChatRunner({
  conn, blobs, spawn: spawnRunner, cwd: repoDir,
  // Each chat's runner starts on its subscription's launch, as the host last pushed them.
  subscriptions: () => session.snapshots.quota?.subscriptions ?? null,
  secrets: () => session.snapshots.secrets ?? {},
  externalMcp: external,
  tools: mcp,
  // A chat with no model yet runs on the owner's default Lead route, else the host's first available model.
  defaultRoute: () => defaultLeadRoute(session.snapshots),
  // The owner's click on an approval card runs its action as their message is taken, and Lead is told how it went.
  executeApproval: (sessionId, only) => lead.executeApproval(sessionId, only),
  assemble,
  leases,
  // A pairing workspace's agent is stopped after the build step's idle limit, as the project last set it.
  pairingIdleMs: () => pairingIdleLimit(session.snapshots.workflows?.workflows),
  onAuthFailed,
  onTurnUsage,
  // A chat with no turn left to take starts the handover it asked for itself, else is woken by the mail kept for it meanwhile.
  onIdle: (sessionId) => {
    handovers.idle(sessionId);
    scheduler.notify(sessionId);
  },
});
// Mail wakes its recipient: at once when its chat is idle, else once its turn ends. The notes go in as Relay's own message,
// queued in the chat and run as its own turn; a restart drops any untaken wake turn while keeping the unread mail in `agent_mail`.
const scheduler = new WakeScheduler(conn, {
  busy: (sessionId) => runner.busy(sessionId),
  deliver: wakeDelivery(conn, new ChatQueue(conn, blobs, Date.now), runner),
}, blobs);
const handovers = new HandoverRunner({
  conn, blobs, recordsDir,
  fork: {
    spawn: spawnRunner, cwd: repoDir, runtimeRoot, leases, onAuthFailed, onTurnUsage,
    subscriptions: () => session.snapshots.quota?.subscriptions ?? null, secrets: () => session.snapshots.secrets ?? {},
  },
  chat: runner,
  wakes: scheduler,
  tools: { fence: (sessionId) => tools.fence(sessionId), revokeSession: (sessionId) => tools.revokeSession(sessionId) },
});
// Slices build in worktrees made from the project's target branch, persisted on the first wake and read live, so a repository
// later left on another branch never moves it. A folder that is no git repository has none (said in the log), and a
// build there fails at its worktree with git's own error.
const target = await resolveTargetBranch(conn, repoDir).catch((error: unknown) => {
  fail('resolving the target branch')(error);
  return null;
});
// An upgraded project's old build recipe and committed environment file become its Project Settings once, before any
// worktree is set up; a repository that cannot be read leaves it pending for the next start.
if (target) await importLegacySetup(conn, repoDir, target.mainBranch).catch(fail('importing the legacy setup'));
const worktrees = new Worktrees(conn, {
  repoDir, worktreeRoot: join(projectDir, 'worktrees'), toolsRoot: join(projectDir, ENVIRONMENTS_FOLDER),
  get mainBranch(): string { return target?.mainBranch ?? 'main'; },
}, Date.now, {
  // A build recipe's installs run under a `test` lease, contained by its budget, as the project check does.
  lease: leasedBy(leases, 'test'),
});
const architecture = new ArchitectureService({
  conn, blobs, repoDir, recordsDir, worktrees,
  snapshots: () => session.snapshots,
  lease: leasedBy(leases, 'agent'),
  // A Deep audit's passes stop as soon as their slot is no longer certainly held.
  strictLease: (work, signal) => withLease(leases, 'agent', randomUUID(), work, signal, { strict: true }),
  parallelism: () => parallelSlicesOf(session.snapshots),
  onAuthFailed,
  onTurnUsage,
  onMail: (sessionId) => scheduler.notify(sessionId),
});
const integrations = new ProjectIntegrationsStore(conn);
// Playbooks: thinking workflows run once on an objective from a chat, their steps' reports kept beside the roadmap's records.
const playbooks = new PlaybookRunner({
  conn, blobs, worktrees, spawn: spawnRunner, tools: mcp, snapshots: () => session.snapshots, recordsDir, assemble, leases, onAuthFailed, onTurnUsage, externalMcp: external,
  onMail: (sessionId) => scheduler.notify(sessionId),
});
// Workflow triggers: playbooks started on their own by Relay's events or a cron schedule, on the host's workflows as last pushed.
const triggers = new TriggerEngine({ conn, playbooks, recordsDir, workflows: () => session.snapshots.workflows?.workflows });
// Durable reminders: wake their owning chat via `agent_mail` and `WakeScheduler`, persisted in `chat_reminders`.
const reminders = new ReminderEngine({ conn, blobs, onMail: (sessionId) => scheduler.notify(sessionId) });
// A/B tests: a challenger replayed on completed slices in throwaway worktrees; `apply` saves the winner over the bridge.
const abTests = new AbTestRunner({
  conn, blobs, worktrees, spawn: spawnRunner, tools: mcp, snapshots: () => session.snapshots, bridge, projectId: basename(projectDir), recordsDir, assemble, leases, onAuthFailed, onTurnUsage,
  onMail: (sessionId) => scheduler.notify(sessionId),
});
const pipeline = new PipelineCoordinator({
  conn, blobs, worktrees, snapshots: () => session.snapshots, remoteJobsDir: jobsDir,
  onMail: (sessionId) => scheduler.notify(sessionId),
  playbooks,
  abTests,
  onMerged: () => architecture.onPostMerge(),
  onMilestoneCompleted: () => void architecture.onEvent('milestone_completed'),
  onReleased: (release, milestoneIds) => {
    void architecture.onEvent('release_shipped');
    triggers.onEvent('release_shipped', { releaseId: release.id, milestoneIds: milestoneIds.join(','), version: release.version });
  },
  ...liveAdapters({
    conn, blobs, worktrees, spawn: spawnRunner, tools: mcp, snapshots: () => session.snapshots, now: Date.now,
    deployment: async () => (await integrations.getDeployment(repoDir, process.env)).target, recordsDir, assemble, leases, remoteJobs, bridge, onAuthFailed, onTurnUsage, externalMcp: external,
  }),
});
// Pairing workspaces: the owner's and Lead's one way to start, hand off and discard them; a hand-off or discard stops the preview showing its folder.
const worktreeSessions = new WorktreeSessionService(conn, worktrees, pipeline, async (folder) => {
  await bridge.preview('control', { action: 'stop', onlyOn: folder });
});
// The backlog: the project's bound Work source, and the one place work is started from one of its items.
const workStarter = new WorkStarter(conn, pipeline, () => session.snapshots.workflows ?? null, Date.now, worktreeSessions);
const work = workHandlers(new WorkService(integrations, { 'relay-local': () => new LocalWorkSource(conn) }), workStarter);
// GitHub Issues and pull-request alerts start work through the same starter; the chats they open are written as the owner's window writes them.
const githubLinks = new ExternalLinksStore(conn, Date.now);
const githubHandlers = externalHandlers(new GithubActions({
  conn, recordsDir, repoDir, now: Date.now, run: runCommand, starter: workStarter, chats: new ChatWrites(conn, new ChatQueue(conn, blobs, Date.now), Date.now),
  kick: (sessionId) => {
    runner.sent(sessionId).catch((error: unknown) => console.error(`relay-engine: running chat ${sessionId}:`, error));
  },
  fetchBranch: (branch) => fetchRemoteBranch(worktrees, runCommand, branch),
  projectId: basename(projectDir), mainBranch: () => target?.mainBranch ?? 'main', pulls: (input) => bridge.host('host.github.pulls', input),
}), new GithubPullList({
  run: runCommand, repoDir, projectId: basename(projectDir), mainBranch: () => target?.mainBranch ?? 'main', pulls: (input) => bridge.host('host.github.pulls', input),
  alertsOn: () => githubLinks.readGithub().prAlerts,
}), (input) => bridge.host('host.github.webhook', input));
// Ends a live diff's git commands when the engine closes (each is also bounded by its own timeout).
const workspaceGit = new AbortController();
// Every Lead tool (the registry gives each session only those its role may call), and a reviewer's `verdict`. A tool
// that writes into a chat's turn reaches it through the runner; one that acts on the pipeline or chats goes through the
// session's own procedures, as the owner's window does. The engine's data folder is named after its project (`projectDataDir`).
const lead = assembleLeadTools({
  githubAlerts: () => bridge.host('host.github.pulls', { op: 'alerts' }),
  conn, blobs, repoDir, recordsDir,
  // A tool posts into a chat's turn, else a playbook step's (which keeps the report or design it names as the step's output).
  post: (sessionId, update): boolean => runner.post(sessionId, update) || playbooks.post(sessionId, update),
  snapshots: () => session.snapshots, bridge, projectId: basename(projectDir), procedures: { answer: (name, input) => session.answer(name, input) },
  worktrees, leases, reminders, architecture, handovers, remoteJobs,
});
const tools = new ToolServer({ ...lead.handlers, verdict: verdictTool(conn) });
const loopback = await serveLoopback(tools);
// Before anything is dispatched: what the last engine left running is ended as interrupted, and its worktrees tidied.
await pipeline.recover();
architecture.recover();
// Read once: a remote that cannot be read now stays unreported (the host keeps what it has) rather than being called non-GitHub.
const githubRepo = await readGithubRepo(runCommand, repoDir);
const events = new EventDispatcher(conn, blobs, listeners);
const session: EngineSession = new EngineSession({
  // The server is our own parent process: production checks only each message's type; dev and tests check it in full.
  checkInFull: process.env['NODE_ENV'] !== 'production',
  conn,
  blobs,
  runner,
  ...(githubRepo === undefined ? {} : { githubRepo }),
  // The owner's `/btw` side questions to Lead: hidden one-shot sessions on the Lead chat's route, with no Relay tools.
  btw: new BtwRunner({ conn, blobs, spawn: spawnRunner, cwd: repoDir, subscriptions: () => session.snapshots.quota?.subscriptions ?? null, secrets: () => session.snapshots.secrets ?? {}, leases, onAuthFailed, onTurnUsage }),
  pipeline,
  handovers,
  wakes: scheduler,
  events,
  triggers,
  reminders,
  architecture,
  handlers: { ...pipeline.handlers, ...work, ...githubHandlers, ...worktreeHandlers(conn, worktreeSessions, { conn, repoDir, worktrees, signal: workspaceGit.signal }) },
  views: { worktrees: () => worktreesSource(conn) },
  onCarryOn: (subscriptionId) => pipeline.carryOn(subscriptionId),
  // Start the trigger schedules and reminders (catching up slots missed while cold), and wake chats for review reports, only after
  // the server has pushed initial host snapshots (config, workflows, quota): a triggered run needs its workflow
  // and a woken chat needs its runner subscriptions.
  onQuota: () => {
    events.start();
    triggers.start();
    reminders.start(conn);
    architecture.start();
    scheduler.recover(); // mail a restart left unread wakes its chat
  },
  repoDir,
  worktrees,
  recordsDir,
  send,
  sendFlushed: message => new Promise<void>(resolve => {
    if (!process.connected || !process.send) return resolve();
    // Wait for completion even when send() returns true, so the next tab, chunk or Inbox head cannot queue behind it.
    process.send(message, error => {
      if (error) {
        fail(`sending ${message.type}`)(error);
        if (process.connected) process.disconnect();
      }
      resolve();
    });
  }),
  bridge,
  machines: connectedMachines(bridge),
  remoteJobs,
  tools: lead,
  // A run of the project check from Project settings waits for a `test` lease, as the pipeline's checks do.
  leases,
  version: ENGINE_VERSION,
  onClosed: () => {
    workspaceGit.abort();
    loopback.close().catch(fail('closing the tool listener'));
    lock.release();
    if (process.connected) process.disconnect();
  },
});

process.on('message', (message) => void session.receive(message).catch(fail('handling a server message')));
// The server went away without a drain: still leave the database and records complete.
process.on('disconnect', () => void session.drain().catch(fail('draining')));
