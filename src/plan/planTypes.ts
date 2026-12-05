import type { readSettings } from '../shared/settings';
import { recordsInProject, recordsRoot } from '../runtime/records';

/**
 * What the plan needs from where Relay runs (docs/plans/relay-app.md, A.3): the VS Code extension gives it VS Code's
 * folder, dialogs and workspace state (src/host/plan.ts); the app gives it the engine's (src/app/engine).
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
