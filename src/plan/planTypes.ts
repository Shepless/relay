import type { readSettings } from '../shared/settings';
import type { Runtime } from '../runtime/Runtime';
import type { loadWorkspaceRoadmap } from '../roadmap/Roadmap';
import type { Plan } from '../shared/contracts/plan';
import type { SliceInput } from '../runtime/orchestration/relayActions';
import { recordsInProject, recordsRoot } from '../runtime/records';
import type { MoveResult } from './PlanStore';

/**
 * What the plan needs from where Relay runs (docs/plans/relay-app.md, A.3): the app gives it the engine's folder,
 * dialogs and state (src/app/engine).
 */
export interface PlanEnv {
  /** The project's main folder. */
  root(): string | undefined;
  /** Calls `touched` when the project's roadmap, slice plans or reports change on disk; returns what stops it. */
  watchRecords(touched: () => void): () => void;
  /** Small things kept for the project between runs. */
  state: { get<T>(key: string): T | undefined; set(key: string, value: unknown): void };
  settings: ReturnType<typeof readSettings>;
  /** The agent in charge, which plans and starts work. */
  leadAgent(): string | undefined;
  openChat(sessionId: string): void;
  /** Shows a file to read (a roadmap, a plan, a report). */
  openToRead(file: string): Promise<void>;
  /** Asks the owner for one line of text; undefined when they cancel. */
  ask(question: { title: string; prompt: string; placeHolder?: string; value?: string }): Promise<string | undefined>;
  /** Asks the owner to confirm; true only when they chose `action`. */
  confirm(question: { message: string; detail?: string; action: string }): Promise<boolean>;
  openExternal(url: string): Promise<void>;
  /** Shows a piece of text to read (a log). */
  showText(content: string, language: string): Promise<void>;
  /** Something to stop when the plan is no longer needed. */
  onDispose(dispose: () => void): void;
}

/** The slice Relay offers when a project cannot be installed and tested in a fresh copy: the one slice that may build until it can. */
export const BASELINE_FIX = 'Make the project install and pass its tests in a fresh copy';
/** What an agent's run is told when the recipe's commands are not allowed yet: it never asks in a dialog, it puts a card up first. */
export const RUN_NOT_ALLOWED = 'the user has not allowed Relay to run these commands yet: ask on a card (product_run puts one up)';
/** How a project's records are named to an agent: `.relay/…` while they are in the project, their real folder otherwise. */
export const recordsShown = (root: string) => (recordsInProject(root) ? '.relay' : recordsRoot(root));

/**
 * What the plan service's groups of methods are given (`productActs`, `buildActs`, `editActs`, `planAsk`, `pagesActs`, `planSettle`, `leadActs`, `releaseActs`, `viewActs`: src/plan/planProduct.ts, planBuild.ts, planEdit.ts, planAsk.ts, planPages.ts, planSettle.ts, planLead.ts, planRelease.ts, planView.ts): the one object in
 * place of reaching into `createPlan`'s closure. It holds only what those groups reach; the service methods they call
 * on each other are in `calls`, with their signatures written out.
 */
export interface PlanHost {
  env: PlanEnv;
  runtime: Runtime;
  /** The project's main folder. */
  rootOf(): string | undefined;
  /** Says the plan's view has changed. */
  changed(): void;
  /** Starts a chat with the agent in charge and gives it its first message (`here`: in the project's own chat); a problem, or null. */
  ask(text: string, title: string, what?: string, here?: boolean): Promise<string | null>;
  /** The roadmap read now, with the jobs at work (`sliceRecordsList`: the project's slice records, read once already). */
  load(root: string, sliceRecordsList?: ReturnType<Runtime['sliceRecords']['list']>): { active: ReturnType<Runtime['activeSpecs']>; roadmap: ReturnType<typeof loadWorkspaceRoadmap> };
  /** Whether the project is in git (each build then has its own copy), as last looked. */
  readonly inGit: boolean;
  lookForGit(): Promise<void>;
  /** Starts a slice's build with the agent in charge; a problem, or null. */
  start(specPath: string, title: string): Promise<string | null>;
  /** The slices queued to build when ready, in order (`planQueue`, src/plan/planBuild.ts). */
  readonly queue: string[];
  setQueue(next: string[]): void;
  /** The agent in charge, which plans and starts work. */
  lead(): string | undefined;
  openChat(sessionId: string): void;
  /** The plan in Relay's store (`planStore`, src/plan/PlanStore.ts): only what the groups reach. */
  store: {
    moved(root: string): boolean;
    moveByItself(root: string): MoveResult | undefined;
    writePages(root: string): { written: string[]; writtenOver: string[] };
  };
  /** The slices the owner unticked, each with the build it was unticked at (`planSettle`, src/plan/planSettle.ts). */
  readonly unticked: Record<string, string | undefined>;
  setUnticked(next: Record<string, string | undefined>): void;
  /** The chat planning `key` ('' is the roadmap itself) while it is still at it, or null (`planAsk`, src/plan/planAsk.ts). */
  planningNow(key: string): string | null;
  /** The chat the last `ask` opened. */
  asked(): string | undefined;
  /** Failures handed to the agent in charge: the chat that has each, since when, and how it is tried again (`planSettle`). */
  readonly handed: Map<string, { sessionId: string; at: number; again(): Promise<unknown> }>;
  calls: {
    runStart(target: string, byAgent?: boolean): Promise<string | null>;
    runStop(byAgent?: boolean): Promise<string | null>;
    get(): Plan;
    spec(relative: string): string | null;
    tick(specPath: string, checked: boolean): string | null;
    build(specPath: string): Promise<{ problem: string | null; waits?: boolean }>;
    buildOne(specPath: string): Promise<{ problem: string | null; waits?: boolean }>;
    buildWhenReady(specPath: string): Promise<{ problem: string | null; queued: boolean }>;
    buildNow(root: string, input: SliceInput): Promise<{ problem: string | null; specPath: string | null }>;
    saveSlice(input: SliceInput, by: string): Promise<{ problem: string | null; specPath?: string; added?: boolean; warnings?: string[] }>;
    retry(specPath: string, before?: () => void): Promise<string | null>;
    putBack(specPath: string, by?: string): Promise<string | null>;
    notesGo(specPath: string): { label: string; to: string; how: 'slice' | 'chat'; chat?: string } | null;
    retryMilestone(id: string): Promise<string | null>;
  };
}
