// What the owner does with the Check Health alert: "Fix it" (a reviewed build held to fixed safety rules), "Ask Lead"
// (the figures, ready in the message box) and "Not now". Nothing here starts work unless the owner asked for it.
import { isId, type RpcHandlerMap, type RpcOutput, type SessionId, type SliceId, type Workflow } from '@relay-v3/contract';
import { RoadmapStore, type BlobStore, type SqlConnection } from '@relay-v3/storage';
import { randomUUID } from 'node:crypto';
import { dismissCheckAlert, hasCheckAlert, readAlertHealth } from './check-health';

type CheckHealth = RpcOutput<'efficiency.report'>['checkHealth'];

/** The delivery workflow the fix runs on: it must review what was built before merging it. */
const FIX_WORKFLOW = 'bugfix';
const FIX_TITLE = 'Speed up the project checks safely';
/** Most bytes of figures the build's instructions carry. */
const FIGURE_BYTES = 2_000;

const SAFETY_RULES = `Rules that come before speed:
- Never delete, skip or weaken a test to save time.
- Keep every critical guard: security, permissions, data migration, recovery and data-loss protection checks stay as strict as they are.
- The number of tests run must not drop silently. Record it before and after, and explain any change.
- Prove each speed-up with matched timings: the same command, machine and processor limit, before and after, more than once.
- If you cannot prove a safe speed-up, change nothing and say why.`;

const seconds = (ms: number): string => `${Math.round(ms / 1000)}s`;

/** The alert's figures, one finding a line, in plain words. */
function figures({ waits, slowdowns, flakes }: CheckHealth): string {
  const where = ({ command, cwd }: { readonly command: string; readonly cwd: string }) => `\`${command}\`${cwd === '' || cwd === '.' ? '' : ` in ${cwd}`}`;
  const lines = [
    ...waits.map((wait) => `- Mostly waiting: ${where(wait)} takes about ${seconds(wait.avgDurationMs)} and keeps ${wait.cpuParallelism.toFixed(1)} of ${wait.avgCpuBudget.toFixed(1)} processors busy.`),
    ...slowdowns.map((slow) => `- Got slower: ${where(slow)} now takes ${seconds(slow.recentMs)}, up from ${seconds(slow.baselineMs)}.`),
    ...flakes.map((flake) => `- Flaky: ${flake.file} failed, then passed unchanged, on ${flake.slices} builds this week.`),
  ];
  const text = Buffer.from(lines.join('\n'));
  // A character cut in half at the limit is dropped.
  return text.length <= FIGURE_BYTES ? text.toString() : `${text.subarray(0, FIGURE_BYTES).toString().replace(/\uFFFD+$/, '')}…`;
}

export interface CheckFixPlaces {
  readonly conn: SqlConnection;
  readonly blobs: Pick<BlobStore, 'read'> | undefined;
  readonly now: () => number;
  readonly workflows: () => readonly Workflow[] | undefined;
  /** The engine's procedures, for `pipeline.build`; absent where nothing builds. */
  readonly handlers: Partial<RpcHandlerMap> | undefined;
}

export interface CheckActions {
  /** Creates the reviewed, safety-ruled speed-up task and starts it; its findings are dismissed with it. */
  fix(leadSessionId: SessionId | undefined): Promise<SliceId>;
  /** "Not now": dismisses the findings shown; new or worse ones raise the alert again. */
  dismiss(): void;
  /** What Lead Chat's message box is filled with. */
  question(): string;
}

function assertReviewed(workflows: readonly Workflow[] | undefined): void {
  const workflow = workflows?.find((each) => each.slug === FIX_WORKFLOW);
  const has = (type: 'review' | 'merge') => workflow?.steps.some((step) => step.step_type === type && step.enabled) === true;
  if (workflow?.kind !== 'delivery' || !has('review') || !has('merge')) {
    throw new Error('Fix it needs the "Bug fix" workflow with its review and merge steps on: fix or reset it in Workflows');
  }
}

export function checkActions({ conn, blobs, now, workflows, handlers }: CheckFixPlaces): CheckActions {
  const assertAlert = (): void => {
    if (!hasCheckAlert(conn)) throw new Error('There is no check alert any more');
  };
  const current = (): string => figures(readAlertHealth(conn, blobs, now()));
  return {
    async fix(leadSessionId) {
      const build = handlers?.['pipeline.build'];
      if (!build) throw new Error('This engine runs no builds');
      assertAlert();
      assertReviewed(workflows());
      const id = randomUUID();
      if (!isId('slice', id)) throw new Error(`randomUUID gave a non-canonical id ${id}`);
      const intent = `Make this project's checks faster and steadier. Relay's Check Health found:\n${current()}\n\n${SAFETY_RULES}`;
      // Made and the alert taken down together, so a second press finds nothing to fix.
      new RoadmapStore(conn, now).createQuickTask({ id, title: FIX_TITLE, intent, workflow: FIX_WORKFLOW }, () => dismissCheckAlert(conn, now()));
      await build({ target: 'slice', sliceId: id, ...(leadSessionId === undefined ? {} : { leadSessionId }) });
      return id;
    },
    dismiss: () => conn.transaction(() => dismissCheckAlert(conn, now())),
    question: () => {
      assertAlert();
      return `Let's look at the Check Health findings before changing anything:\n${current()}`;
    },
  };
}
