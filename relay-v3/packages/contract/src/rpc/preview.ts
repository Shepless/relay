import { array, boolean, discriminated, literal, nullable, object, oneOf, optional, string } from '../schema';
import { done, limit, name, none, procedure } from './common';

const runState = oneOf(['stopped', 'starting', 'running', 'failed']);

/** The running product preview: its state, services, logs, recipe and data backups. */
export const PREVIEW_PROCEDURES = {
  'preview.status': procedure(
    none,
    object({ state: runState, url: nullable(name), pinned: boolean(), services: array(object({ name, state: runState })) }),
  ),
  'preview.logs': procedure(object({ service: optional(name), lines: optional(limit) }), object({ lines: array(string()) })),
  'preview.control': procedure(
    discriminated(
      'action',
      object({ action: literal('start') }),
      object({ action: literal('stop') }),
      object({ action: literal('restart') }),
      object({ action: literal('refresh') }),
      object({ action: literal('restartService'), service: name }),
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
