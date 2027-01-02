import { DEFAULT_WORKFLOW_TEMPLATES, FAILURE_POLICIES, isModelStepType, type MilestoneId, type SliceId, sliceStatusOf, type ViewPatch, type WorkflowDefinition, workflowProblemDetails, workflowProblems, type WorkflowStep } from '@relay-v3/contract';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, test } from 'vitest';
import { attemptFor, PROMOTE_WARNING, promotionOf, type QuickTask } from '../src/components/quick-task-state';
import { milestoneName, publishPhaseText, type Release, stepTrackOf } from '../src/components/release-parts';
import { defaultBump, milestoneLabel, type Train, trainGroups } from '../src/components/release-train';
import { cardGroups, cardMode, type Changes, scopeIds, statusWords, stepTitle } from '../src/components/roadmap-card-model';
import { railEntries, RailSliceTrack, SliceStepTrack, SliceTrack, slotWaitLabel, trackLayout } from '../src/components/SliceStepTrack';
import { nodeTransition, type S1StepTrack, stepCellPosition } from '../src/components/StepTrack';
import { cronToVisual, describeCron, nextCronRuns, visualToCron } from '../src/components/trigger-schedule';
import { cueOf, indexOf, type Milestone, milestoneProgress, pullIndex, statusText } from '../src/components/work-index';
import { canOwn, pullOwnState, type PullRow, pullSignals } from '../src/components/work-pulls/pull-row-model';
import { STEP_OUTPUT } from '../src/components/workflow-canvas/step-output';
import { applyWorkflowEdit, checkSummary, formatWorkflowProblems, insertWorkflowStep, layoutWorkflow, moveWorkflowStep, PALETTE_TITLE, parseLimitMinutes, removeWorkflowStep, renameWorkflowStep, reorderStepModels, slugify, stepLimits, stepNameProblem, stepPalette } from '../src/components/workflow-canvas/workflow-model';
import { quickSlicesOf } from '../src/components/WorkReleases';
import { deriveWorkspaceTitle, groupWorkspaces, handOffWords, handOverBlocker, progressOf, replyOf, slotLine, targetOf } from '../src/components/worktrees/worktree-state';
import type { ViewValue } from '../src/transport/ws';

describe('StepTrack', () => {
  const WEB_SRC = join(dirname(dirname(fileURLToPath(import.meta.url))), 'src');
  const COMPONENTS_DIR = join(WEB_SRC, 'components');
  const STEP_TRACK_FILE = join(COMPONENTS_DIR, 'StepTrack.tsx');
  const TRACK_TAG = /<(S1StepTrack|SliceStepTrack|SliceTrack|RailSliceTrack)\b/g;
  const SHRINK_CLASS = /\b(?:w-fit|self-center|mx-auto|max-w-[\w[\]-]+)/;

  const NODE_DIAMETER = 16;
  const NODE_RADIUS = NODE_DIAMETER / 2;
  const CONNECTOR_GAP = 4;

  const BASIS_PX: Record<string, number> = { 0: 0, 2: 8 };

  /**
   * Derives flex sizing from the exact merged class string the cell renders (`cellClass` already went
   * through `cn`), so a utility tailwind-merge drops — e.g. a `basis-*` before a `flex-<n>` — fails here.
   */
  function parseCellGeometry(cell: ReturnType<typeof stepCellPosition>) {
    const tokens = cell.cellClass.split(/\s+/);
    const basis = tokens.filter((token) => token.startsWith('basis-'));
    const grow = tokens.filter((token) => /^grow(?:-\d+)?$/.test(token));
    const shorthand = tokens.filter((token) => /^flex-(?:\d+|auto|initial|none)$/.test(token));
    const basisPx = basis.length === 1 ? BASIS_PX[basis[0]!.slice('basis-'.length)] : undefined;
    if (basisPx === undefined || grow.length !== 1 || shorthand.length) {
      throw new Error(`Unexpected flex tokens in rendered cellClass: "${cell.cellClass}"`);
    }
    return { basisPx, grow: grow[0] === 'grow' ? 1 : Number(grow[0]!.slice('grow-'.length)) };
  }

  function parseConnectorSpan(connector: string, width: number, nodeCenter: number) {
    if (connector === 'left-5 right-0') return { start: 20, end: width };
    if (connector === 'left-0 right-5') return { start: 0, end: width - 20 };
    if (connector === 'left-0 right-[calc(50%+12px)]') return { start: 0, end: nodeCenter - (NODE_RADIUS + CONNECTOR_GAP) };
    if (connector === 'left-[calc(50%+12px)] right-0') return { start: nodeCenter + (NODE_RADIUS + CONNECTOR_GAP), end: width };
    throw new Error(`Unexpected connector offset class: "${connector}"`);
  }

  function layoutTrack(total: number, trackWidth: number) {
    const cells = Array.from({ length: total }, (_, index) => stepCellPosition(index, total));
    const specs = cells.map(parseCellGeometry);
    const totalBasis = specs.reduce((sum, spec) => sum + spec.basisPx, 0);
    const totalGrow = specs.reduce((sum, spec) => sum + spec.grow, 0);
    const free = trackWidth - totalBasis;

    let cursor = 0;
    return cells.map((cell, index) => {
      const spec = specs[index]!;
      const width = spec.basisPx + (free * spec.grow) / totalGrow;
      const cellLeft = cursor;
      cursor += width;

      const localCenter = cell.align === 'start'
        ? NODE_RADIUS
        : cell.align === 'end'
          ? width - NODE_RADIUS
          : width / 2;
      const center = cellLeft + localCenter;
      const leftSpan = cell.leftConnector ? parseConnectorSpan(cell.leftConnector, width, localCenter) : undefined;
      const rightSpan = cell.rightConnector ? parseConnectorSpan(cell.rightConnector, width, localCenter) : undefined;

      return {
        cell,
        cellLeft,
        cellRight: cursor,
        nodeLeft: center - NODE_RADIUS,
        nodeRight: center + NODE_RADIUS,
        center,
        leftConnector: leftSpan ? { start: cellLeft + leftSpan.start, end: cellLeft + leftSpan.end } : undefined,
        rightConnector: rightSpan ? { start: cellLeft + rightSpan.start, end: cellLeft + rightSpan.end } : undefined,
      };
    });
  }

  function listTsxFiles(dir: string): string[] {
    const entries = readdirSync(dir, { withFileTypes: true });
    return entries.flatMap((entry) => {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) return listTsxFiles(full);
      return entry.name.endsWith('.tsx') ? [full] : [];
    });
  }

  /** Collects opening JSX tags that wrap `offset` without having closed before it inside the same component source segment. */
  function enclosingOpeningTags(source: string, offset: number): string[] {
    const before = source.slice(0, offset);
    const boundary = Math.max(before.lastIndexOf('\nfunction '), before.lastIndexOf('\nexport function '));
    const segment = boundary >= 0 ? before.slice(boundary) : before;
    const tagPattern = /<\/([A-Za-z][A-Za-z0-9.]*)\s*>|<([A-Za-z][A-Za-z0-9.]*)(?=[\s/>])((?:"[^"]*"|'[^']*'|`[^`]*`|{[^}]*}|[^>])*)(\/?)>/g;
    const stack: { name: string; raw: string }[] = [];

    for (const match of segment.matchAll(tagPattern)) {
      const closingName = match[1];
      if (closingName) {
        for (let i = stack.length - 1; i >= 0; i -= 1) {
          if (stack[i]!.name === closingName) {
            stack.length = i;
            break;
          }
        }
        continue;
      }
      const openName = match[2]!;
      const selfClosing = match[4] === '/';
      if (!selfClosing) stack.push({ name: openName, raw: match[0] });
    }
    return stack.map((item) => item.raw);
  }

  describe('stepCellPosition geometry', () => {
    it.each([1, 2, 3, 4, 6])('anchors edges and spaces %i-step tracks at equal intervals', (count) => {
      const trackWidth = 480;
      const boxes = layoutTrack(count, trackWidth);

      expect(boxes[0]!.cell.align).toBe('start');
      expect(boxes[0]!.cell.triggerAlignClass).toBe('items-start text-left');
      expect(boxes[0]!.cell.leftConnector).toBeUndefined();
      expect(boxes[0]!.nodeLeft).toBeCloseTo(0, 6);
      expect(boxes[0]!.center).toBeCloseTo(NODE_RADIUS, 6);

      if (count === 1) {
        expect(boxes[0]!.cell.rightConnector).toBeUndefined();
        return;
      }

      const last = boxes[count - 1]!;
      expect(last.cell.align).toBe('end');
      expect(last.cell.triggerAlignClass).toBe('items-end text-right');
      expect(last.cell.rightConnector).toBeUndefined();
      expect(last.nodeRight).toBeCloseTo(trackWidth, 6);
      expect(last.center).toBeCloseTo(trackWidth - NODE_RADIUS, 6);

      const expectedPitch = (trackWidth - NODE_DIAMETER) / (count - 1);
      const expectedConnectorLength = expectedPitch - NODE_DIAMETER - CONNECTOR_GAP * 2;

      for (let i = 0; i < count; i += 1) {
        const box = boxes[i]!;
        expect(box.center).toBeCloseTo(NODE_RADIUS + i * expectedPitch, 6);
        if (i > 0 && i < count - 1) {
          expect(box.cell.align).toBe('center');
          expect(box.cell.triggerAlignClass).toBe('items-center text-center');
        }
        if (i < count - 1) {
          const next = boxes[i + 1]!;
          expect(next.center - box.center).toBeCloseTo(expectedPitch, 6);
          expect(box.rightConnector!.start).toBeCloseTo(box.nodeRight + CONNECTOR_GAP, 6);
          expect(box.rightConnector!.end).toBeCloseTo(next.leftConnector!.start, 6);
          expect(next.leftConnector!.end).toBeCloseTo(next.nodeLeft - CONNECTOR_GAP, 6);
          expect(next.leftConnector!.end - box.rightConnector!.start).toBeCloseTo(expectedConnectorLength, 6);
        }
      }
    });
  });

  describe('nodeTransition guard', () => {
    it('fires check-in only on non-done → done transitions after mount', () => {
      expect(nodeTransition(undefined, 'done')).toBe('none');
      expect(nodeTransition('done', 'done')).toBe('none');
      expect(nodeTransition('active', 'done')).toBe('check-in');
      expect(nodeTransition('pending', 'done')).toBe('check-in');
      expect(nodeTransition('done', 'looped')).toBe('none');
      expect(nodeTransition('active', 'failed')).toBe('none');
    });
  });

  describe('StepTrack source and caller width guards', () => {
    it('keeps <ol aria-label="Steps"> full-width and applies explicit alignment on StepContent triggers', () => {
      const source = readFileSync(STEP_TRACK_FILE, 'utf8');
      const olTag = /<ol aria-label="Steps"[^>]*>/.exec(source)?.[0];
      expect(olTag).toBeDefined();
      expect(olTag).toContain('w-full');
      expect(source).not.toContain('[align-items:inherit]');
      expect(source).toContain('alignClass={cell.triggerAlignClass}');
    });

    it('prevents every StepTrack caller from wrapping the track in width-shrinking containers', () => {
      const callers = new Set<string>();
      const violations: string[] = [];

      for (const file of listTsxFiles(WEB_SRC)) {
        if (file === STEP_TRACK_FILE) continue;
        const source = readFileSync(file, 'utf8');
        for (const match of source.matchAll(TRACK_TAG)) {
          const rel = relative(WEB_SRC, file);
          callers.add(rel);
          for (const tag of enclosingOpeningTags(source, match.index ?? 0)) {
            const hit = SHRINK_CLASS.exec(tag);
            if (hit) violations.push(`${rel} <${match[1]}> wrapped by "${hit[0]}" in ${tag.slice(0, 120)}`);
          }
        }
      }

      expect(callers.size).toBeGreaterThanOrEqual(7);
      expect(violations).toEqual([]);
    });
  });
});

describe('SliceStepTrack', () => {
  const building = sliceStatusOf({ state: 'active', hold: null, nextRetryAt: null });
  const stopped = sliceStatusOf({ state: 'active', hold: { code: 'stopped', reason: 'stopped', since: 1 }, nextRetryAt: null });
  const mergeFailed = sliceStatusOf({ state: 'active', hold: { code: 'merge_failed', reason: 'conflict', since: 1 }, nextRetryAt: null });

  const names = ['build', 'test', 'review', 'repair', 'merge'];
  const types = { build: 'agent', test: 'command', review: 'review', repair: 'repair', merge: 'merge' };
  const ran: Record<string, 'succeeded' | 'failed'> = { build: 'succeeded', test: 'succeeded', review: 'succeeded', repair: 'succeeded' };

  type LoopBack = { readonly from: string; readonly to: string };
  type DetailProp = Parameters<typeof SliceStepTrack>[0]['detail'];
  type StepRow = DetailProp['steps'][number];
  type RailSlice = Parameters<typeof railEntries>[0];
  type TrackElement = { props: Parameters<typeof SliceTrack>[0] };

  const layoutOf = ({ entries, current, status, loopBack, projected }: TrackElement['props']) =>
    trackLayout(entries, current, status, loopBack, projected);

  const states = (entries: Parameters<typeof trackLayout>[0], current: string | null, status = building, loopBack?: LoopBack) =>
    trackLayout(entries, current, status, loopBack).steps.map(({ entry, state }) => `${entry.name}:${state}`);

  const railOf = (
    currentStep: string,
    stepNames: string[],
    stepOutcomes: Record<string, 'succeeded' | 'failed'>,
    loopBack?: LoopBack,
    stepDurationsMs: (number | null)[] = [],
  ): RailSlice => ({
    currentStep,
    stepNames,
    stepOutcomes,
    stepTypes: types,
    stepDurationsMs,
    ...(loopBack ? { loopBack } : {}),
    budgetCapReached: undefined,
  } as unknown as RailSlice);

  const stepRow = (name: string, status: string, durationMs: number | null = null): StepRow => ({
    name,
    type: types[name as keyof typeof types] ?? 'agent',
    status,
    durationMs,
    endedAt: status === 'running' ? null : 1000,
  });

  const renderDetail = (detail: DetailProp, status = building, now = 5000) => {
    const element = SliceStepTrack({ detail, status, now }) as unknown as TrackElement;
    return { element, layout: layoutOf(element.props) };
  };

  describe('trackLayout', () => {
    it('draws explicit engine loopBack and marks its origin as looped', () => {
      const entries = [
        { name: 'build', status: 'succeeded' },
        { name: 'test', status: 'running' },
        { name: 'review', status: 'pending' },
        { name: 'repair', status: 'succeeded' },
        { name: 'merge', status: 'pending' },
      ];
      const loopBack = { from: 'repair', to: 'test' };
      expect(trackLayout(entries, 'test', building, loopBack).loopBack).toEqual({ from: 3, to: 1 });
      expect(states(entries, 'test', building, loopBack)).toEqual(['build:done', 'test:active', 'review:pending', 'repair:looped', 'merge:pending']);

      // Moves the arrow to review once review runs.
      const reviewing = entries.map(entry => entry.name === 'test' ? { ...entry, status: 'succeeded' } : entry.name === 'review' ? { ...entry, status: 'running' } : entry);
      const reviewLoop = { from: 'repair', to: 'review' };
      expect(trackLayout(reviewing, 'review', building, reviewLoop).loopBack).toEqual({ from: 3, to: 2 });
      expect(states(reviewing, 'review', building, reviewLoop)).toEqual(['build:done', 'test:done', 'review:active', 'repair:looped', 'merge:pending']);
    });

    it('leaves stale roadmapScope attempts after the current step pending without an arrow', () => {
      const fallback = [
        { name: 'build', status: 'succeeded' },
        { name: 'test', status: 'running' },
        { name: 'review', status: 'succeeded' },
        { name: 'repair', type: 'repair', status: 'succeeded' },
        { name: 'merge', status: 'pending' },
      ];
      expect(trackLayout(fallback, 'test', building).loopBack).toBeUndefined();
      expect(states(fallback, 'test', building)).toEqual(['build:done', 'test:active', 'review:pending', 'repair:pending', 'merge:pending']);
    });

    it('keeps projected downstream outcomes on a stopped rail without an arrow', () => {
      const slice = railOf('test', ['build', 'test', 'repair'], { build: 'succeeded', repair: 'succeeded' });
      const { props } = RailSliceTrack({ slice, status: stopped, elapsedMs: undefined }) as unknown as TrackElement;
      const layout = layoutOf(props);
      expect(layout.loopBack).toBeUndefined();
      expect(layout.steps.map(({ entry, state }) => `${entry.name}:${state}`)).toEqual(['build:done', 'test:failed', 'repair:done']);
    });

    it('ignores loopBack when either step is missing or not behind its target', () => {
      const entries = [
        { name: 'build', status: 'succeeded' },
        { name: 'test', status: 'running' },
        { name: 'repair', status: 'succeeded' },
      ];
      expect(trackLayout(entries, 'test', building, { from: 'missing', to: 'test' }).loopBack).toBeUndefined();
      expect(trackLayout(entries, 'test', building, { from: 'repair', to: 'missing' }).loopBack).toBeUndefined();
      expect(trackLayout(entries, 'test', building, { from: 'test', to: 'repair' }).loopBack).toBeUndefined();
      expect(states(entries, 'test', building, { from: 'test', to: 'repair' })).toEqual(['build:done', 'test:active', 'repair:done']);
    });

    it('preserves engine entry order and hides failed unreached recovery steps on fallback', () => {
      const ordered = [
        { name: 'build', status: 'succeeded' },
        { name: 'resolve_conflict', status: 'running' },
        { name: 'merge', status: 'pending' },
      ];
      expect(states(ordered, 'resolve_conflict')).toEqual(['build:done', 'resolve_conflict:active', 'merge:pending']);

      const withFailedRepair = [
        { name: 'build', status: 'succeeded' },
        { name: 'test', status: 'running' },
        { name: 'repair', type: 'repair', status: 'failed' },
        { name: 'merge', status: 'pending' },
      ];
      expect(states(withFailedRepair, 'test')).toEqual(['build:done', 'test:active', 'merge:pending']);
    });
  });

  describe('railEntries and RailSliceTrack', () => {
    it('projects workRail repair loopBack without recovery flags', () => {
      const slice = railOf('test', names, { build: 'succeeded', repair: 'succeeded' }, { from: 'repair', to: 'test' }, [9, null, null, 4, null]);
      const entries = railEntries(slice, building, 5);
      expect(entries).toEqual([
        { name: 'build', type: 'agent', status: 'succeeded', ms: 9 },
        { name: 'test', type: 'command', status: 'running', ms: 5 },
        { name: 'review', type: 'review', status: 'pending', ms: null },
        { name: 'repair', type: 'repair', status: 'succeeded', ms: 4 },
        { name: 'merge', type: 'merge', status: 'pending', ms: null },
      ]);
      const element = RailSliceTrack({ slice, status: building, elapsedMs: 5 }) as unknown as TrackElement;
      expect(element.props.loopBack).toEqual({ from: 'repair', to: 'test' });
      expect(states(element.props.entries, element.props.current, building, element.props.loopBack))
        .toEqual(['build:done', 'test:active', 'review:pending', 'repair:looped', 'merge:pending']);
    });

    it('renders in-scope vs scope-warned rebase repair and merge_failed straight from stepOutcomes', () => {
      const rebased = ['build', 'test', 'review', 'repair', 'rebase_repair', 'merge'];
      const inScope = railOf('test', rebased, { build: 'succeeded', review: 'succeeded', repair: 'succeeded', rebase_repair: 'succeeded' }, { from: 'rebase_repair', to: 'test' });
      expect(states(railEntries(inScope, building, 5), 'test', building, inScope.loopBack))
        .toEqual(['build:done', 'test:active', 'review:done', 'repair:done', 'rebase_repair:looped', 'merge:pending']);

      const scopeWarned = railOf('test', rebased, { build: 'succeeded', repair: 'succeeded', rebase_repair: 'succeeded' }, { from: 'rebase_repair', to: 'test' });
      expect(states(railEntries(scopeWarned, building, 5), 'test', building, scopeWarned.loopBack))
        .toEqual(['build:done', 'test:active', 'review:pending', 'repair:done', 'rebase_repair:looped', 'merge:pending']);

      const failed = railOf('merge', names, ran);
      expect(states(railEntries(failed, mergeFailed, 5), 'merge', mergeFailed).at(-1)).toBe('merge:failed');
    });
  });

  describe('SliceStepTrack', () => {
    it('renders engine stepNames, stepOutcomes, and loopBack while keeping step durations from detail.steps', () => {
      const rebased = ['build', 'test', 'review', 'human_gate', 'repair', 'rebase_repair', 'merge'];
      const detail: DetailProp = {
        currentStep: 'test',
        stepNames: rebased,
        stepOutcomes: { build: 'succeeded', human_gate: 'succeeded', repair: 'succeeded', rebase_repair: 'succeeded' },
        loopBack: { from: 'rebase_repair', to: 'test' },
        holdDetail: null,
        steps: [
          stepRow('build', 'succeeded', 12_000),
          stepRow('test', 'running', null),
          // Stale success row omitted from stepOutcomes (scope-warned rebase repair) must stay pending.
          stepRow('review', 'succeeded', 8_000),
          stepRow('repair', 'succeeded', 5_000),
          stepRow('rebase_repair', 'succeeded', 7_000),
        ],
      };
      const { element, layout } = renderDetail(detail);
      expect(element.props.loopBack).toEqual({ from: 'rebase_repair', to: 'test' });
      expect(layout.loopBack).toEqual({ from: 5, to: 1 });
      expect(layout.steps.map(({ entry, state }) => `${entry.name}:${state}`)).toEqual([
        'build:done',
        'test:active',
        'review:pending',
        'human_gate:done',
        'repair:done',
        'rebase_repair:looped',
        'merge:pending',
      ]);
      expect(element.props.entries.find(entry => entry.name === 'build')?.ms).toBe(12_000);
      expect(element.props.entries.find(entry => entry.name === 'human_gate')?.ms).toBeUndefined();
    });

    it('keeps in-scope rebase_repair review done', () => {
      const inScope: DetailProp = {
        currentStep: 'test',
        stepNames: ['build', 'test', 'review', 'repair', 'rebase_repair', 'merge'],
        stepOutcomes: { build: 'succeeded', review: 'succeeded', repair: 'succeeded', rebase_repair: 'succeeded' },
        loopBack: { from: 'rebase_repair', to: 'test' },
        holdDetail: null,
        steps: [stepRow('build', 'succeeded', 9_000), stepRow('test', 'running', null), stepRow('review', 'succeeded', 4_000)],
      };
      expect(renderDetail(inScope).layout.steps.map(({ entry, state }) => `${entry.name}:${state}`))
        .toEqual(['build:done', 'test:active', 'review:done', 'repair:done', 'rebase_repair:looped', 'merge:pending']);
    });

    it('only keeps downstream successes without an arrow when detail supplies outcomes', () => {
      const legacy = {
        currentStep: 'test',
        holdDetail: null,
        steps: [stepRow('build', 'succeeded'), stepRow('test', 'failed'), stepRow('repair', 'succeeded')],
      };
      const { layout } = renderDetail(legacy, stopped);
      expect(layout.loopBack).toBeUndefined();
      expect(layout.steps.map(({ entry, state }) => `${entry.name}:${state}`)).toEqual(['build:done', 'test:failed', 'repair:pending']);

      const projected = renderDetail({
        ...legacy,
        stepNames: ['build', 'test', 'repair'],
        stepOutcomes: { build: 'succeeded', repair: 'succeeded' },
      }, stopped);
      expect(projected.layout.steps.at(-1)?.state).toBe('done');
    });
  });

  it('says which slot a running step is queued for instead of "Running", on the rail and Overview tracks', () => {
    type Wait = 'test_slot' | 'agent_slot' | null;
    const testTooltip = (track: unknown) => {
      const drawn = SliceTrack((track as TrackElement).props) as { props: { children: { props: Parameters<typeof S1StepTrack>[0] } } };
      return drawn.props.children.props.steps.find(step => step.label === 'Test')?.tooltip;
    };
    const rail = (waitingFor: Wait) =>
      testTooltip(RailSliceTrack({ slice: { ...railOf('test', names, { build: 'succeeded' }), waitingFor }, status: building, elapsedMs: undefined }));
    const detail: DetailProp = { currentStep: 'test', holdDetail: null, steps: [stepRow('build', 'succeeded'), stepRow('test', 'running')] };
    const overview = (waitingFor: Wait, currentStep = 'test') =>
      testTooltip(SliceStepTrack({ detail, status: building, now: 5000, live: { currentStep, waitingFor } }));

    for (const tooltip of [rail, overview]) {
      expect([tooltip('test_slot'), tooltip('agent_slot'), tooltip(null)])
        .toEqual(['Test · Waiting for test slot', 'Test · Waiting for build slot', 'Test · Running']);
    }
    expect(overview('agent_slot', 'build')).toBe('Test · Running');
    expect(slotWaitLabel('test_slot', stopped)).toBeUndefined();
  });

  describe('honest labels, live merge phase and sign-off on the track', () => {
    const stepsOf = (track: unknown) => {
      const drawn = SliceTrack((track as TrackElement).props) as { props: { children: { props: Parameters<typeof S1StepTrack>[0] } } };
      return drawn.props.children.props.steps;
    };
    const rail = (slice: RailSlice, status = building) => stepsOf(RailSliceTrack({ slice, status, elapsedMs: undefined }));
    const signoff = sliceStatusOf({ state: 'active', hold: { code: 'owner_requested', reason: 'Confirm these checks before merging: Empty state copy', since: 1 }, nextRetryAt: null });
    it('names recovery steps from the shared list, keeps old rebase repair as Merge repair, and Deliver when checks are off', () => {
      const all = ['build', 'check_repair', 'post_rebase_repair', 'resolve_conflict', 'rebase_repair', 'merge'];
      const slice = railOf('merge', all, { build: 'succeeded', check_repair: 'succeeded', post_rebase_repair: 'succeeded', resolve_conflict: 'succeeded', rebase_repair: 'succeeded' });
      expect(rail(slice).map(step => step.label)).toEqual(['Build', 'Check repair', 'Post-rebase repair', 'Conflict resolution', 'Merge repair', 'Check & deliver']);
      expect(rail({ ...slice, checksOff: true }).at(-1)?.label).toBe('Deliver');
    });

    it('says the live merge phase, with its count, on the merge step tooltip, even before the merge step was dispatched', () => {
      const slice = { ...railOf('merge', names, ran), mergeActivity: { phase: 'batch_checking', count: 3 } } as RailSlice;
      expect(rail(slice).at(-1)?.tooltip).toBe('Check & deliver · Batch-checking 3 slices');
      // A slot wait or a retry still says so first.
      expect(rail({ ...slice, waitingFor: 'test_slot' }).at(-1)?.tooltip).toBe('Check & deliver · Waiting for test slot');

      const detail = { currentStep: 'merge', holdDetail: null, steps: [stepRow('build', 'succeeded')], stepNames: ['build', 'merge'], mergeActivity: { phase: 'queued', count: 2 } } as DetailProp;
      expect(stepsOf(SliceStepTrack({ detail, status: building, now: 5000 })).at(-1)?.tooltip).toBe('Check & deliver · Queued behind 2 slices');
    });

    it('distinguishes pending sign-off from a failed merge without claiming the checks passed', () => {
      const slice = railOf('merge', names, ran);
      const signedOff = { label: 'Check & deliver', state: 'needs_user', tooltip: 'Check & deliver · Needs your sign-off' };
      expect(rail(slice, signoff).at(-1)).toMatchObject(signedOff);
      expect(rail(slice, signoff).at(-1)?.duration).toBeUndefined();
      expect(rail(railOf('test', names, ran), signoff).find(step => step.label === 'Test')?.state).toBe('needs_user');
      expect(rail(slice, mergeFailed).at(-1)?.state).toBe('failed');
      // The card's fallback track: roadmapScope attempts, where the paused merge is stored as a failed attempt with no type.
      const raw = [{ name: 'build', status: 'succeeded' }, { name: 'merge', status: 'failed' }];
      expect(stepsOf({ props: { entries: raw, current: 'merge', status: signoff } }).at(-1)).toMatchObject(signedOff);
    });
  });
});

describe('release-parts', () => {
  const releaseStub = (over: Partial<Release>): Release => ({
    releaseId: 'rel-1', milestoneId: null, milestoneCode: null, milestoneTitle: 'Title', version: 'v1.0.0', state: 'awaiting_gate',
    notes: '', notYet: false, notYetNote: null, steps: [], lastError: null, publishPhase: null, commitId: null, releasedAt: null, updatedAt: 0, ...over,
  });

  describe('stepTrackOf', () => {
    it('words step names through the shared label helper', () => {
      const steps = [{ name: 'release_notes', type: 'notes', status: 'succeeded' }, { name: 'release_gate', type: 'gate', status: 'waiting' }] as Parameters<typeof stepTrackOf>[0];
      expect(stepTrackOf(steps).map((step) => step.label)).toEqual(['Release notes', 'Release gate']);
    });
  });

  describe('milestoneName and milestoneLabel', () => {
    it('omits slug codes that duplicate the title and keeps distinct codes', () => {
      expect(milestoneName(releaseStub({ milestoneCode: 'side-requests', milestoneTitle: 'Side Requests' }))).toBe('Side Requests');
      expect(milestoneName(releaseStub({ milestoneCode: 'M143', milestoneTitle: 'Title' }))).toBe('M143 · Title');
      expect(milestoneName(releaseStub({ milestoneCode: null, milestoneTitle: 'Side Requests' }))).toBe('Side Requests');

      expect(milestoneLabel({ code: 'side-requests', title: 'Side Requests' })).toBe('Side Requests');
      expect(milestoneLabel({ code: 'M143', title: 'Title' })).toBe('M143');
      expect(milestoneLabel({ code: null, title: 'Side Requests' })).toBe('Side Requests');
    });
  });

  describe('publishPhaseText', () => {
    it('returns the phase label only while running with a publishPhase', () => {
      expect(publishPhaseText(releaseStub({ state: 'running', publishPhase: 'build' }))).toBe('Building image…');
      expect(publishPhaseText(releaseStub({ state: 'running', publishPhase: 'verify' }))).toBe('Verifying images…');
      expect(publishPhaseText(releaseStub({ state: 'running', publishPhase: 'git' }))).toBe('Tagging & pushing git…');
      expect(publishPhaseText(releaseStub({ state: 'running', publishPhase: 'push' }))).toBe('Pushing image…');
      expect(publishPhaseText(releaseStub({ state: 'running', publishPhase: null }))).toBeNull();
      expect(publishPhaseText(releaseStub({ state: 'held', publishPhase: 'push' }))).toBeNull();
      expect(publishPhaseText(releaseStub({ state: 'released', publishPhase: 'push' }))).toBeNull();
    });
  });

  describe('standalone quick tasks', () => {
    const slice = (sliceId: string, milestoneId: string | null) => ({ sliceId, milestoneId, milestoneCode: null, milestoneTitle: null, title: sliceId, commitId: null });
    const train = (slices: ReturnType<typeof slice>[], milestones: Train['milestones'] = []) => ({ targetBranch: null, slices, milestones }) as unknown as Train;
    const milestone = { milestoneId: 'm1', code: 'M1', title: 'Engine', readyCount: 1, totalCount: 2, complete: false } as Train['milestones'][number];

    it('groups a train\'s quick tasks once, after the milestones, and defaults only a quick-only train to a patch', () => {
      const mixed = train([slice('a', 'm1'), slice('q1', null), slice('q2', null)], [milestone]);
      expect(trainGroups(mixed).map((group) => [group.key, group.chip, group.slices.map((row) => row.sliceId)])).toEqual([
        ['m1', 'M1 · 1', ['a']], ['quick', 'Quick tasks · 2', ['q1', 'q2']],
      ]);
      expect(trainGroups(train([slice('a', 'm1')], [milestone])).map((group) => group.key)).toEqual(['m1']);
      expect([defaultBump(mixed), defaultBump(train([slice('q1', null)])), defaultBump(null)]).toEqual(['minor', 'patch', 'minor']);
    });

    it('lists a release\'s quick tasks as rows with no roadmap code', () => {
      const release = releaseStub({ state: 'released', quickTasks: [{ sliceId: 'q1' as never, title: 'Fix', state: 'released', workflowSlug: 'quick' }] });
      expect(quickSlicesOf(release).map((row) => [row.sliceId, row.state, row.code])).toEqual([['q1', 'released', undefined]]);
    });
  });
});

describe('roadmap-card-model', () => {
  type Scope = ViewValue<'roadmapScope'>;
  const sid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}` as SliceId;
  const M1 = '11111111-0000-4000-8000-000000000001' as MilestoneId;
  const live = (n: number, milestoneId: MilestoneId | null): Scope['slices'][number] => ({
    sliceId: sid(n), milestoneId, position: n, title: `Slice ${n}`, state: 'planned', hold: null, nextRetryAt: null,
    workflowSlug: 'feature', currentStep: null, outcome: '', steps: [], checks: { met: 0, total: 0 },
    timing: { createdAt: 0, startedAt: null, endedAt: null, mergeMs: null, currentStepStartedAt: null },
  });

  test('quick tasks name no milestone: none is subscribed to, and they group last with no milestone code', () => {
    const changes: Changes = {
      milestones: [],
      slices: [
        { sliceId: sid(1), milestoneId: null, op: 'created', title: 'Slice 1' },
        { sliceId: sid(2), milestoneId: M1, op: 'created', title: 'Slice 2' },
      ],
    };
    expect(scopeIds(changes).milestoneIds).toEqual([M1]);
    expect(cardMode({ milestones: [], slices: changes.slices.slice(0, 1) })).toBe('slice');

    const groups = cardGroups(changes, { milestones: [], slices: [live(1, null), live(2, M1)] }, true);

    expect(groups.map((g) => [g.milestoneId, g.title, g.mark, g.rows.map((row) => row.code)])).toEqual([
      [M1, '', null, ['— · 2']],
      [null, 'Quick tasks', null, [null]],
    ]);
  });

  test('step and status words come from the shared owner labels', () => {
    expect(['resolve_conflict', 'check_repair', 'post_rebase_repair', 'rebase_repair'].map((name) => stepTitle(name, 'repair', undefined)))
      .toEqual(['Conflict resolution', 'Check repair', 'Post-rebase repair', 'Merge repair']);
    expect([stepTitle('merge', 'merge', undefined), stepTitle('merge', 'merge', true), stepTitle('fix-review', 'agent', undefined)])
      .toEqual(['Check & deliver', 'Deliver', 'Fix review']);

    const hold = (code: 'waiting_owner' | 'owner_requested' | 'merge_failed' | 'needs_decision', reason = 'why') =>
      sliceStatusOf({ state: 'active', hold: { code, reason, since: 1 }, nextRetryAt: null });
    const building = sliceStatusOf({ state: 'active', hold: null, nextRetryAt: null });
    expect(statusWords(building, { phase: 'queued', count: 2 })).toBe('Queued behind 2 slices');
    expect(statusWords(building)).toBe('Running');
    expect(statusWords(sliceStatusOf({ ...live(1, M1), state: 'completed' }))).toBe('Complete locally');
    expect([
      statusWords(hold('owner_requested', 'Confirm these checks before merging: Empty state copy')),
      statusWords(hold('owner_requested', 'Checks not ruled: copy (Empty state copy)')),
      statusWords(hold('owner_requested', 'Please look at this')),
      statusWords(hold('waiting_owner')),
    ]).toEqual(['Needs your sign-off', 'Needs your sign-off', 'Needs sign-off', 'Ready for review']);
    expect([
      statusWords(hold('merge_failed', 'The build still fails its tests after 2 automatic repairs. Fix it on the slice’s branch, then retry the merge.')),
      statusWords(hold('merge_failed', 'The build fails its tests once it’s brought up to date with the main branch. Fix it on the slice’s branch, then retry the merge.')),
      statusWords(hold('merge_failed', "The build still fails the project's checks after 2 automatic repairs. Fix it on the slice’s branch, then retry the merge.")),
      statusWords(hold('merge_failed', 'The build fails the project’s checks once it’s brought up to date with the main branch.')),
      statusWords(hold('merge_failed', 'This slice clashes with newer work on the main branch.')),
      statusWords(hold('merge_failed', 'The slice couldn’t be merged. Open the build to see why, then retry the merge.')),
    ]).toEqual(['Checks still failing', 'Checks still failing', 'Checks still failing', 'Checks still failing', 'Merge conflict', 'Merge conflict']);
    expect(statusWords(hold('needs_decision'))).toBe('Needs decision');
  });
});

describe('work-index', () => {
  const building = sliceStatusOf({ state: 'active', hold: null, nextRetryAt: null });
  const held = (code: 'owner_requested' | 'merge_failed', reason: string) => sliceStatusOf({ state: 'active', hold: { code, reason, since: 1 }, nextRetryAt: null });
  const step = { text: 'merge', tone: 'step' } as const;

  test('a merging row says a slot wait first, then its live merge phase, the sign-off pause or failing checks, otherwise the status with its step', () => {
    expect(statusText(building, step)).toBe('Running · merge');
    expect(statusText(building, step, { mergeActivity: { phase: 'batch_checking', count: 3 } })).toBe('Batch-checking 3 slices');
    expect(statusText(building, step, { mergeActivity: { phase: 'queued', count: 2 } })).toBe('Queued behind 2 slices');
    expect(statusText(building, step, { mergeActivity: { phase: 'checking' }, waitingFor: 'test_slot' })).toBe('Waiting for test slot');
    expect(statusText(held('owner_requested', 'Confirm these checks before merging: Empty state copy'), null)).toBe('Needs your sign-off');
    expect(statusText(held('merge_failed', 'The build still fails its tests after 2 repairs.'), null)).toBe('Checks still failing');
  });

  test('compact-pr-card-line keeps local completion separate from a linked PR and qualifies incomplete evidence', () => {
    const sliceId = 's1' as SliceId;
    const milestoneId = 'm1' as MilestoneId;
    const repo = 'team/app';
    const slice: Milestone['slices'][number] = {
      sliceId, title: 'Filters', state: 'completed', hold: null, nextRetryAt: null, currentStep: null,
      workflowSlug: 'feature', releaseId: null, deps: [], prNumber: 12, prUrl: 'https://github.com/team/app/pull/12', prState: 'open',
    };
    const index = indexOf({ milestones: [{ milestoneId, title: 'Guide', code: 'M1', purpose: '', status: 'active', slices: [slice] }] });
    const entry = index.entries.get(sliceId)!;
    const row = {
      repo, prNumber: 12, prKind: 'slice', localId: sliceId, headSha: null, state: 'OPEN', stale: false,
      checks: 'FAILURE', review: 'CHANGES_REQUESTED', openThreads: 2, threadsPartial: false, checksPartial: false, activityPartial: false,
      conflicting: true, ciFailed: true, reviewActivity: true, evidenceRevision: 'r1',
    } as const;
    const view = { status: 'ready', rev: 1, value: { repo, partial: true, pulls: [row] } } as const;
    const lookup = pullIndex(view);
    expect(milestoneProgress(entry.milestone).label).toBe('1/1 complete');
    expect(statusText(entry.status, cueOf(entry, index, lookup))).toBe('Complete locally');
    const unlinked = { ...slice, prNumber: null, prUrl: null, prState: null };
    const child = { ...entry, slice: unlinked, milestone: { ...entry.milestone, prNumber: 13 } };
    expect(cueOf(child, index, lookup)).toMatchObject({ link: 'Milestone PR #13' });
    expect(cueOf({ ...child, slice: { ...unlinked, relatedPrNumber: 14 } }, index, lookup)).toMatchObject({ link: 'Related fix · #14' });
    expect(lookup(slice)).toEqual({ words: 'Open · Checks failed · Changes requested · Conflict · 2 open threads', state: 'open' });
    expect(lookup({ milestoneId, prNumber: 12 }).words).toBe('Partial · Status unknown');
    expect(pullIndex({ ...view, value: { repo, partial: false, pulls: [] } })(slice).words).toBe('Unknown');
    expect(pullIndex({ ...view, value: { repo: null, partial: false, pulls: [] } })(slice).words).toBe('Tracking off');
    const milestone = { milestoneId, prNumber: 12 };
    const linked = {
      ...row, prKind: 'milestone', localId: milestoneId, stale: true, ciFailed: false, reviewActivity: false,
      conflicting: null, checks: 'PENDING', review: 'REVIEW_REQUIRED', openThreads: 1, threadsPartial: true,
    } as const;
    const owner = pullIndex({ ...view, value: { ...view.value, pulls: [linked] } });
    expect(owner(milestone).words).toBe('Stale · Open · Checks pending · Review required · Conflict unknown · 1+ open threads · Partial');
    const pushed = { ...slice, relatedPrNumber: 12 };
    expect(cueOf({ ...entry, slice: pushed }, index, owner)).toMatchObject({ link: `Related fix · ${owner(milestone).words}`, state: 'open' });
    expect(owner({ ...pushed, prUrl: 'https://github.com/other/app/pull/12' }).words).toBe('Related fix · Partial · Status unknown');
    const passing = { ...row, checks: 'SUCCESS', review: 'APPROVED', conflicting: false, ciFailed: false, openThreads: 0 } as const;
    const read = (pull: Extract<ViewPatch['view'], { name: 'pullSummary' }>['value']['pulls'][number]) => pullIndex({ ...view, value: { ...view.value, pulls: [pull] } })(slice);
    expect(read(passing).words).toBe('Open · Checks passed · Approved · No conflicts · 0 open threads');
    expect(read({ ...passing, checks: 'NONE', review: null, reviewActivity: false, openThreads: null, activityPartial: true }).words)
      .toBe('Open · No checks · Review unknown · No conflicts · Threads unknown · Partial');
    expect(read({ ...row, checks: null, review: null, checksPartial: true }).words)
      .toBe('Open · Checks failed · Review activity · Conflict · 2 open threads · Partial');
    expect(lookup({ ...slice, prState: 'merged' })).toEqual({ words: 'Merged', state: 'merged' });
    expect(read({ ...row, state: 'CLOSED' })).toEqual({ words: 'Closed', state: 'closed' });
    expect(read({ ...row, state: 'MERGED' })).toEqual({ words: 'Merged', state: 'merged' });
  });
});

describe('pull-row-model', () => {
  const base: Pick<PullRow, 'ownership' | 'ownedBy' | 'blocked' | 'baseBranch'> = { ownership: 'none', ownedBy: null, blocked: null, baseBranch: 'main' };
  const names = { mainBranch: 'develop', projectName: (id: string) => (id === 'p2' ? 'Storefront Admin' : id) };

  test('every ownership state names its holder, and nothing offers to stop owning', () => {
    expect(pullOwnState({ ...base, ownership: 'authored' }, true, names)).toEqual({ kind: 'held', who: 'Yours', watching: true });
    expect(pullOwnState({ ...base, ownership: 'adopted' }, true, names)).toEqual({ kind: 'held', who: 'Owned', watching: true });
    expect(pullOwnState({ ...base, ownership: 'relay' }, true, names)).toEqual({ kind: 'held', who: 'Relay', watching: true });
    expect(pullOwnState(base, true, names)).toEqual({ kind: 'own' });
  });

  test('the user\'s own pull request from a fork or into another branch still reads as theirs', () => {
    expect(pullOwnState({ ...base, ownership: 'authored', blocked: 'fork' }, true, names)).toEqual({ kind: 'held', who: 'Yours', watching: true });
    expect(pullOwnState({ ...base, ownership: 'authored', blocked: 'other_base', baseBranch: 'release/v2' }, false, names)).toEqual({ kind: 'held', who: 'Yours', watching: false });
  });

  test('block reasons use the mock-up wording with the project\'s own main branch, and never offer Own', () => {
    const cases = [['fork', 'From a fork'], ['read_only', 'Read-only repo'], ['target_branch', 'From develop']] as const;
    for (const [blocked, text] of cases) expect(pullOwnState({ ...base, blocked }, true, names)).toEqual({ kind: 'reason', text });
    const other = pullOwnState({ ...base, blocked: 'other_base', baseBranch: 'release/v2' }, true, names);
    expect(other).toEqual({ kind: 'reason', text: 'Targets release/v2, not develop' });
    expect(canOwn(other, true)).toBe(false);
  });

  test('another project\'s claim is named, with alerts on or off', () => {
    const held = { ...base, blocked: 'owned_elsewhere', ownedBy: 'p2' } as const;
    expect(pullOwnState(held, true, names)).toEqual({ kind: 'elsewhere', project: 'Storefront Admin' });
    expect(pullOwnState(held, false, names)).toEqual({ kind: 'elsewhere', project: 'Storefront Admin' });
  });

  test('alerts off drops Watching from held rows and leaves a teammate\'s Own visible but switched off', () => {
    expect(pullOwnState({ ...base, ownership: 'relay' }, false, names)).toEqual({ kind: 'held', who: 'Relay', watching: false });
    const off = pullOwnState({ ...base, blocked: 'alerts_off' }, false, names);
    expect(off).toEqual({ kind: 'own' });
    expect(canOwn(off, false)).toBe(false);
    expect(canOwn(pullOwnState(base, true, names), true)).toBe(true);
  });

  test('signals list checks, review and conflicts, and stay silent on a clean merge', () => {
    expect(pullSignals({ checks: 'failing', review: 'changes_requested', conflict: true }).map((s) => s.word)).toEqual(['Checks failing', 'Changes requested', 'Conflicts']);
    expect(pullSignals({ checks: 'none', review: 'none', conflict: null })).toEqual([]);
    expect(pullSignals({ checks: 'pending', review: 'approved', conflict: false }).map((s) => s.tone)).toEqual(['building', 'completed']);
  });
});

describe('worktree-state', () => {
  const turns = (...states: ('running' | 'done' | 'stopped')[]) => new Map(states.map((state, index) => [index + 1, { state }] as const));
  // a message waiting for a chat slot streams only in `queued` (the engine sends no turnMeta for a turn with no items)
  const QUEUED = [{ turnId: 3, text: 'Also sort by name', attachments: [], mentions: [], at: 5, steer: false }];

  test('a running turn means the agent works, queued messages with nothing running mean it waits for a free slot, and the line and hand-off reason follow', () => {
    expect(replyOf(turns('done', 'running'), QUEUED)).toBe('working');
    expect(replyOf(turns('done', 'stopped'), QUEUED)).toBe('waiting');
    expect(replyOf(turns('done'), [])).toBe('idle');
    expect(slotLine('waiting')).toBe('Waiting for a free slot');
    expect(handOverBlocker('working', 3)).toBe('You can hand over when it finishes');
    expect(handOverBlocker('waiting', 3)).toContain('slot');
    expect(handOverBlocker('idle', 0)).toBe('Nothing to hand over yet');
    expect(handOverBlocker('idle', null)).toBe('Reading the changes…');
    expect(handOverBlocker('idle', 3)).toBeNull();
  });

  test('pull-request delivery, and milestone-branch delivery outside a milestone, open a pull request; the rest merge into the target branch', () => {
    const settings = (deliveryMode: 'direct' | 'pull_request' | 'milestone_branch', targetBranch?: string) =>
      ({ settings: { deliveryMode, ...(targetBranch === undefined ? {} : { targetBranch }) }, status: { checkoutBranch: 'master' } }) as never;
    expect(handOffWords(targetOf(settings('pull_request', 'trunk'), null)).opened).toBe('Pull request opened');
    expect(handOffWords(targetOf(settings('direct', 'main'), null)).done).toBe('Merged into main');
    expect(handOffWords(targetOf(settings('milestone_branch', 'main'), null)).done).toBe('Pull request merged');
    expect(handOffWords(targetOf(settings('milestone_branch', 'main'), 'm1')).done).toBe('Merged into main');
    expect(targetOf(settings('direct'), null).branch).toBe('master');
  });

  const task = (over: Partial<QuickTask>) => ({ state: 'active', hold: null, nextRetryAt: null, currentStep: 'review', prState: null, prUrl: null, ...over }) as QuickTask;

  test('hand-off progress follows the made slice: locked at once, then review, then merged; a hold says what it needs', () => {
    const words = handOffWords({ pullRequest: false, branch: 'main' });
    expect(progressOf(undefined, words).steps.map((step) => step.state)).toEqual(['done', 'now', 'next']);
    expect(progressOf(task({}), words).note).toBe('review');
    expect(progressOf(task({ hold: { code: 'needs_decision', reason: 'Pick one', since: 1 } }), words).note).toBe('Needs decision: Pick one');
    expect(progressOf(task({ state: 'completed' }), words)).toMatchObject({ merged: true, note: 'Merged into main' });
  });

  test('a pull-request hand-off reads opened, with its link, until the pull request itself merges', () => {
    const words = handOffWords({ pullRequest: true, branch: 'main' });
    const opened = progressOf(task({ state: 'completed', prState: 'open', prUrl: 'https://github.com/o/r/pull/7' }), words);
    expect(opened).toMatchObject({ merged: false, note: 'Pull request opened', prUrl: 'https://github.com/o/r/pull/7' });
    expect(opened.steps.map((step) => step.state)).toEqual(['done', 'done', 'done', 'now']);
    expect(progressOf(task({ state: 'completed', prState: 'merged' }), words)).toMatchObject({ merged: true, note: 'Pull request merged', prUrl: null });
    const ws = { sessionId: 's', state: 'handed_off', sliceId: 'x' } as never;
    expect(groupWorkspaces([ws], [task({ sliceId: 'x' as never, state: 'completed', prState: 'open' })]).merged).toHaveLength(0);
    expect(groupWorkspaces([ws], [task({ sliceId: 'x' as never, state: 'completed', prState: 'merged' })]).merged).toHaveLength(1);
  });

  test('a new workspace takes the typed name, else a short plain first sentence of the prompt cut on a word', () => {
    expect(deriveWorkspaceTitle('## Fix the sign-in page', '  Sign-in  ')).toBe('Sign-in');
    expect(deriveWorkspaceTitle('\n## **Fix** the [sign-in](https://x.dev) `page`.\n\nThen much more detail.', ' ')).toBe('Fix the sign-in page');
    const long = deriveWorkspaceTitle('Rework the release list so that every entry is sorted by date and grouped by month');
    expect(long).toBe('Rework the release list so that every entry is sorted…');
  });

  test.each([
    '1. Fix the login page\n2. Add tests',
    '1) Fix the login page',
    '- Fix the login page\n- Add tests',
    '* **Fix** the login page',
    '- [ ] Fix the login page',
    '## 1. Fix the login page',
    '**1. Fix the login page**',
    '**1.** Fix the login page',
    '1.\nFix the login page',
  ])('a prompt written as a list is named after its first item, without the marker: %j', (prompt) => {
    expect(deriveWorkspaceTitle(prompt)).toBe('Fix the login page');
  });

  test('numbers and dashes that are not list markers stay in the derived title', () => {
    expect(deriveWorkspaceTitle('2.5 second delay on sign-in')).toBe('2.5 second delay on sign-in');
    expect(deriveWorkspaceTitle('**Fix** the login page')).toBe('Fix the login page');
    expect(deriveWorkspaceTitle('--verbose prints nothing')).toBe('--verbose prints nothing');
  });
});

describe('quick-task-state', () => {
  test('quick-composer-start: a retry keeps its request key, and an edit takes a new one', () => {
    let n = 0;
    const mint = () => `key-${(n += 1)}`;
    expect(attemptFor(null, '  ', 'a.ts', mint)).toBeNull();
    const first = attemptFor(null, ' Fix the typo ', 'src/a.ts, docs/My File.md\n', mint);
    expect(first).toEqual({ target: 'quick', intent: 'Fix the typo', fileHints: ['src/a.ts', 'docs/My File.md'], requestKey: 'key-1' });
    expect(attemptFor(first, 'Fix the typo', 'src/a.ts,docs/My File.md', mint)?.requestKey).toBe('key-1');
    expect(attemptFor(first, 'Fix the typos', 'src/a.ts, docs/My File.md', mint)?.requestKey).toBe('key-2');
    expect(attemptFor(first, 'Fix the typo', '', mint)).toEqual({ target: 'quick', intent: 'Fix the typo', requestKey: 'key-3' });
  });

  const task = (over: Partial<QuickTask>): QuickTask => ({
    sliceId: 's1' as SliceId, title: 'Fix', intent: 'Fix', state: 'planned', hold: null, nextRetryAt: null, currentStep: null, workflowSlug: 'quick',
    queuedSeq: null, updatedAt: 1, revision: 4, deliveryBranch: null, prNumber: null, prUrl: null, prState: null, landedBranch: null, releaseId: null, ...over,
  });

  test('promote-ui-warning: only a queued, building or held task is stopped, and a finished one is not offered', () => {
    const stopped = { input: { sliceId: 's1', revision: 4, stopIfActive: true }, warning: PROMOTE_WARNING };
    expect(promotionOf(task({ state: 'active' }))).toEqual(stopped);
    expect(promotionOf(task({ state: 'queued' }))).toEqual(stopped);
    expect(promotionOf(task({ hold: { code: 'stopped', reason: 'Stopped', since: 1 } }))).toEqual(stopped);
    expect(promotionOf(task({}))).toEqual({ input: { sliceId: 's1', revision: 4 }, warning: null });
    expect(promotionOf(task({ state: 'completed' }))).toBeNull();
  });
});

describe('trigger-schedule', () => {
  test.each([
    ['5 * * * *', 'hourly', 'Every hour at minute 05 UTC'],
    ['30 14 * * *', 'daily', 'Every day at 14:30 UTC'],
    ['0 9 * * 1,3', 'weekly', 'Every Mon, Wed at 09:00 UTC'],
    ['0 9 * * 0,1', 'weekly', 'Every Mon, Sun at 09:00 UTC'],
    ['15 6 20 * *', 'monthly', 'Day 20 of every month at 06:15 UTC'],
    ['*/5 * * * *', 'custom', 'Custom schedule'],
    ['0 9 * 6 1', 'custom', 'Custom schedule'],
    ['0 9 1-5 * *', 'custom', 'Custom schedule'],
    ['60 9 * * *', 'custom', 'Custom schedule'],
    ['', 'custom', 'Custom schedule'],
  ])('%j reads as %s and round-trips through the builder', (cron, cadence, words) => {
    const visual = cronToVisual(cron);
    expect(visual.cadence).toBe(cadence);
    expect(visualToCron(visual)).toBe(cron);
    expect(describeCron(cron)).toBe(words);
  });

  test('weekly folds 7 into Sunday, drops repeats and needs a day', () => {
    expect(cronToVisual('0 9 * * 7,1,1')).toMatchObject({ cadence: 'weekly', days: [0, 1] });
    expect(visualToCron(cronToVisual('0 9 * * 7,1,1'))).toBe('0 9 * * 0,1');
    expect(visualToCron({ ...cronToVisual('0 9 * * 1'), days: [] })).toBeNull();
  });

  test('changing the cadence keeps the time and days already set, and Custom trims its expression', () => {
    const weekly = cronToVisual('45 18 * * 5');
    expect(visualToCron({ ...weekly, cadence: 'daily' })).toBe('45 18 * * *');
    expect(visualToCron({ ...weekly, cadence: 'monthly' })).toBe('45 18 1 * *');
    expect(visualToCron({ ...weekly, cadence: 'custom', custom: '  */10 * * * * ' })).toBe('*/10 * * * *');
  });

  test('nextCronRuns lists the next firings in UTC, and none for a cron that does not parse', () => {
    const from = Date.UTC(2026, 11, 10, 1, 0); // Thursday
    expect(nextCronRuns('0 9 * * 1', from, 3).map((at) => new Date(at).toISOString())).toEqual(['2026-12-14T09:00:00.000Z', '2026-12-21T09:00:00.000Z', '2026-12-28T09:00:00.000Z']);
    expect(nextCronRuns('61 * * * *', from, 3)).toEqual([]);
  });
});

describe('workflow-model', () => {
  const TEMPLATES: readonly WorkflowDefinition[] = Object.values(DEFAULT_WORKFLOW_TEMPLATES);
  const SLOTS = [{ runner: 'claude', model: 'opus' }, { runner: 'codex', model: 'gpt-5.5' }, { runner: 'agy', model: 'gemini' }];
  const withModels = (workflow: WorkflowDefinition, count: number): WorkflowDefinition => ({
    ...workflow,
    steps: workflow.steps.map((step) => (isModelStepType(step.step_type) ? { ...step, models: SLOTS.slice(0, count) } : step)),
  });
  const step = (workflow: WorkflowDefinition, name: string): WorkflowStep => workflow.steps.find((each) => each.step_name === name) as WorkflowStep;
  const FEATURE = DEFAULT_WORKFLOW_TEMPLATES.feature;

  test('every built-in, under every onFailure its kind allows and with 0 to 3 models a step, lays out with no two nodes overlapping and Repair below the spine', () => {
    let layouts = 0;
    for (const template of TEMPLATES) {
      const policies = FAILURE_POLICIES.filter((policy) => template.kind === 'delivery' || policy !== 'repair_then_replan');
      for (const onFailure of policies) {
        for (const count of [0, 1, 3]) {
          const { nodes } = layoutWorkflow(withModels({ ...template, onFailure }, count));
          const overlaps = nodes.flatMap((a, i) =>
            nodes.slice(i + 1).filter((b) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height).map((b) => `${a.id} × ${b.id}`),
          );
          expect(overlaps, `${template.slug} / ${onFailure} / ${count} models`).toEqual([]);
          const repair = nodes.find((node) => node.kind === 'step' && node.step === 'repair');
          const spineBottom = Math.max(...nodes.filter((node) => node.step !== 'repair' && node.kind !== 'escalation').map((node) => node.y + node.height));
          if (repair !== undefined) {
            expect(repair.y).toBeGreaterThan(spineBottom);
            expect(nodes.some((node) => node.kind === 'escalation')).toBe(true);
          }
          layouts += 1;
        }
      }
    }
    expect(layouts).toBe(9 * 2 * 3 + 5 * 1 * 3); // five delivery built-ins also take repair_then_replan
    expect(layoutWorkflow(FEATURE)).toEqual(layoutWorkflow(FEATURE)); // deterministic
  });

  test('Repair hangs under the last check (else the step) before it, and under pause_owner the fails edge goes to the owner instead', () => {
    const { nodes, edges } = layoutWorkflow(FEATURE);
    const at = (id: string) => nodes.find((node) => node.id === id);
    expect(at('step:repair')?.x).toBe(at('step:review')?.x);
    expect(edges.filter((edge) => edge.target === 'step:repair').map((edge) => [edge.source, edge.label])).toEqual([['step:review', 'fails'], ['step:review', 'changes needed']]);
    const held = layoutWorkflow({ ...FEATURE, onFailure: 'pause_owner' });
    expect(held.nodes.find((node) => node.id === 'step:repair')?.dashed).toBe(true);
    expect(held.edges.filter((edge) => edge.kind === 'fails').map((edge) => [edge.source, edge.target])).toEqual([['step:review', 'escalation']]);
  });

  test('a Trigger-only workflow of every kind shows the + stub, and only a Delivery ending in Merge has none', () => {
    for (const template of [FEATURE, DEFAULT_WORKFLOW_TEMPLATES.research, DEFAULT_WORKFLOW_TEMPLATES.release]) {
      const { nodes, edges } = layoutWorkflow({ ...template, steps: [] });
      expect(nodes.map((node) => node.kind)).toEqual(['trigger', 'add']);
      expect(edges).toEqual([{ id: 'stub', kind: 'stub', source: 'trigger', target: 'add', insertAt: 0 }]);
    }
    expect(layoutWorkflow(FEATURE).nodes.some((node) => node.kind === 'add')).toBe(false);
    expect(layoutWorkflow(DEFAULT_WORKFLOW_TEMPLATES.release).edges.find((edge) => edge.kind === 'stub')?.insertAt).toBe(4);
  });

  test('raw problems read as plain English, and each quick-fix edit clears the problem it is offered for', () => {
    const broken: WorkflowDefinition[] = [
      { ...FEATURE, steps: FEATURE.steps.map((each) => ({ ...each, enabled: false })) },
      { ...FEATURE, steps: FEATURE.steps.filter((each) => each.step_type !== 'merge' && each.step_type !== 'repair') },
      { ...FEATURE, steps: [...FEATURE.steps.slice(-1), ...FEATURE.steps.slice(0, -1)] },
      { ...DEFAULT_WORKFLOW_TEMPLATES.research, onFailure: 'repair_then_replan' },
      { ...DEFAULT_WORKFLOW_TEMPLATES.release, steps: DEFAULT_WORKFLOW_TEMPLATES.release.steps.filter((each) => each.step_type !== 'gate' && each.step_name !== 'publish') },
    ];
    for (const workflow of broken) {
      const problems = workflowProblemDetails(workflow);
      const notices = formatWorkflowProblems(workflow, problems);
      notices.forEach((notice, index) => {
        const message = problems[index]!.message;
        expect(notice.text).not.toBe(message);
        expect(notice.text).toMatch(/^[A-Z"].*[.]$/);
        for (const fix of notice.fixes) {
          if ('edit' in fix) expect(workflowProblems(applyWorkflowEdit(workflow, fix.edit)), `${fix.label} for ${message}`).not.toContain(message);
        }
      });
    }
    const [noEnabled] = formatWorkflowProblems(broken[0] as WorkflowDefinition, workflowProblemDetails(broken[0] as WorkflowDefinition).filter((found) => found.code === 'no_enabled_step'));
    expect(noEnabled?.fixes.map((fix) => fix.label)).toEqual(['Enable Build']);
    const replan = formatWorkflowProblems(broken[1] as WorkflowDefinition, workflowProblemDetails(broken[1] as WorkflowDefinition));
    expect(replan.map((notice) => [notice.text, notice.fixes.map((fix) => fix.label)])).toEqual([
      ['Repair → Replan requires an enabled Repair step.', ['+ Add Repair step', 'Pause for owner instead']],
      ['Delivery workflows must end with an enabled Merge step.', ['+ Add Merge step']],
    ]);
    const field = { ...FEATURE, steps: FEATURE.steps.map((each) => (each.step_name === 'human_gate' ? { ...each, max_retries: -1 } : each)) };
    expect(formatWorkflowProblems(field, workflowProblemDetails(field))).toEqual([
      { text: 'Step "Human gate": Max retries must be a whole number, 0 or more.', fixes: [{ label: 'Open step', openStep: 'human_gate' }] },
    ]);
    const reserved = { ...FEATURE, steps: FEATURE.steps.map((each) => (each.step_name === 'human_gate' ? { ...each, step_name: 'replan' } : each)) };
    expect(formatWorkflowProblems(reserved, workflowProblemDetails(reserved))).toEqual([
      { text: 'Step "Replan": This name is reserved for Relay’s own recovery steps.', fixes: [{ label: 'Open step', openStep: 'replan' }] },
    ]);
  });

  test('the Release gate fix enables or moves the workflow\'s own gate before the enabled Publish, adding one only when it has none', () => {
    const release = DEFAULT_WORKFLOW_TEMPLATES.release;
    const [notes, verify, gate, publish] = release.steps as WorkflowStep[];
    const off = { ...gate!, enabled: false };
    const oldPublish = { ...publish!, step_name: 'old_publish', enabled: false };
    const cases: readonly [WorkflowStep[], string, string[]][] = [
      [[notes!, off, verify!, publish!], 'Enable Release gate', ['release_notes', 'release_gate', 'verify', 'publish']],
      [[notes!, publish!, gate!], 'Move Release gate before Publish', ['release_notes', 'release_gate', 'publish']],
      [[notes!, publish!, off], 'Move Release gate before Publish', ['release_notes', 'release_gate', 'publish']],
      // a disabled Publish earlier is not the one the gate must precede
      [[oldPublish, notes!, publish!], '+ Add Release gate step', ['old_publish', 'release_notes', 'release_gate', 'publish']],
    ];
    for (const [steps, label, order] of cases) {
      const workflow = { ...release, steps };
      const [notice] = formatWorkflowProblems(workflow, workflowProblemDetails(workflow).filter((found) => found.code === 'release_gate_order'));
      const fix = notice?.fixes[0];
      expect(fix?.label).toBe(label);
      const fixed = applyWorkflowEdit(workflow, (fix as { edit: Parameters<typeof applyWorkflowEdit>[1] }).edit);
      expect(fixed.steps.map((each) => each.step_name)).toEqual(order);
      expect(workflowProblems(fixed)).toEqual([]);
    }
  });

  test('a notes step behind the Release gate is moved before it, and a gate ahead of the notes is moved behind them', () => {
    const release = DEFAULT_WORKFLOW_TEMPLATES.release;
    const [notes, , gate, publish] = release.steps as WorkflowStep[];
    const late = { ...notes!, step_name: 'late_notes' };
    const cases: readonly [WorkflowStep[], string, string, string[]][] = [
      [[notes!, gate!, late, publish!], 'release_notes_step', 'Move Late notes before Release gate', ['release_notes', 'late_notes', 'release_gate', 'publish']],
      [[gate!, notes!, publish!], 'release_notes_step', 'Move Release notes before Release gate', ['release_notes', 'release_gate', 'publish']],
      [[{ ...gate!, enabled: false }, notes!, publish!], 'release_gate_order', 'Move Release gate before Publish', ['release_notes', 'release_gate', 'publish']],
    ];
    for (const [steps, code, label, order] of cases) {
      const workflow = { ...release, steps };
      const problems = workflowProblemDetails(workflow);
      expect(problems.map((found) => found.code)).toEqual([code]);
      const fix = formatWorkflowProblems(workflow, problems)[0]?.fixes[0];
      expect(fix?.label).toBe(label);
      const fixed = applyWorkflowEdit(workflow, (fix as { edit: Parameters<typeof applyWorkflowEdit>[1] }).edit);
      expect(fixed.steps.map((each) => each.step_name)).toEqual(order);
      expect(workflowProblems(fixed)).toEqual([]);
    }
  });

  test('steps insert before a trailing Merge with a unique name, remove by name, and a step’s models reorder by rank', () => {
    const added = insertWorkflowStep(FEATURE, 'review');
    expect(added.steps.map((each) => each.step_name).slice(-2)).toEqual(['review_2', 'merge']);
    expect(workflowProblems(added)).toEqual([]);
    expect(insertWorkflowStep({ ...FEATURE, steps: [] }, 'agent', 0).steps.map((each) => each.step_name)).toEqual(['agent']);
    expect(removeWorkflowStep(FEATURE, 'review').steps.map((each) => each.step_name)).not.toContain('review');
    const stacked = withModels(FEATURE, 3);
    expect(step(reorderStepModels(stacked, 'build', 2, 0), 'build').models.map((slot) => slot.model)).toEqual(['gemini', 'opus', 'gpt-5.5']);
    expect(reorderStepModels(stacked, 'build', 0, 3)).toEqual(stacked); // out of range changes nothing
  });

  test('the palette follows the workflow’s kind and what it already holds', () => {
    const palette = (workflow: WorkflowDefinition) => Object.fromEntries(stepPalette(workflow).map((item) => [item.id, item.disabledReason]));
    expect(palette(FEATURE)).toEqual({ agent: null, review: null, check: null, repair: 'This workflow already has one', gate: null, merge: 'This workflow already has one' });
    expect(palette(DEFAULT_WORKFLOW_TEMPLATES.research)).toEqual({ agent: null, review: null, repair: 'Delivery only', check: null, gate: null, merge: 'Delivery only' });
    expect(palette(DEFAULT_WORKFLOW_TEMPLATES.release)).toEqual({ agent: null, check: null, release_gate: null, publish: 'This workflow already has one' });
    expect(slugify('  Security Audit (v2)! ')).toBe('security_audit_v2');
    expect(slugify('Résumé Naïve')).toBe('resume_naive');
    expect(slugify('—')).toBe('workflow');
    expect(PALETTE_TITLE.agent).toBe('AI step');
    expect(STEP_OUTPUT.slices.description).toBe('A report proposing slices, written for Lead to take on.');
  });

  test('step summaries distinguish a custom cap from unlimited time', () => {
    const build = step(FEATURE, 'build');
    expect(stepLimits({ ...build, timeout_ms: parseLimitMinutes('45')! })).toBe('45m · 20m idle');
    expect(stepLimits({ ...build, idle_timeout_ms: null })).toBe('No limit');
  });

  test('every enabled palette card of every kind inserts into a valid workflow and leaves it valid', () => {
    const bases: readonly WorkflowDefinition[] = [
      { ...FEATURE, onFailure: 'pause_owner', steps: FEATURE.steps.filter((each) => each.step_type !== 'repair') },
      DEFAULT_WORKFLOW_TEMPLATES.research,
      DEFAULT_WORKFLOW_TEMPLATES.release,
    ];
    let inserted = 0;
    for (const base of bases) {
      expect(workflowProblems(base), base.slug).toEqual([]);
      for (const { id } of stepPalette(base).filter((card) => card.disabledReason === null)) {
        const added = insertWorkflowStep(base, id);
        expect(workflowProblems(added), `${base.kind}/${id}`).toEqual([]);
        const step = added.steps.find((each) => !base.steps.includes(each))!;
        expect(step).not.toHaveProperty('role');
        if (isModelStepType(step.step_type)) expect(stepLimits(step)).toBe('20m idle');
        inserted += 1;
      }
    }
    expect(inserted).toBe(5 + 4 + 3); // delivery: agent review repair check gate (merge is taken); thinking: agent review check gate; release: agent check release_gate
  });

  test('each problem the contract adds for a kind’s limits reads in plain English with a quick fix that clears it', () => {
    const research = DEFAULT_WORKFLOW_TEMPLATES.research;
    const release = DEFAULT_WORKFLOW_TEMPLATES.release;
    const repair = insertWorkflowStep(FEATURE, 'repair').steps.find((each) => each.step_type === 'repair') as WorkflowStep;
    const cases: readonly [WorkflowDefinition, string, string[]][] = [
      [{ ...research, onFailure: 'repair_only' }, 'non_delivery_repair_policy', ['Pause for owner instead']],
      [{ ...research, steps: [...research.steps, { ...repair, step_name: 'repair' }] }, 'non_delivery_repair_step', ['Remove Repair']],
      [{ ...research, steps: [...research.steps, { ...release.steps[2]! }] }, 'thinking_release_gate', ['Remove Release gate']],
      [{ ...release, steps: [...release.steps, step(FEATURE, 'review')] }, 'release_review_step', ['Remove Review']],
      [{ ...release, steps: [...release.steps, step(FEATURE, 'human_gate')] }, 'release_human_gate', ['Remove Human gate']],
    ];
    for (const [workflow, code, labels] of cases) {
      const found = workflowProblemDetails(workflow).filter((each) => each.code === code);
      expect(found).toHaveLength(1);
      const problem = found[0]!.message;
      const [notice] = formatWorkflowProblems(workflow, found);
      expect(notice?.text).toMatch(/^[A-Z].*[.]$/);
      expect(notice?.text).not.toBe(problem);
      expect(notice?.fixes.map((fix) => fix.label)).toEqual(labels);
      const fixed = applyWorkflowEdit(workflow, (notice?.fixes[0] as { edit: Parameters<typeof applyWorkflowEdit>[1] }).edit);
      expect(workflowProblems(fixed)).not.toContain(problem);
    }
    // a kind that cannot repair is never offered a Repair step to satisfy its policy
    const policyWorkflow = { ...research, onFailure: 'repair_only' as const, steps: research.steps };
    const [policy] = formatWorkflowProblems(policyWorkflow, workflowProblemDetails(policyWorkflow).filter((found) => found.code === 'repair_required'));
    expect(policy?.fixes.map((fix) => fix.label)).toEqual(['Pause for owner instead']);
    const output = { ...FEATURE, steps: FEATURE.steps.map((each) => (each.step_name === 'build' ? { ...each, output: 'verdict' as const } : each)) };
    expect(formatWorkflowProblems(output, workflowProblemDetails(output))).toEqual([
      { text: 'Step "Build": Only a Review step gives a verdict.', fixes: [{ label: 'Open step', openStep: 'build' }] },
    ]);
  });

  test('renameWorkflowStep saves the slug of the new name and refuses a blank, punctuation-only, duplicate or reserved one', () => {
    const names = (workflow: WorkflowDefinition) => workflow.steps.map((each) => each.step_name);
    const [first, second] = FEATURE.steps.map((each) => each.step_name) as [string, string];
    expect(names(renameWorkflowStep(FEATURE, first, 'Build It!'))[0]).toBe('build_it');
    expect(renameWorkflowStep(FEATURE, first, first)).toBe(FEATURE);
    for (const text of ['   ', '---', '!!!', second, 'Resolve Conflict', 'rebase_repair', 'replan']) {
      expect(stepNameProblem(FEATURE, first, text), text).not.toBeNull();
      expect(renameWorkflowStep(FEATURE, first, text), text).toBe(FEATURE);
    }
  });

  test('moveWorkflowStep swaps a step with its spine neighbour, passes over Repair, and never moves Repair or past either end', () => {
    const names = (workflow: WorkflowDefinition) => workflow.steps.map((each) => each.step_name);
    const [a, b, c] = ['a', 'b', 'c'].map((name) => ({ ...step(FEATURE, FEATURE.steps[0]!.step_name), step_name: name }));
    const repair = { ...step(FEATURE, 'repair'), step_name: 'repair' };
    const flow: WorkflowDefinition = { ...FEATURE, steps: [a!, repair, b!, c!] };
    expect(names(moveWorkflowStep(flow, 'b', 'earlier'))).toEqual(['b', 'repair', 'a', 'c']);
    expect(names(moveWorkflowStep(flow, 'a', 'later'))).toEqual(['b', 'repair', 'a', 'c']);
    expect(moveWorkflowStep(flow, 'repair', 'later')).toBe(flow);
    expect(moveWorkflowStep(flow, 'a', 'earlier')).toBe(flow);
    expect(moveWorkflowStep(flow, 'c', 'later')).toBe(flow);
  });

  test('the quick fix that adds an AI step says so once, and the palette card is the AI step', () => {
    const empty: WorkflowDefinition = { ...DEFAULT_WORKFLOW_TEMPLATES.research, steps: [] };
    expect(formatWorkflowProblems(empty, workflowProblemDetails(empty)).flatMap((notice) => notice.fixes.map((fix) => fix.label))).toEqual(['+ Add AI step']);
  });

  test('a Checks step lands before Merge on a Delivery workflow, and its picked checks read in a few words', () => {
    const added = insertWorkflowStep(FEATURE, 'check');
    expect(added.steps.map((each) => each.step_name).slice(-2)).toEqual(['checks', 'merge']);
    expect(workflowProblems(added)).toEqual([]);
    const checks = added.steps.at(-2) as WorkflowStep;
    expect([checks, { ...checks, checkNames: ['static'] }, { ...checks, checkNames: ['static', 'unit'] }].map(checkSummary)).toEqual(['All checks', 'static', '2 checks']);
  });
});
