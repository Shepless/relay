import { useMemo, useState } from 'react';
import type { PlanMilestone } from '../../../src/shared/contracts/plan';
import { milestoneProgress } from '../../../src/shared/needs';
import { Chip, FilterChip, ListDetailRow } from '../kit';
import { tagOf, type SliceEntry } from '../shell/model';
import { ProgressBar } from './MilestoneGraph';
import { ROADMAP_FILTERS, milestoneFilterKind, roadmapMilestoneStanding, type RoadmapFilter } from './standing';

/** How many finished milestones show before "Show n older". */
export const FINISHED_SHOWN = 3;

const ownOf = (milestone: PlanMilestone, entries: SliceEntry[]) => entries.filter((entry) => entry.milestone.id === milestone.id);

/**
 * The milestone a Roadmap with none in its address opens on: the first Active, else the first Planned, else the
 * newest Finished (the last in roadmap order); with none of those, the first milestone.
 */
export function defaultMilestone(milestones: readonly PlanMilestone[], entries: SliceEntry[]): PlanMilestone | undefined {
  const kinds = milestones.map((milestone) => milestoneFilterKind(milestone, entries));
  const first = (kind: Exclude<RoadmapFilter, 'all'>) => milestones[kinds.indexOf(kind)];
  return first('active') ?? first('planned') ?? milestones[kinds.lastIndexOf('done')] ?? milestones[0];
}

/**
 * A panel's one quiet line, the first that applies: "● n needs you", else "n being worked on", else the plan's own
 * hint. Null when none does.
 */
export function panelLine(milestone: PlanMilestone, ownEntries: SliceEntry[]): { text: string; needs: boolean } | null {
  const needs = ownEntries.filter((entry) => entry.question && entry.phase !== 'done').length;
  if (needs) {
    return { text: `● ${needs} needs you`, needs: true };
  }
  const working = ownEntries.filter((entry) => entry.group === 'active').length;
  if (working) {
    return { text: `${working} being worked on`, needs: false };
  }
  const hint = milestone.hint.trim();
  return hint ? { text: hint, needs: false } : null;
}

/** A finished milestone's last word: "ready to release" while its release waits for the go, its version once released, else nothing. */
function finishedWord(milestone: PlanMilestone): { text: string; ready: boolean } | null {
  const release = milestone.release;
  if (release?.state === 'ready' && !release.notYet) {
    return { text: 'ready to release', ready: true };
  }
  return release?.state === 'released' && release.version ? { text: release.version, ready: false } : null;
}

export interface MilestoneListProps {
  milestones: PlanMilestone[];
  entries: SliceEntry[];
  /** The chosen milestone's id. */
  selected?: string | null;
  onPick(id: string): void;
  filter: RoadmapFilter;
  onFilter(filter: RoadmapFilter): void;
}

/**
 * The Roadmap's left list: the filter chips, a panel for each unfinished milestone, and one dim line for each
 * finished one (the newest three, then "Show n older").
 */
export function MilestoneList({ milestones, entries, selected, onPick, filter, onFilter }: MilestoneListProps) {
  const [showOlder, setShowOlder] = useState(false);
  const kinds = useMemo(() => new Map(milestones.map((milestone) => [milestone.id, milestoneFilterKind(milestone, entries)])), [milestones, entries]);
  const counts = useMemo(() => {
    const found: Record<RoadmapFilter, number> = { all: milestones.length, active: 0, planned: 0, failed: 0, done: 0 };
    for (const kind of kinds.values()) {
      found[kind] += 1;
    }
    return found;
  }, [milestones.length, kinds]);
  const visible = filter === 'all' ? milestones : milestones.filter((milestone) => kinds.get(milestone.id) === filter);
  const unfinished = visible.filter((milestone) => kinds.get(milestone.id) !== 'done');
  const finished = visible.filter((milestone) => kinds.get(milestone.id) === 'done').reverse();
  const older = finished.length - FINISHED_SHOWN;
  const olderOpen = showOlder || finished.slice(FINISHED_SHOWN).some((milestone) => milestone.id === selected);
  const finishedShown = olderOpen ? finished : finished.slice(0, FINISHED_SHOWN);

  return (
    <div className="ml-list">
      <div className="ml-chips" role="group" aria-label="Show milestones">
        {ROADMAP_FILTERS.map((item) => (
          <FilterChip key={item.id} active={filter === item.id} count={counts[item.id]} onClick={() => onFilter(item.id)}>
            {item.label}
          </FilterChip>
        ))}
      </div>
      {unfinished.length ? (
        <section className="ml-group" aria-label="Unfinished">
          <h3 className="ml-heading">Unfinished</h3>
          {unfinished.map((milestone) => (
            <UnfinishedRow key={milestone.id} milestone={milestone} own={ownOf(milestone, entries)} current={milestone.id === selected} onPick={() => onPick(milestone.id)} />
          ))}
        </section>
      ) : null}
      {finished.length ? (
        <section className="ml-group" aria-label="Finished">
          <h3 className="ml-heading">Finished</h3>
          {finishedShown.map((milestone) => (
            <FinishedRow key={milestone.id} milestone={milestone} current={milestone.id === selected} onPick={() => onPick(milestone.id)} />
          ))}
          {older > 0 && !olderOpen ? (
            <button type="button" className="ml-older" onClick={() => setShowOlder(true)}>
              {`Show ${older} older`}
            </button>
          ) : null}
        </section>
      ) : null}
      {!visible.length ? <p className="ml-none">No milestones here.</p> : null}
    </div>
  );
}

function UnfinishedRow({ milestone, own, current, onPick }: { milestone: PlanMilestone; own: SliceEntry[]; current: boolean; onPick(): void }) {
  const standing = roadmapMilestoneStanding(milestone, own);
  const { done, total } = milestoneProgress(milestone);
  const count = total > 0 ? `${done} of ${total}` : '0 slices';
  const line = panelLine(milestone, own);
  const tag = tagOf(milestone);
  const label = [`${tag} ${milestone.title}`, standing.word, total > 0 ? `${done} of ${total} merged` : 'no slices yet', line?.text.replace(/^● /, '')].filter(Boolean).join(', ');
  return (
    <ListDetailRow current={current} label={label} onPick={onPick}>
      <span className="ml-item" data-milestone-id={milestone.id}>
        <span className="ml-top">
          <span className="ml-code">{tag}</span>
          <span className="ml-name">{milestone.title}</span>
          <Chip tone={standing.tone} spin={standing.spin}>
            {standing.word}
          </Chip>
        </span>
        <span className="ml-progress">
          <span className="ml-bar">
            <ProgressBar done={done} total={total} tone={standing.tone} />
          </span>
          <span className="ml-count">{count}</span>
        </span>
        {line ? <span className={line.needs ? 'ml-line ml-needs' : 'ml-line'}>{line.text}</span> : null}
      </span>
    </ListDetailRow>
  );
}

function FinishedRow({ milestone, current, onPick }: { milestone: PlanMilestone; current: boolean; onPick(): void }) {
  const tag = tagOf(milestone);
  const word = finishedWord(milestone);
  const label = [`${tag} ${milestone.title}`, 'finished', word?.text].filter(Boolean).join(', ');
  return (
    <ListDetailRow current={current} label={label} onPick={onPick}>
      <span className="ml-done" data-milestone-id={milestone.id}>
        <span className="ml-dot" aria-hidden="true" />
        <span className="ml-code">{tag}</span>
        <span className="ml-name">{milestone.title}</span>
        {word ? <span className={word.ready ? 'ml-ver ml-ready' : 'ml-ver'}>{word.text}</span> : null}
      </span>
    </ListDetailRow>
  );
}
