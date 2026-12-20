import { describe, expect, it } from 'vitest';
import { milestoneName, publishPhaseText, stepTrackOf, type Release } from './release-parts';
import { milestoneLabel } from './release-train';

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
