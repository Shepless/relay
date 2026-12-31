import { sliceStatusOf } from '@relay-v3/contract';
import { describe, expect, it } from 'vitest';
import { railEntries, RailSliceTrack, SliceStepTrack, SliceTrack, slotWaitLabel, trackLayout } from './SliceStepTrack';
import type { S1StepTrack } from './StepTrack';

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
