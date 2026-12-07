/** What `relay-engine` is started with: the project folder whose `project.db` it owns. */
export interface EngineArgs {
  projectDir: string;
}

export function parseEngineArgs(argv: readonly string[]): EngineArgs {
  const at = argv.indexOf('--project-dir');
  const projectDir = at === -1 ? undefined : argv[at + 1];
  if (!projectDir || projectDir.startsWith('--')) throw new Error('relay-engine needs --project-dir <folder>');
  return { projectDir };
}

export { WorkflowRunner, type Advance, type StepAdapters, type StepContext, type StepResult } from './pipeline/runner';
export { reconcileAfterRestart } from './pipeline/runtime';
export { sweepStaleDispatches } from './pipeline/watchdog';
export { LookPool, LOOK_CAP } from './git/look-pool';
export { MergeQueue, type Landed } from './git/merge-queue';
export { Worktrees, type Worktree } from './git/worktrees';
export { dialectFor } from './dialects/registry';
export { preflight, routeLead, routeStep, type Availability } from './routing/router';
export { routeEscalation, type BuildThread } from './routing/escalation';
export { AcpSession } from './acp/session';
export { WakeScheduler } from './acp/wakes';
export { ChatRunner } from './acp/chat-runner';
export { relayMcpCommand, runnerCommand, spawnRunner } from './acp/spawn';
export { ToolServer, type ToolCaller } from './tools/server';
export { serveLoopback } from './tools/http';
export { PreviewForwarder } from './tools/preview';
export { verdictTool } from './tools/verdict';
export { loadPacks } from './knowledge/packs';
export { matchPacks } from './knowledge/match';
export { assemblePrompt } from './knowledge/prompt';
export { checkPacks, planRefresh } from './knowledge/upkeep';
export { KnowledgeProposals } from './knowledge/proposals';
export { readEfficiency } from './efficiency/rollups';
export { adviseEfficiency } from './efficiency/advisor';
export { ReleaseRunner, type ReleaseAdapters } from './release/runner';
export { ReleaseStore } from './release/store';
export { gitTagPublisher, registryPublisher, commandPublisher } from './release/publish';
export { EngineSession } from './views/session';
