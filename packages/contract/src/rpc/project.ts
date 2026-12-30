// The project's own first-run state: what is ready, what a legacy `.relay/` folder holds, and whether Relay reads it.
// Served by the engine from `project_settings`, the checks, the build recipe and the repository.
import { array, boolean, discriminated, literal, nullable, object, oneOf, optional, string } from '../schema';
import { machineSetup, setupConfig } from '../setup';
import { count, name, procedure, timestamp } from './common';

/** `keep`: Relay reads `.relay/rules.md` and `.relay/release.json`. `paused` and `migrated`: it reads neither. */
export const LEGACY_RELAY_MODES = ['paused', 'keep', 'migrated'] as const;
export type LegacyRelayMode = (typeof LEGACY_RELAY_MODES)[number];

/** The instruction files other AI tools keep at a repository's root, which can become House rules. */
export const AI_DOC_FILES = ['CLAUDE.md', 'AGENTS.md', '.cursorrules'] as const;

/** What a repository's legacy `.relay/` folder holds; `files` are paths within it (bounded). */
export const legacyRelaySchema = object({ rulesFile: boolean(), releaseFile: boolean(), knowledgeCount: count, files: array(string()) });
export type LegacyRelay = { readonly rulesFile: boolean; readonly releaseFile: boolean; readonly knowledgeCount: number; readonly files: readonly string[] };

export const PROJECT_PROCEDURES = {
  /** Reads first-run readiness, dismisses or completes the onboarding card, or changes whether legacy `.relay/` files are read. */
  'project.onboarding': procedure(
    discriminated(
      'op',
      object({ op: literal('get') }),
      object({ op: literal('dismiss') }),
      object({ op: literal('complete') }),
      object({ op: literal('setLegacyMode'), mode: oneOf(LEGACY_RELAY_MODES) }),
    ),
    object({
      /** The target branch, else the one checked out; null when neither is known. */
      branch: nullable(name),
      checksCount: count,
      /** Whether slice worktrees get the repository's `.env*` files. */
      worktreeEnv: boolean(),
      livingDocsCount: count,
      legacyRelay: nullable(legacyRelaySchema),
      /** `.relay/` holds files Relay does not read, and the owner did not choose to ignore them. */
      migrationPending: boolean(),
      /** Setup is incomplete or a migration is waiting, and the card was neither dismissed nor completed. */
      pending: boolean(),
      mode: oneOf(LEGACY_RELAY_MODES),
      dismissedAt: nullable(timestamp),
    }),
  ),
  /** Reads or changes the project's setup. A `set` changes only the fields it gives; `machine: null` clears machine setup whole. */
  'project.setup': procedure(
    discriminated(
      'op',
      object({ op: literal('get') }),
      object({ op: literal('set'), machine: optional(nullable(machineSetup)), workspaceCommand: optional(nullable(setupConfig.shape.workspaceCommand)), localFiles: optional(setupConfig.shape.localFiles) }),
    ),
    object({
      ...setupConfig.shape,
      /** The computers that can take the project's work right now and fit its system requirement. */
      machines: array(object({ name, where: oneOf(['this', 'worker']) })),
      /** Plain words for why `machines` is empty; absent when one fits. */
      problem: optional(string()),
    }),
  ),
} as const;
