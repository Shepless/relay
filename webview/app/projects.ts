import { useEffect, useState } from 'react';
import type { NeedKind } from '../../src/shared/needs';
import { connect, type Bridge, type RelayAppApi } from './bridge';

/**
 * Every project in Relay (A.12), as the app's main process says: each with how many things need the owner and how
 * many agents are at work, whether its engine is up, and why not. The window shows one of them, or all ('all').
 */
export interface ProjectRow {
  id: string;
  name: string;
  root: string;
  up: boolean;
  /** Live startup/onboarding phase while `up` is false (e.g. "Starting runtime…"). */
  startingPhase?: string | null;
  /** How many things need the owner in it; null until its engine has said. */
  needs: number | null;
  /** Of which kinds (src/shared/needs.ts, NeedKind). */
  kinds?: Partial<Record<NeedKind, number>>;
  working: number;
  problem: string | null;
}
export interface ProjectsNow {
  shown: string;
  project: string | null;
  projects: ProjectRow[];
  /** Projects removed with their data kept: "Add it again" brings each back as it was. */
  removed?: { id: string; name: string; root: string }[];
  /** What was done when a project was last removed, said once by the window that loads next. */
  said?: { at: number; text: string };
}

export interface MovePreflightView {
  ok: boolean;
  error?: string;
  projectName: string;
  remoteUrl: string | null;
  branch: string | null;
  uncommittedCount: number;
  unpushedCount: number;
  hasUpstream: boolean;
  busy: boolean;
  envFiles: string[];
  sizes: { dbBytes: number; recordsBytes: number; blobsBytes: number };
  defaultServerUrl: string;
  discoveredServers: { name: string; url: string }[];
}

export interface MoveProgressView {
  phase: 'push' | 'auth' | 'stop' | 'pack' | 'upload' | 'server' | 'finish';
  label: string;
  detail?: string;
  percent: number;
}

export interface MoveStartPayload {
  serverUrl: string;
  pushCommits: boolean;
  includeEnvFiles: boolean;
  includeBlobs: boolean;
  removeLocalAfter: boolean;
}

export interface MoveResultView {
  ok: boolean;
  canceled?: boolean;
  removedLocal?: boolean;
  serverProjectUrl?: string;
  message: string;
}

export interface MoveToServerApi {
  preflight(id: string): Promise<MovePreflightView>;
  start(id: string, opts: MoveStartPayload): Promise<MoveResultView>;
  cancel(): void;
  onProgress(handler: (ev: MoveProgressView) => void): () => void;
  finishReload(): void;
  openUrl(url: string): void;
}

interface ProjectsApi {
  get(): unknown;
  on(handler: (value: unknown) => void): () => void;
  switchTo(to: string, open?: string): void;
  add(): void;
  /** Subscribes to web-mode Add Project modal open requests (replaces ad-hoc DOM events). */
  onAddRequested?(handler: () => void): () => void;
  /** Adds a specific folder path directly (used by the web Add Project modal). */
  addFolder?(folder: string): void;
  /** Adds a removed project's folder again: its kept data is found by the folder. */
  addAgain?(root: string): void;
  /** In-app Move to Server handover controller (Local Electron mode only). */
  move?: MoveToServerApi;
  line(id: string): RelayAppApi;
}

/** The app's projects API; none inside VS Code, which shows one project. */
export const projectsApi = (): ProjectsApi | undefined => (typeof window === 'undefined' ? undefined : (window as unknown as { relayApp?: { projects?: ProjectsApi } }).relayApp?.projects);

const valid = (value: unknown): ProjectsNow | undefined => (value && typeof value === 'object' && Array.isArray((value as ProjectsNow).projects) ? (value as ProjectsNow) : undefined);

/** The projects, kept current. */
export function useProjects(): ProjectsNow | undefined {
  const api = projectsApi();
  const [now, setNow] = useState<ProjectsNow | undefined>(() => valid(api?.get()));
  useEffect(() => api?.on((value) => setNow(valid(value))), [api]);
  return now;
}

/** One bridge per project, made once: Home across every project reads and acts on each over its own line. */
const lines = new Map<string, Bridge>();
export function bridgeTo(id: string): Bridge | undefined {
  const api = projectsApi();
  if (!api) {
    return undefined;
  }
  let bridge = lines.get(id);
  if (!bridge) {
    bridge = connect(api.line(id));
    lines.set(id, bridge);
  }
  return bridge;
}

/** Closes a project's cross-project line when no longer shown, so its engine stops streaming to this window. */
export function closeBridge(id: string): void {
  const bridge = lines.get(id);
  if (bridge) {
    lines.delete(id);
    bridge.close?.();
  }
}

/**
 * A project's two letters, for its square: its first word's and its last word's, so projects that start alike still
 * differ ("relay-sandbox" → "RS", "relay-sandbox-notes" → "RN", "argus" → "AR").
 */
export function initialsOf(name: string): string {
  const words = name.split(/[^a-zA-Z0-9]+/).filter(Boolean);
  return (words.length > 1 ? `${words[0][0]}${(words.at(-1) as string)[0]}` : (words[0] ?? '?').slice(0, 2)).toUpperCase();
}

/** Each project's own colour for its square, the same every time: from its id, one of the theme's project hues. */
export const PROJECT_HUES = 6;
export function hueOf(id: string): number {
  let sum = 0;
  for (const char of id) {
    sum = (sum * 31 + char.charCodeAt(0)) >>> 0;
  }
  return sum % PROJECT_HUES;
}
