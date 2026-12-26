import { describe, expect, it } from 'vitest';
import { milestoneName, publishPhaseText, stepTrackOf, type Release } from './release-parts';
import { defaultBump, milestoneLabel, trainGroups, type Train } from './release-train';
import { quickSlicesOf } from './WorkReleases';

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
