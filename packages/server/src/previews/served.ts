// The browser's side of previews: the `preview.*` procedures, the `preview` view and the `previewLog` stream, served
// by the server's `PreviewManager` itself, so a preview is shown and driven even while the project's engine is cold.
import { describeProblem } from '@relay-v3/contract';
import { CodedError, problemArgs, type ProjectServices } from '../ws/project-served';
import { PreviewError } from './errors';
import type { PreviewManager } from './manager';

/** How often a followed preview's logs are read for new lines: the adapters answer their latest lines, they do not push. */
const LOG_POLL_MS = 2_000;
/** The most lines a poll reads: what the log drawer shows, so a poll costs the same however long the log has grown. */
const LOG_TAIL = 1_000;
const OK = { ok: true } as const;

/** Runs `run` every `ms` until the returned stop is called. */
type Repeat = (ms: number, run: () => void) => () => void;

export function previewServices(manager: PreviewManager, repeat: Repeat): ProjectServices {
  return {
    rpcs: {
      'preview.status': (projectId) => manager.status(projectId),
      'preview.logs': (projectId, input) => manager.logs(projectId, input),
      'preview.control': async (projectId, input) => {
        await manager.control(projectId, input);
        return OK;
      },
      'preview.configure': async (projectId, { config, startNew }) => {
        manager.configure(projectId, config);
        if (startNew) await manager.control(projectId, { action: 'restart' }).catch((error: unknown) => Promise.reject(restartFailed(error)));
        return OK;
      },
      'preview.detect': (projectId) => manager.detect(projectId),
    },
    views: {
      preview: async (projectId) => ({ name: 'preview', value: await manager.status(projectId) }),
    },
    streams: {
      previewLog: ({ projectId, service }, emit, fail) =>
        followLogs(() => manager.logs(projectId, service === undefined ? { lines: LOG_TAIL } : { service, lines: LOG_TAIL }).then(({ lines }) => lines), emit, fail, (run) => repeat(LOG_POLL_MS, run)),
    },
  };
}

/** A restart that failed after the config was saved: it says both, so nobody takes the settings for lost. */
function restartFailed(error: unknown): PreviewError {
  const found = error instanceof CodedError ? error : null;
  const raw = error instanceof Error ? error.message : String(error);
  const known = found?.problem;
  const cause = known ? describeProblem(known.reason, known.params) : null;
  return new PreviewError(found?.code ?? 'failed', ...problemArgs(
    'preview_restart_failed',
    { cause: cause ? [cause.body, cause.nextStep].filter(Boolean).join(' ') : raw },
    known?.detail,
  ));
}

/**
 * Sends the log's latest lines at once, then only the lines added since, read on each tick; a tick never overlaps the
 * read before it. A failed read ends the stream. Returns what stops it.
 */
function followLogs(
  read: () => Promise<readonly string[]>,
  emit: (chunk: { lines: readonly string[] }) => void,
  fail: (error: unknown) => void,
  every: (run: () => void) => () => void,
): () => void {
  let seen: readonly string[] | null = null;
  let reading = false;
  let stopped = false;
  const poll = async (): Promise<void> => {
    if (reading || stopped) return;
    reading = true;
    try {
      const lines = await read();
      if (stopped) return;
      const fresh = seen === null ? lines : appended(seen, lines);
      if (seen === null || fresh.length > 0) emit({ lines: fresh });
      seen = lines;
    } catch (error) {
      if (!stopped) fail(error);
    } finally {
      reading = false;
    }
  };
  const cancel = every(() => void poll());
  void poll();
  return () => {
    stopped = true;
    cancel();
  };
}

/**
 * The lines at the end of `next` that `previous` did not have, where both are the latest lines of one log: the longest
 * end of `previous` that `next` starts with is what they share. With none shared (the log restarted), all of `next`.
 */
function appended(previous: readonly string[], next: readonly string[]): readonly string[] {
  for (let from = 0; from < previous.length; from++) {
    const shared = previous.length - from;
    if (shared > next.length) continue;
    let same = true;
    for (let i = 0; same && i < shared; i++) same = previous[from + i] === next[i];
    if (same) return next.slice(shared);
  }
  return next;
}
