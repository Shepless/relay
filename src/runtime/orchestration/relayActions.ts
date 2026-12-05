/**
 * What Relay's own screens can do with the roadmap, the product and the project, offered to agents as tools.
 * Each is the action behind a button, so a chat and a button go through one rule and cannot disagree. The host
 * provides them (it knows the project and its files); without a host there are none, and the tools say so.
 */

import type { SliceKind } from '../../shared/sliceKinds';
import type { RefreshRule } from '../../shared/contracts/product';

/** How an action went: why it was refused, or what to tell the agent. */
export interface Said {
  problem: string | null;
  said?: string;
}

/** Who asks: the agent and the chat it is in, kept with whatever it changes. */
export interface Who {
  sessionId: string;
  agent: string;
  chat: string;
}

export interface MilestoneInput {
  id?: string;
  title?: string;
  purpose?: string;
  status?: 'active' | 'scoped' | 'horizon' | 'shipped';
  after?: string;
}

export interface SliceInput {
  milestone: string;
  slice?: string;
  title?: string;
  plan?: string;
  depends?: string[];
  lanes?: string[];
  after?: string;
  /** What it is: a new slice states it; left out on an existing one, it stays. */
  kind?: SliceKind;
  /** Front matter Relay writes on a new slice's plan (`follows`, `reverts`, `restore-data`): never an agent's. */
  meta?: Record<string, string>;
  /** The decision and the investigation it came from, by their ids ("M13/d2", "M13/i1"): checked with `traceProblem` first. */
  from_decision?: string;
  from_investigation?: string;
}

export interface RelayActions {
  /** One slice or one milestone in full, as text. */
  item(who: Who, input: { slice?: string; milestone?: string }): Promise<Said>;
  saveMilestone(who: Who, input: MilestoneInput): Promise<Said>;
  removeMilestone(who: Who, input: { id: string }): Promise<Said>;
  saveSlice(who: Who, input: SliceInput): Promise<Said>;
  removeSlice(who: Who, input: { slice: string }): Promise<Said>;
  /** Builds a slice (or, `when_ready`, queues it to start once what it needs is done), or every ready slice of a milestone. */
  build(who: Who, input: { slice?: string; milestone?: string; when_ready?: boolean }): Promise<Said>;
  tryAgain(who: Who, input: { slice?: string; milestone?: string }): Promise<Said>;
  mark(who: Who, input: { slice: string; as: 'done' | 'not_done'; reason: string }): Promise<Said>;
  /** A question looked into for a milestone, begun (with the task that looks into it) or ended with its answer. */
  saveInvestigation(who: Who, input: InvestigationInput): Promise<Said>;
  /** A decision kept on a milestone, added (dated today unless a date is given) or changed by its id. */
  saveDecision(who: Who, input: DecisionInput): Promise<Said>;
  /** Refuses a decision or investigation id that is not this project's, with the ones its milestone has; a problem of null when both are. */
  traceProblem(who: Who, input: { milestone: string; from_decision?: string; from_investigation?: string }): Promise<Said>;
  product(who: Who, input: { do: 'status' | 'start' | 'stop' | 'restart' | 'log' | 'refresh'; target?: string; paths?: string[] }): Promise<Said>;
  /** The product's services: list them, read one's log, or restart one (Product › Services). */
  services(who: Who, input: { do: 'list' | 'log' | 'restart'; name?: string }): Promise<Said>;
  /** The backups of the owner's data: list them, or take one now (Product › Your data). Restoring is the owner's alone. */
  backups(who: Who, input: { do: 'list' | 'now' }): Promise<Said>;
  check(who: Who, input: { slice?: string; milestone?: string }): Promise<Said>;
  git(who: Who, input: { slice?: string }): Promise<Said>;
  knowledge(who: Who, input: { refresh?: string; deep?: boolean; check?: boolean }): Promise<Said>;
  health(who: Who, input?: { dismiss?: boolean }): Promise<Said>;
  efficiency(who: Who, input: { milestone?: string; slice?: string }): Promise<Said>;
  /** Opens a file in Relay in front of the owner: a mock-up, a page, a picture, a document. */
  show(who: Who, input: { path: string }): Promise<Said>;
  // The agent in charge's own (`leads`): each acts, then says what it did in one line in the chat (`changeSaid`)
  /** How the product runs (`run.json`), checked and saved; with `prove`, started with it, the previous one put back if that fails. */
  saveRunRecipe(who: Who, input: RunRecipeInput): Promise<Said>;
  /** How the project is built and tested (the new core's recipe), saved only once its baseline passes with it. */
  saveBuildRecipe(who: Who, input: BuildRecipeInput): Promise<Said>;
  /** The Board's Stop: a slice being built is stopped, one in the queue taken out of it. */
  stopSlice(who: Who, input: { slice: string }): Promise<Said>;
  /** A merged slice's Revert. */
  revertSlice(who: Who, input: { slice: string }): Promise<Said>;
  /** Any setting the Settings pages set, from the settings' own schema; an agent's access, model or fallbacks here. */
  setSetting(who: Who, input: { setting: string; agent?: string; value: string }): Promise<Said>;
  /** A card to the owner: restore their data from a backup. Only their click does it. */
  askRestore(who: Who, input: { backup: string }): Promise<Said>;
  /** A card to the owner: the go for a milestone's prepared release. Only their click does it. */
  askRelease(who: Who, input: { milestone: string }): Promise<Said>;
  // The rest of what the owner does in Relay, Lead's too (src/plan/leadActions.ts; `OWNER_ACTIONS` says which is which)
  /** The Agents page: the team, or one agent in full. */
  agents(who: Who, input: { name?: string }): Promise<Said>;
  saveAgent(who: Who, input: AgentInput): Promise<Said>;
  /** A card: only the owner's click removes them. Lead, Coder and Reviewer are never removed. */
  removeAgents(who: Who, input: { agents: string[]; where?: string }): Promise<Said>;
  /** A card: a built-in put back to the file Relay ships. */
  resetAgent(who: Who, input: { name: string }): Promise<Said>;
  saveTopic(who: Who, input: TopicInput): Promise<Said>;
  writeTopicFile(who: Who, input: { topic: string; file: string; text: string }): Promise<Said>;
  mergeTopics(who: Who, input: { from: string; into: string }): Promise<Said>;
  splitTopic(who: Who, input: { from: string; files: string[]; title: string; description: string }): Promise<Said>;
  /** A card: only the owner's click deletes them. */
  removeTopics(who: Who, input: { topics: string[] }): Promise<Said>;
  /** The house rules: read them, or write them with a one-line note of what changed. */
  rules(who: Who, input: { scope: 'project' | 'app'; text?: string; note?: string }): Promise<Said>;
  releaseRecipe(who: Who, input: { how: 'found' | 'tag' | 'command' | 'registry' | 'none'; command?: string; registry?: string; image?: string; dockerfile?: string }): Promise<Said>;
  chats(who: Who, input: ChatInput): Promise<Said>;
  /** A problem or cut-off card in Needs you, left as it is; never a question, which is the owner's. */
  dismissNeed(who: Who, input: { chat: string; question?: string }): Promise<Said>;
  aiTools(who: Who, input: { do: 'list' | 'update' | 'read_models' | 'refresh_usage' | 'carry_on' | 'remove'; name?: string; version?: string }): Promise<Said>;
  setup(who: Who, input: { do: 'list' | 'fix' | 'note' | 'not_now' | 'hide' | 'forget'; id?: string; action?: string; value?: string }): Promise<Said>;
  gitTidy(who: Who, input: { do: 'drop_stash' | 'remove_copy' | 'commit_first'; stash?: string; copy?: string; message?: string }): Promise<Said>;
  /** A card: the owner's own part of a failure (their branch, their allowing the tests). */
  settleFailure(who: Who, input: { slice?: string; milestone?: string; action: 'switch' | 'allow' }): Promise<Said>;
  /** A card: this project taken out of Relay. */
  removeProject(who: Who, input: { work: 'later' | 'merge' | 'discard'; data: 'keep' | 'delete' }): Promise<Said>;
  /** A slice that was never built, moved to another milestone. */
  moveSlice(who: Who, input: { slice: string; to: string; after?: string }): Promise<Said>;
  /** A card: run a one-off operational shell command (never for code changes). Only the owner's click runs it. */
  runCommand(who: Who, input: { command: string; summary: string; cwd?: string }): Promise<Said>;
}

export interface InvestigationInput {
  milestone: string;
  question?: string;
  mode?: 'look' | 'spike';
  task?: string;
  /** "<milestone>/i<n>": ends the question with its answer. */
  id?: string;
  answer?: string;
  short_answer?: string;
  report?: string;
}

export interface DecisionInput {
  milestone: string;
  /** "<milestone>/d<n>": the decision to change. */
  id?: string;
  sentence: string;
  reason: string;
  /** YYYY-MM-DD */
  date?: string;
  from_investigation?: string;
}

export interface AgentInput {
  name: string;
  where?: string;
  new?: boolean;
  rename_to?: string;
  instructions?: string;
  description?: string;
  icon?: string;
  runs_on?: string;
  model?: string;
  effort?: string;
  access?: 'read-only' | 'auto' | 'asks';
  fallbacks?: string[];
  handoffs?: string[];
  knowledge?: string[];
  max_rounds?: number;
  default?: boolean;
  native_subagents?: boolean;
}

export interface TopicInput {
  topic?: string;
  title?: string;
  description?: string;
  covers?: string[];
  everyone?: boolean;
  review_every?: string;
  min_effort?: string;
  reviewers?: string[];
}

export interface ChatInput {
  do: 'list' | 'read' | 'stop' | 'steer' | 'tell' | 'fresh' | 'move' | 'option' | 'title' | 'done' | 'reopen' | 'close' | 'resume' | 'continue' | 'keep' | 'undo' | 'delete' | 'stop_run';
  chats?: string[];
  text?: string;
  runner?: string;
  model?: string;
  option?: string;
  value?: string;
  path?: string;
  run?: string;
}

export interface RunRecipeInput {
  start?: string;
  stop?: string;
  url?: string;
  content?: string[];
  backup?: string;
  restore?: string;
  refresh?: RefreshRule[];
  prove?: boolean;
}

export interface BuildRecipeInput {
  install?: string[];
  test?: string;
  link?: string[];
  copy?: string[];
  ports?: { name: string; port: number }[];
  data?: string[];
}
