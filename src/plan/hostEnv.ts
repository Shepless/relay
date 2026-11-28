import * as fs from 'node:fs';
import type { PlanEnv } from './PlanService';

/** One choice in a list the owner picks from. */
export interface PickItem {
  label: string;
  description?: string;
  detail?: string;
}

/**
 * What Relay's screens need from wherever Relay runs, beyond the plan's own needs (docs/plans/relay-app.md, A.3,
 * A.5): the VS Code extension answers with VS Code (src/host/hostEnv.ts); the app with its own windows and
 * dialogs (src/app/engine/hostEnv.ts). The knowledge, team, AI tools and health parts take this, never VS Code.
 */
export interface HostEnv extends PlanEnv {
  /** Every project folder open (the first is "the project"). */
  folders(): string[];
  /** Relay's own installed folder (its resources), and its version. */
  installRoot: string;
  version: string;
  /** Where Relay is running, for a report: "VS Code 1.106" or "the Relay app". */
  runningIn: string;
  /** A folder Relay may write its own small files in (health reports). */
  storageDir: string;
  /** Asks the owner to pick one of these; undefined when they cancel. */
  pick<T extends PickItem>(items: T[], options: { title: string; placeHolder?: string }): Promise<T | undefined>;
  /** Shows that something slow is under way while `work` runs. */
  withProgress<T>(title: string, work: () => Promise<T>): Promise<T>;
  /** A short notice for the owner. */
  notify(message: string): void;
  copy(text: string): Promise<void>;
  /** Moves a file or folder to the computer's bin, so it can be got back. */
  trash(file: string): Promise<void>;
  /** Shows a file to read, kept open (`keep`) or as a preview. */
  openToRead(file: string, options?: { keep?: boolean }): Promise<void>;
  /** Opens a file to write in. */
  openToEdit(file: string): Promise<void>;
  /** Shows the settings for one part of Relay. */
  openSettings(section: 'knowledge' | 'agents'): Promise<void>;
  /** Runs a command in a terminal the owner can see and type into (signing in to an AI tool). */
  runInTerminal(title: string, command: string, cwd: string): void;
  /** Shows two versions of a file side by side. */
  showDiff(left: string, right: string, title: string): Promise<void>;
  /** Shows where the project's uncommitted changes can be seen and committed. */
  showGit(): Promise<void>;
  /** Saves the AI tools Relay can start (`relay.agents`). */
  writeAgents(agents: Record<string, unknown>): Promise<void>;
}

/** Calls `touched` when anything under `dir` changes; gives back what stops it. A folder that can't be watched is still read when asked. */
export function watchFolder(dir: string, touched: () => void): () => void {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const watcher = fs.watch(dir, { recursive: true }, () => touched());
    return () => watcher.close();
  } catch {
    return () => undefined;
  }
}
