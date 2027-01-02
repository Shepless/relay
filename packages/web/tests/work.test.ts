import { DEFAULT_WORKFLOW_TEMPLATES, type GlobalInbox, inboxDestination, type InboxItem, type SliceId, sliceStatusOf, type WorkflowDefinition, workflowProblemDetails, workflowProblems } from '@relay-v3/contract';
import { PARITY_DECISIONS, PARITY_HOST, PARITY_LIVE } from '@relay-v3/contract/testing';
import { describe, expect, test } from 'vitest';
import { railEntries, RailSliceTrack, SliceTrack, trackLayout } from '../src/components/SliceStepTrack';
import { highlight, languageFor } from '../src/components/diff/highlight';
import type { Release } from '../src/components/release-parts';
import { defaultBump, milestoneLabel, type Train, trainGroups } from '../src/components/release-train';
import { nodeTransition, type S1StepTrack, stepCellPosition } from '../src/components/StepTrack';
import { quickSlicesOf } from '../src/components/WorkReleases';
import { highBadge, homeInbox, type HomeScope, projectPanel } from '../src/components/home/global-inbox-model';
import { refreshedAlert } from '../src/components/inbox-actions';
import { attemptFor, PROMOTE_WARNING, promotionOf, type QuickTask } from '../src/components/quick-task-state';
import { draftOf, problemsOf, savePayload, type SetupDraft } from '../src/components/settings/project-setup-draft';
import { applyWorkflowEdit, formatWorkflowProblems } from '../src/components/workflow-canvas/workflow-model';
import { groupWorkspaces, handOffWords, handOverBlocker, progressOf, replyOf, slotLine } from '../src/components/worktrees/worktree-state';

describe('SliceStepTrack', () => {
  const names = ['build', 'test', 'review', 'repair', 'merge'];
  const ran: Record<string, 'succeeded' | 'failed'> = { build: 'succeeded', test: 'succeeded', review: 'succeeded', repair: 'succeeded' };
  type RailSlice = Parameters<typeof railEntries>[0];
  type TrackElement = { props: Parameters<typeof SliceTrack>[0] };

  const railOf = (currentStep: string): RailSlice =>
    ({
      currentStep,
      stepNames: names,
      stepOutcomes: ran,
      stepTypes: { build: 'agent', test: 'command', review: 'review', repair: 'repair', merge: 'merge' },
      stepDurationsMs: [],
    }) as unknown as RailSlice;

  const stepsOf = (track: unknown) => {
    const drawn = SliceTrack((track as TrackElement).props) as { props: { children: { props: Parameters<typeof S1StepTrack>[0] } } };
    return drawn.props.children.props.steps;
  };

  test('distinguishes pending sign-off from a failed merge without claiming the checks passed', () => {
    const signoff = sliceStatusOf({ state: 'active', hold: { code: 'owner_requested', reason: 'Confirm these checks before merging: Empty state copy', since: 1 }, nextRetryAt: null });
    const mergeFailed = sliceStatusOf({ state: 'active', hold: { code: 'merge_failed', reason: 'conflict', since: 1 }, nextRetryAt: null });
    const rail = (currentStep: string, status = signoff) => stepsOf(RailSliceTrack({ slice: railOf(currentStep), status, elapsedMs: undefined }));
    const signedOff = { label: 'Check & deliver', state: 'needs_user', tooltip: 'Check & deliver · Needs your sign-off' };
    expect(rail('merge').at(-1)).toMatchObject(signedOff);
    expect(rail('merge').at(-1)?.duration).toBeUndefined();
    expect(rail('test').find((step) => step.label === 'Test')?.state).toBe('needs_user');
    expect(rail('merge', mergeFailed).at(-1)?.state).toBe('failed');
    // The card's fallback track: roadmapScope attempts, where the paused merge is stored as a failed attempt with no type.
    const raw = [{ name: 'build', status: 'succeeded' }, { name: 'merge', status: 'failed' }];
    expect(stepsOf({ props: { entries: raw, current: 'merge', status: signoff } }).at(-1)).toMatchObject(signedOff);
  });

  test('draws explicit engine loopBack and marks its origin as looped', () => {
    const entries = [
      { name: 'build', status: 'succeeded' },
      { name: 'test', status: 'running' },
      { name: 'review', status: 'pending' },
      { name: 'repair', status: 'succeeded' },
      { name: 'merge', status: 'pending' },
    ];
    const building = sliceStatusOf({ state: 'active', hold: null, nextRetryAt: null });
    const states = (rows: typeof entries, current: string, loopBack: { from: string; to: string }) =>
      trackLayout(rows, current, building, loopBack).steps.map(({ entry, state }) => `${entry.name}:${state}`);
    const loopBack = { from: 'repair', to: 'test' };
    expect(trackLayout(entries, 'test', building, loopBack).loopBack).toEqual({ from: 3, to: 1 });
    expect(states(entries, 'test', loopBack)).toEqual(['build:done', 'test:active', 'review:pending', 'repair:looped', 'merge:pending']);

    // Moves the arrow to review once review runs.
    const reviewing = entries.map(entry => entry.name === 'test' ? { ...entry, status: 'succeeded' } : entry.name === 'review' ? { ...entry, status: 'running' } : entry);
    const reviewLoop = { from: 'repair', to: 'review' };
    expect(trackLayout(reviewing, 'review', building, reviewLoop).loopBack).toEqual({ from: 3, to: 2 });
    expect(states(reviewing, 'review', reviewLoop)).toEqual(['build:done', 'test:done', 'review:active', 'repair:looped', 'merge:pending']);
  });

  test('only a newly finished step animates, and no connector runs past either end', () => {
    expect([nodeTransition(undefined, 'done'), nodeTransition('done', 'done'), nodeTransition('active', 'done'), nodeTransition('active', 'failed')])
      .toEqual(['none', 'none', 'check-in', 'none']);
    expect(stepCellPosition(0, 3).leftConnector).toBeUndefined();
    expect(stepCellPosition(2, 3).rightConnector).toBeUndefined();
  });
});

describe('worktree-state', () => {
  const turns = (...states: ('running' | 'done' | 'stopped')[]) => new Map(states.map((state, index) => [index + 1, { state }] as const));
  // a message waiting for a chat slot streams only in `queued` (the engine sends no turnMeta for a turn with no items)
  const QUEUED = [{ turnId: 3, text: 'Also sort by name', attachments: [], mentions: [], at: 5, steer: false }];

  const task = (over: Partial<QuickTask>) => ({ state: 'active', hold: null, nextRetryAt: null, currentStep: 'review', prState: null, prUrl: null, ...over }) as QuickTask;

  test('hand-off waits for the agent, then follows the made slice until it is really merged', () => {
    {
      expect(replyOf(turns('done', 'running'), QUEUED)).toBe('working');
      expect(replyOf(turns('done', 'stopped'), QUEUED)).toBe('waiting');
      expect(replyOf(turns('done'), [])).toBe('idle');
      expect(slotLine('waiting')).toBe('Waiting for a free slot');
      expect(handOverBlocker('working', 3)).toBe('You can hand over when it finishes');
      expect(handOverBlocker('waiting', 3)).toContain('slot');
      expect(handOverBlocker('idle', 0)).toBe('Nothing to hand over yet');
      expect(handOverBlocker('idle', null)).toBe('Reading the changes…');
      expect(handOverBlocker('idle', 3)).toBeNull();
    }
    {
      const words = handOffWords({ pullRequest: false, branch: 'main' });
      expect(progressOf(undefined, words).steps.map((step) => step.state)).toEqual(['done', 'now', 'next']);
      expect(progressOf(task({}), words).note).toBe('review');
      expect(progressOf(task({ hold: { code: 'needs_decision', reason: 'Pick one', since: 1 } }), words).note).toBe('Needs decision: Pick one');
      expect(progressOf(task({ state: 'completed' }), words)).toMatchObject({ merged: true, note: 'Merged into main' });
    }
    {
      const words = handOffWords({ pullRequest: true, branch: 'main' });
      const opened = progressOf(task({ state: 'completed', prState: 'open', prUrl: 'https://github.com/o/r/pull/7' }), words);
      expect(opened).toMatchObject({ merged: false, note: 'Pull request opened', prUrl: 'https://github.com/o/r/pull/7' });
      expect(opened.steps.map((step) => step.state)).toEqual(['done', 'done', 'done', 'now']);
      expect(progressOf(task({ state: 'completed', prState: 'merged' }), words)).toMatchObject({ merged: true, note: 'Pull request merged', prUrl: null });
      const ws = { sessionId: 's', state: 'handed_off', sliceId: 'x' } as never;
      expect(groupWorkspaces([ws], [task({ sliceId: 'x' as never, state: 'completed', prState: 'open' })]).merged).toHaveLength(0);
      expect(groupWorkspaces([ws], [task({ sliceId: 'x' as never, state: 'completed', prState: 'merged' })]).merged).toHaveLength(1);
    }
  });
});

describe('quick-task-state', () => {
  const task = (over: Partial<QuickTask>): QuickTask => ({
    sliceId: 's1' as SliceId, title: 'Fix', intent: 'Fix', state: 'planned', hold: null, nextRetryAt: null, currentStep: null, workflowSlug: 'quick',
    queuedSeq: null, updatedAt: 1, revision: 4, deliveryBranch: null, prNumber: null, prUrl: null, prState: null, landedBranch: null, releaseId: null, ...over,
  });

  test('a retried quick task keeps its request key, and promoting stops only unfinished work', () => {
    {
      let n = 0;
      const mint = () => `key-${(n += 1)}`;
      expect(attemptFor(null, '  ', 'a.ts', mint)).toBeNull();
      const first = attemptFor(null, ' Fix the typo ', 'src/a.ts, docs/My File.md\n', mint);
      expect(first).toEqual({ target: 'quick', intent: 'Fix the typo', fileHints: ['src/a.ts', 'docs/My File.md'], requestKey: 'key-1' });
      expect(attemptFor(first, 'Fix the typo', 'src/a.ts,docs/My File.md', mint)?.requestKey).toBe('key-1');
      expect(attemptFor(first, 'Fix the typos', 'src/a.ts, docs/My File.md', mint)?.requestKey).toBe('key-2');
      expect(attemptFor(first, 'Fix the typo', '', mint)).toEqual({ target: 'quick', intent: 'Fix the typo', requestKey: 'key-3' });
    }
    {
      const stopped = { input: { sliceId: 's1', revision: 4, stopIfActive: true }, warning: PROMOTE_WARNING };
      expect(promotionOf(task({ state: 'active' }))).toEqual(stopped);
      expect(promotionOf(task({ state: 'queued' }))).toEqual(stopped);
      expect(promotionOf(task({ hold: { code: 'stopped', reason: 'Stopped', since: 1 } }))).toEqual(stopped);
      expect(promotionOf(task({}))).toEqual({ input: { sliceId: 's1', revision: 4 }, warning: null });
      expect(promotionOf(task({ state: 'completed' }))).toBeNull();
    }
  });
});

describe('workflow-model', () => {
  const FEATURE = DEFAULT_WORKFLOW_TEMPLATES.feature;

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
});

describe('inbox', () => {
  const item = (entityId: string, occurredAt: number, over: Partial<InboxItem> = {}): InboxItem => ({
    kind: 'completion', entityId, occurrence: '1', title: entityId, subtitle: 'Inbox', occurredAt, readAt: null,
    priority: 'low', badge: 'Quick task', canDismiss: true, canSnooze: true, actions: [{ verb: 'open', label: 'Open work' }], alertKey: 'highFailedRun', ...over,
  });
  const project = (projectId: string) => ({
    projectId, engine: 'cold' as const, summary: { title: projectId.toUpperCase(), active: 0, queued: 0, releaseReady: 0, updatedAt: 1 },
  });
  const head = (projectId: string, items: InboxItem[], over: Partial<GlobalInbox['projects'][number]> = {}): GlobalInbox['projects'][number] => ({
    projectId, syncedAt: 1, stale: false, counts: { high: items.filter((each) => each.priority === 'high').length }, items, ...over,
  });

  test('each pill narrows rows and counts alike, and a host alert counts once, under the project it names or the Host, in Home and in that project\'s own Inbox', () => {
    const high = (entityId: string, at = 1) => item(entityId, at, { priority: 'high' });
    // a GitHub alert of sleeping project `b`, which the server reads without waking it
    const pr = item('b#7', 4, { kind: 'github_ci', priority: 'high', canSnooze: false, alertKey: 'highGithubCi' });
    const inbox: GlobalInbox = {
      host: { items: [{ item: high('sign-in', 9) }, { projectId: 'a', item: high('preview', 8) }, { projectId: 'gone', item: high('ghost') }, { projectId: 'b', item: pr }], snoozed: [] },
      projects: [
        // the head carries fewer High items than the engine counted
        head('a', [high('ask'), item('reply', 2, { priority: 'normal' })], { counts: { high: 5 } }),
        head('b', [high('held'), item('shipped', 3, { priority: 'low' })]),
      ],
    };
    const projects = [project('a'), project('b')];
    const shown = (scope?: HomeScope) => {
      const { rows, high } = homeInbox(inbox, projects, scope);
      return [rows.map((row) => `${row.project}:${row.item.entityId}${row.host ? '*' : ''}`).sort(), high];
    };
    expect(shown()).toEqual([['A:ask', 'A:preview*', 'A:reply', 'B:b#7*', 'B:held', 'B:shipped', 'Host:sign-in*'], 8]);
    expect(shown({ projectId: 'a' })).toEqual([['A:ask', 'A:preview*', 'A:reply', 'Host:sign-in*'], 6]);
    expect(shown('host')).toEqual([['Host:sign-in*'], 1]);
    expect(shown({ projectId: 'b' })).toEqual([['B:b#7*', 'B:held', 'B:shipped', 'Host:sign-in*'], 3]);
    expect(projects.map(({ projectId }) => highBadge(inbox, projects, { projectId }))).toEqual([5, 2]);
    // the preview is listed, so it is not among what is left out
    expect(homeInbox(inbox, projects).more).toEqual([{ projectId: 'a', project: 'A', count: 3 }]);

    const global = { projects: [head('p1', [high('stale')], { stale: true, counts: { high: 99 } })], host: PARITY_HOST };
    const panel = projectPanel('p1', null, global);
    expect(panel.high).toBe(4);
    const items = panel.rows.map((row) => {
      if (!('host' in row)) throw new Error('Unexpected cached project row');
      const { item, projectId, host, ...pull } = row;
      expect(host).toBe(true);
      return { ...item, projectId: projectId ?? undefined, ...pull };
    });
    const snoozed = panel.snoozed.map(({ item, projectId, until }) => ({ item: { ...item, projectId: projectId ?? undefined }, until }));
    const cleared = projectPanel('p1', { items: [], snoozed: [], more: [], counts: { high: 0, normal: 0, low: 0 } }, global);
    expect(cleared).toEqual(panel);
    const live = projectPanel('p1', PARITY_LIVE, global);
    expect(live).toEqual({
      high: 6, uncarried: 1,
      rows: [{ projectId: 'p1', item: PARITY_LIVE.items[0] }, ...panel.rows],
      snoozed: [{ projectId: 'p1', ...PARITY_LIVE.snoozed[0] }, ...panel.snoozed],
    });
    const destinations = [...items, ...snoozed.map(({ item }) => item)].map(inboxDestination);
    expect(JSON.parse(JSON.stringify({ items, snoozed, destinations }))).toEqual(PARITY_DECISIONS);
  });

  test('stale-alert-refresh distinguishes a replacement from another project or alert on the same PR', () => {
    const { item } = PARITY_HOST.items.find(entry => entry.projectId === 'p1' && entry.item.kind === 'github_ci')!;
    const target = { projectId: 'p1', item };
    const inbox = { projects: [], host: PARITY_HOST };
    expect(refreshedAlert(inbox, { ...target, item: { ...item, occurrence: 'previous' } })).toBe('updated');
    expect(refreshedAlert({ projects: [] }, target)).toBe('failed');
    const remaining = PARITY_HOST.items.filter(entry => entry.item !== item);
    expect(refreshedAlert({ ...inbox, host: { ...PARITY_HOST, items: remaining } }, target)).toBe('gone');
  });
});

describe('settings input', () => {
  const saved = draftOf({ machine: null, workspaceCommand: 'npm ci', localFiles: ['.env'] }, [{ cwd: '.', command: 'npm test' }]);
  const edit = (patch: Partial<SetupDraft>): SetupDraft => ({ ...saved, ...patch });

  test('project setup saves only what changed and refuses empty commands and unsafe or repeated paths', () => {
    {
      expect(savePayload(saved, saved)).toEqual({ setup: null, checks: null });
      expect(savePayload(saved, edit({ workspaceCommand: '  ' }))).toEqual({ setup: { op: 'set', workspaceCommand: null }, checks: null });
      expect(savePayload(saved, edit({ checks: [{ cwd: '', command: 'make' }], machine: { command: ' bash i.sh ', path: ['bin'], os: ['linux'] } }))).toEqual({
        setup: { op: 'set', machine: { command: 'bash i.sh', path: ['bin'], os: ['linux'] } },
        checks: [{ cwd: '.', command: 'make' }],
      });
      const withMachine = edit({ machine: { command: 'x', path: [], os: [] } });
      expect(savePayload(withMachine, edit({}))).toEqual({ setup: { op: 'set', machine: null }, checks: null });
    }
    {
      expect(problemsOf(saved)).toEqual({});
      expect(problemsOf(edit({ checks: [{ cwd: '', command: ' ' }] })).Checks).toBeDefined();
      expect(problemsOf(edit({ machine: { command: '', path: ['bin'], os: [] } }))['Machine setup']).toMatch(/needs a command/);
      expect(problemsOf(edit({ localFiles: ['a', 'a'] }))['Local files']).toBeDefined();
      expect(problemsOf(edit({ localFiles: ['../secret'] }))['Local files']).toBeDefined();
      expect(problemsOf(edit({ checks: [{ cwd: '.', command: 'npm test' }, { cwd: ' ', command: 'npm test ' }] })).Checks).toMatch(/listed twice/);
      for (const cwd of ['../x', '/abs', 'a\\b', 'a//b']) expect(problemsOf(edit({ checks: [{ cwd, command: 'make' }] })).Checks).toBeDefined();
    }
  });
});

describe('release grouping', () => {
  const releaseStub = (over: Partial<Release>): Release => ({
    releaseId: 'rel-1', milestoneId: null, milestoneCode: null, milestoneTitle: 'Title', version: 'v1.0.0', state: 'awaiting_gate',
    notes: '', notYet: false, notYetNote: null, steps: [], lastError: null, publishPhase: null, commitId: null, releasedAt: null, updatedAt: 0, ...over,
  });

  const slice = (sliceId: string, milestoneId: string | null) => ({ sliceId, milestoneId, milestoneCode: null, milestoneTitle: null, title: sliceId, commitId: null });
  const train = (slices: ReturnType<typeof slice>[], milestones: Train['milestones'] = []) => ({ targetBranch: null, slices, milestones }) as unknown as Train;
  const milestone = { milestoneId: 'm1', code: 'M1', title: 'Engine', readyCount: 1, totalCount: 2, complete: false } as Train['milestones'][number];


  test('quick tasks group once after the milestones, carry no roadmap code, and alone default to a patch', () => {
    const mixed = train([slice('a', 'm1'), slice('q1', null), slice('q2', null)], [milestone]);
    expect(trainGroups(mixed).map((group) => [group.key, group.chip, group.slices.map((row) => row.sliceId)])).toEqual([
      ['m1', 'M1 · 1', ['a']], ['quick', 'Quick tasks · 2', ['q1', 'q2']],
    ]);
    expect(trainGroups(train([slice('a', 'm1')], [milestone])).map((group) => group.key)).toEqual(['m1']);
    expect([defaultBump(mixed), defaultBump(train([slice('q1', null)])), defaultBump(null)]).toEqual(['minor', 'patch', 'minor']);
    const release = releaseStub({ state: 'released', quickTasks: [{ sliceId: 'q1' as never, title: 'Fix', state: 'released', workflowSlug: 'quick' }] });
    expect(quickSlicesOf(release).map((row) => [row.sliceId, row.state, row.code])).toEqual([['q1', 'released', undefined]]);
    expect(milestoneLabel({ code: 'side-requests', title: 'Side Requests' })).toBe('Side Requests');
  });
});

describe('diff highlighting', () => {
  test('only known languages are highlighted, and oversized files are skipped before any work', () => {
    expect(['src/app.MTS', 'Dockerfile.dev', 'ci.yml', 'a.sh', 'a.txt'].map(languageFor))
      .toEqual(['typescript', 'docker', 'yaml', 'shellscript', undefined]);
    expect(highlight('a.ts', Array<string>(2501).fill(''))).toBeUndefined();
    expect(highlight('a.ts', ['é'.repeat(102401)])).toBeUndefined();
  });
});
