/**
 * What `relay-engine` is started with: the project folder whose `project.db` it owns, and the repository its chats
 * and knowledge packs work in (the project folder itself when not given).
 */
export interface EngineArgs {
  projectDir: string;
  repoDir: string;
}

export function parseEngineArgs(argv: readonly string[]): EngineArgs {
  const projectDir = valueOf(argv, '--project-dir');
  if (!projectDir) throw new Error('relay-engine needs --project-dir <folder>');
  const repoDir = argv.includes('--repo-dir') ? valueOf(argv, '--repo-dir') : projectDir;
  if (!repoDir) throw new Error('relay-engine needs a folder after --repo-dir');
  return { projectDir, repoDir };
}

/** The value after flag `name`, or undefined when it is missing or another flag follows. */
function valueOf(argv: readonly string[], name: string): string | undefined {
  const at = argv.indexOf(name);
  const value = at === -1 ? undefined : argv[at + 1];
  return value === undefined || value.startsWith('--') ? undefined : value;
}

export { WorkflowRunner, type Advance, type StepAdapters, type StepContext, type StepResult } from './pipeline/runner';
export { reconcileAfterRestart } from './pipeline/runtime';
export { sweepStaleDispatches } from './pipeline/watchdog';
export { LookPool, LOOK_CAP } from './git/look-pool';
export { MergeQueue, type Landed } from './git/merge-queue';
export { Worktrees, type Worktree } from './git/worktrees';
export { dialectFor } from './dialects/registry';
export { defaultLeadRoute, preflight, routeLead, routeStep, type Availability } from './routing/router';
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
