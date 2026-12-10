import { array, boolean, discriminated, literal, nullable, object, oneOf, optional, string } from '../schema';
import { done, limit, name, none, procedure } from './common';

const runState = oneOf(['stopped', 'starting', 'running', 'failed']);
/** The kinds of preview adapter the server registers: one per kind of product, so a new kind adds an adapter, not a branch. */
const adapterKind = oneOf(['web-compose', 'web-process']);
/** A branch checked out in one of the project's worktree folders; `branch` is null for a detached checkout. */
const target = object({ branch: nullable(name), path: name });
/**
 * Starting may name the adapter and the branch/worktree to run (null: the project's own checkout); omitted, the ones
 * last used, or the own checkout when moving to another adapter.
 */
const startOptions = { adapter: optional(adapterKind), target: optional(nullable(target)) };

/** The running product preview: its state, services, logs, recipe and data backups. */
export const PREVIEW_PROCEDURES = {
  'preview.status': procedure(
    none,
    object({
      state: runState,
      url: nullable(name),
      pinned: boolean(),
      services: array(object({ name, state: runState })),
      /** The adapter the preview runs (or will start) with. */
      adapter: adapterKind,
      /** The branch/worktree shown; null when it is the project's own checkout. */
      target: nullable(target),
      /** Every branch/worktree the preview can be started on. */
      targets: array(target),
      /** The run recipe saved for the preview; null while none is. */
      recipe: optional(nullable(name)),
    }),
  ),
  'preview.logs': procedure(object({ service: optional(name), lines: optional(limit) }), object({ lines: array(string()) })),
  'preview.control': procedure(
    discriminated(
      'action',
      object({ action: literal('start'), ...startOptions }),
      object({ action: literal('stop') }),
      object({ action: literal('restart'), ...startOptions }),
      object({ action: literal('refresh') }),
      object({ action: literal('restartService'), service: name }),
      /** "Keep running": a pinned preview is never stopped for being idle. */
      object({ action: literal('pin'), pinned: boolean() }),
    ),
    done,
  ),
  'preview.saveRecipe': procedure(object({ recipe: name, startNew: boolean() }), done),
  'preview.backup': procedure(
    discriminated('op', object({ op: literal('backup') }), object({ op: literal('restore'), backupId: name })),
    object({ backupId: name }),
  ),
  /** Which project's product the shared preview shows. */
  'preview.select': procedure(object({ projectId: name }), done),
} as const;
