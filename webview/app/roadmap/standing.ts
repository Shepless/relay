import type { PlanMilestone } from '../../../src/shared/contracts/plan';
import { milestoneStanding, milestoneWaits } from '../../../src/shared/needs';
import { detailOf, lineOf, milestoneDone, standingOf, type SliceEntry, type SliceStanding } from '../shell/model';

export type RoadmapFilter = 'all' | 'active' | 'planned' | 'failed' | 'done';

export const ROADMAP_FILTERS: readonly { id: Exclude<RoadmapFilter, 'all'> | 'all'; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'active', label: 'Active' },
  { id: 'planned', label: 'Planned' },
  { id: 'failed', label: 'Failed' },
  { id: 'done', label: 'Done' },
];

/** Classifies a milestone for Roadmap filter chips and Unfinished/Finished grouping. */
export function milestoneFilterKind(milestone: PlanMilestone, entries: SliceEntry[]): Exclude<RoadmapFilter, 'all'> {
  const own = entries.filter((entry) => entry.milestone.id === milestone.id);
  if (milestoneWaits(milestone) || milestone.release?.state === 'failed' || own.some((entry) => entry.phase === 'failed')) {
    return 'failed';
  }
  if (milestone.record?.state === 'merging' || milestone.release?.state === 'releasing') {
    return 'active';
  }
  if (milestoneDone(milestone, entries)) {
    return 'done';
  }
  if (
    Boolean(milestone.planning) ||
    own.some((entry) => entry.group === 'active' || entry.phase === 'done' || entry.slice.queued)
  ) {
    return 'active';
  }
  return 'planned';
}

/** Derives a Roadmap milestone header's chip word, tone, and active spinner flag. */
export function roadmapMilestoneStanding(
  milestone: PlanMilestone,
  ownEntries: SliceEntry[],
): { word: string; tone: SliceStanding['tone']; spin: boolean } {
  if (milestone.planning && !milestone.slices.length) {
    return { word: 'Planning', tone: 'work', spin: true };
  }
  const base = milestoneStanding(milestone);
  if (base.word === 'Not merged' || base.word === 'Release failed') {
    return { ...base, spin: false };
  }
  if (base.word === 'Merging' || base.word === 'Releasing') {
    return { ...base, spin: true };
  }
  const activelyWorking = ownEntries.some((entry) => entry.group === 'active' || entry.slice.queued);
  if (base.word === 'Being built') {
    if (!activelyWorking && ownEntries.some((entry) => entry.phase === 'failed')) {
      return { word: 'Failed', tone: 'bad', spin: false };
    }
    return { word: base.word, tone: base.tone, spin: activelyWorking };
  }
  if (!milestoneDone(milestone, ownEntries)) {
    if (ownEntries.some((entry) => entry.phase === 'failed')) {
      return { word: 'Failed', tone: 'bad', spin: false };
    }
    if (ownEntries.some((entry) => entry.question && entry.phase !== 'done')) {
      return { word: 'Needs you', tone: 'needs', spin: false };
    }
    if (base.word === 'In progress') {
      return { word: 'In progress', tone: 'work', spin: false };
    }
    if (ownEntries.some((entry) => entry.slice.queued)) {
      return { word: 'Queued', tone: 'work', spin: false };
    }
  }
  return { ...base, spin: false };
}

/** Concise status text for a Roadmap slice row, preserving phase prefixes and question prompts. */
export function sliceRowStatus(entry: SliceEntry): string {
  const sStanding = standingOf(entry);
  if (entry.question && entry.phase !== 'done') {
    return entry.question.title ? `${sStanding.word} · ${entry.question.title}` : sStanding.word;
  }
  if (entry.phase === 'plan') {
    return detailOf(entry) || sStanding.word;
  }
  if (entry.phase === 'stopped') {
    return sStanding.word;
  }
  return lineOf(entry.slice);
}
