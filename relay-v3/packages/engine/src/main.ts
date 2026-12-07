// The `relay-engine` program: owns its project's `project.db`, answers the server over IPC through one
// `EngineSession`, runs its chats live through the installed AI tools (each given relay-mcp, which reaches this
// engine's ToolServer on loopback), builds and releases its slices live through one `PipelineCoordinator`, and exits once the session has drained, ended every runner, closed the
// database and stopped listening.
import { BlobStore, openProjectDatabase, RoadmapExporter } from '@relay-v3/storage';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { currentBranch } from './git/git';
import { ChatRunner, defaultLeadRoute, EngineSession, parseEngineArgs, relayMcpCommand, serveLoopback, spawnRunner, ToolServer, verdictTool, Worktrees } from './index';
import { liveAdapters } from './pipeline/adapters';
import { PipelineCoordinator } from './pipeline/coordinator';
import { leadTools } from './tools/lead-tools';
import { settingsHandlers } from './views/settings-handlers';

const ENGINE_VERSION = '3.0.0';

const fail = (what: string) => (error: unknown): void => {
  console.error(`relay-engine: ${what}:`, error);
};

const { projectDir, repoDir } = parseEngineArgs(process.argv.slice(2));
const conn = openProjectDatabase(join(projectDir, 'project.db'));
const blobs = new BlobStore(join(projectDir, 'blobs'));
const knowledge = { dir: join(projectDir, 'knowledge'), repoDir };
// Chats' Relay tools: the registry gives each session only those its role may call (Lead's change Relay's records).
// A tool that writes into a chat's turn reaches it through the runner, read once a call comes. A reviewer gives its
// verdict through `verdict`.
const tools = new ToolServer({
  ...leadTools({
    conn, blobs, knowledge, recordsDir: join(projectDir, 'records'), post: (sessionId, update): boolean => runner.post(sessionId, update),
    snapshots: () => session.snapshots,
  }),
  verdict: verdictTool(conn),
});
const loopback = await serveLoopback(tools);
const mcp = { server: tools, url: loopback.url, mcpCommand: relayMcpCommand(fileURLToPath(import.meta.url)) };
const runner = new ChatRunner({
  conn, blobs, spawn: spawnRunner, cwd: repoDir,
  // Each chat's runner starts on its subscription's launch, as the host last pushed them.
  subscriptions: () => session.snapshots.quota?.subscriptions ?? null,
  tools: mcp,
  // A chat with no model yet runs on the owner's default Lead route, else the host's first available model.
  defaultRoute: () => defaultLeadRoute(session.snapshots),
  // A fresh Lead thread is told its role, with the Lead agent's instructions as the host last pushed them.
  agents: () => session.snapshots.agents,
});
// Slices build in worktrees made from the branch the repository is on; a folder that is no git repository has none
// (said in the log), and a build there fails at its worktree with git's own error.
const head = await currentBranch(repoDir).catch((error: unknown) => {
  fail('reading the repository branch')(error);
  return null;
});
const worktrees = new Worktrees(conn, { repoDir, mainBranch: head?.replace('refs/heads/', '') ?? 'main', worktreeRoot: join(projectDir, 'worktrees') });
const recipe = settingsHandlers(conn, repoDir)['release.recipe'];
const pipeline = new PipelineCoordinator({
  conn, worktrees, snapshots: () => session.snapshots,
  ...liveAdapters({
    conn, blobs, worktrees, spawn: spawnRunner, tools: mcp, snapshots: () => session.snapshots, now: Date.now,
    recipe: async () => (await recipe({ op: 'get' })).recipe,
  }),
});
// Before anything is dispatched: what the last engine left running is ended as interrupted, and its worktrees tidied.
await pipeline.recover();
const session: EngineSession = new EngineSession({
  conn,
  blobs,
  runner,
  pipeline,
  handlers: pipeline.handlers,
  onCarryOn: (subscriptionId) => pipeline.carryOn(subscriptionId),
  // Knowledge packs are kept in the project folder and checked against the repository.
  knowledge,
  exporter: new RoadmapExporter(conn, join(projectDir, 'records'), fail('exporting the records')),
  // Once the server has gone, `process.send` throws: what it would have been told is dropped, and the drain still closes.
  send: (message) => {
    if (process.connected) process.send?.(message);
  },
  version: ENGINE_VERSION,
  onClosed: () => {
    loopback.close().catch(fail('closing the tool listener'));
    if (process.connected) process.disconnect();
  },
});

process.on('message', (message) => void session.receive(message).catch(fail('handling a server message')));
// The server went away without a drain: still leave the database and records complete.
process.on('disconnect', () => void session.drain().catch(fail('draining')));
