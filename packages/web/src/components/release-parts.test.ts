import { describe, expect, it } from 'vitest';
import { stepTrackOf } from './release-parts';

describe('stepTrackOf', () => {
  it('words step names through the shared label helper', () => {
    const steps = [{ name: 'release_notes', type: 'notes', status: 'succeeded' }, { name: 'release_gate', type: 'gate', status: 'waiting' }] as Parameters<typeof stepTrackOf>[0];
    expect(stepTrackOf(steps).map((step) => step.label)).toEqual(['Release notes', 'Release gate']);
  });
});
