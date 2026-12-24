import { computeSliceWaves, isDone } from '@relay-v3/contract';
import { useState, type ReactNode } from 'react';
import { LeadNote, useAskLead } from './ask-lead';
import { Button } from './relay/Button';
import { Text } from './relay/Layout';
import { FlatGroup, FlatList } from './relay/Panel';
import { cn } from '../ui/cn';
import { isReady, type Entry, type Milestone, type PlanIndex } from './work-index';

/**
 * How much of a milestone can be built side by side, from its dependency waves: the list's quiet cue, the header's
 * wave-width strip (with a way to ask Lead about a serial chain) and the Waves layout of its slices.
 */

const wavesOf = (milestone: Milestone) => computeSliceWaves(milestone.slices.map((slice) => ({ id: slice.sliceId, deps: slice.deps })));

/** The milestone's waves while they say something: not once shipped, and not for fewer than two slices. */
export function shownWaves(milestone: Milestone): ReturnType<typeof computeSliceWaves<string>> | null {
  if (milestone.status === 'shipped' || milestone.slices.length < 2) return null;
  const waves = wavesOf(milestone);
  return waves.waves === 0 ? null : waves;
}

const counted = (count: number) => `${count} ${count === 1 ? 'wave' : 'waves'}`;

export function WaveCue({ milestone }: { readonly milestone: Milestone }) {
  const waves = shownWaves(milestone);
  if (waves === null) return null;
  return <span className={cn('shrink-0 text-xs whitespace-nowrap tabular-nums', waves.isSerialChain ? 'text-warning' : 'text-muted-foreground')}>{waves.isSerialChain ? 'Serial' : counted(waves.waves)}</span>;
}

/** One bar per wave, as tall as it is wide in slices; a serial chain is a flat dashed line instead. */
function WaveStrip({ counts, widest, serial }: { readonly counts: readonly number[]; readonly widest: number; readonly serial: boolean }) {
  if (serial) return <span aria-hidden="true" className="h-1 max-w-35 shrink-0 bg-[repeating-linear-gradient(90deg,var(--warning)_0_3px,transparent_3px_5px)]" style={{ width: counts.length * 5 - 2 }} />;
  return (
    <span aria-hidden="true" className="flex h-3 max-w-35 shrink-0 items-end gap-0.5 overflow-hidden">
      {counts.map((count, at) => <i key={at} className="w-[3px] shrink-0 rounded-[1px] bg-foreground/60" style={{ height: widest > 1 ? 4 + ((count - 1) / (widest - 1)) * 8 : 4 }} />)}
    </span>
  );
}

const parallelizePrompt = (milestone: Milestone) =>
  `Milestone ${milestone.code === null ? '' : `${milestone.code} · `}"${milestone.title}" is a serial chain: each of its ${milestone.slices.length} slices waits on the one before it, so only one can build at a time. Please review its slice dependencies, keep only the real ones (re-split slices if that helps) and replan so independent work can build in parallel.`;

/** The serial chain's way out: ask Lead to replan it; once sent, the way to Lead's chat replaces the button. */
function AskToParallelize({ projectId, milestone }: { readonly projectId: string; readonly milestone: Milestone }) {
  const lead = useAskLead(projectId);
  return (
    <>
      {lead.phase !== 'sent' && <Button size="sm" icon="message-square" loading={lead.phase === 'sending'} onClick={() => lead.ask(parallelizePrompt(milestone))}>Ask Lead to parallelize</Button>}
      <LeadNote projectId={projectId} ask={lead} />
    </>
  );
}

/** The header's line: the wave-width strip and what it means. */
export function Parallelism({ projectId, milestone }: { readonly projectId: string; readonly milestone: Milestone }) {
  const waves = shownWaves(milestone);
  if (waves === null) return null;
  const { isSerialChain: serial, maxParallel } = waves;
  const detail = serial ? ' · Serial' : maxParallel > 1 ? ` · up to ${maxParallel} in parallel` : '';
  return (
    <>
      <span className={cn('flex items-center gap-2 text-xs whitespace-nowrap tabular-nums', serial && 'text-warning')}>
        <WaveStrip counts={waves.waveCounts} widest={maxParallel} serial={serial} />
        <span>{counted(waves.waves)}{detail}</span>
      </span>
      {serial && <AskToParallelize key={milestone.milestoneId} projectId={projectId} milestone={milestone} />}
    </>
  );
}

interface Group {
  readonly label: string;
  /** A run of one-slice waves folded together: a chain, as each wave waits on the one before. */
  readonly folded: boolean;
  readonly entries: readonly Entry[];
}

/** The shown slices by wave, consecutive one-slice waves folded into one group; a group the filters empty is left out. */
function groupsOf(milestone: Milestone, entries: readonly Entry[]): readonly Group[] {
  const { wavesById, waveCounts } = wavesOf(milestone);
  const groups: Group[] = [];
  const add = (first: number, last: number) => {
    const shown = entries.filter((entry) => {
      const wave = wavesById.get(entry.slice.sliceId);
      return wave !== undefined && wave >= first && wave <= last;
    });
    if (shown.length > 0) groups.push({ label: first === last ? `Wave ${first}` : `Waves ${first}–${last}`, folded: first !== last, entries: shown });
  };
  for (let first = 1; first <= waveCounts.length; ) {
    let last = first;
    while (waveCounts[first - 1] === 1 && waveCounts[last] === 1) last += 1;
    add(first, last);
    first = last + 1;
  }
  // a dependency cycle leaves slices without a wave; they must not vanish from the list
  const unplaced = entries.filter((entry) => !wavesById.has(entry.slice.sliceId));
  if (unplaced.length > 0) groups.push({ label: 'No wave', folded: false, entries: unplaced });
  return groups;
}

const STATE_WORDS: readonly (readonly [string, (entry: Entry, index: PlanIndex) => boolean])[] = [
  ['merged', ({ status }) => isDone(status)],
  ['building', ({ status }) => status.kind === 'building' || status.kind === 'retrying'],
  ['needs you', ({ status }) => status.kind === 'waiting_owner'],
  ['held', ({ status }) => status.kind === 'held'],
  ['stopped', ({ status }) => status.kind === 'stopped'],
  ['queued', ({ status }) => status.kind === 'queued'],
  ['ready', ({ slice }, index) => isReady(slice, index.entries)],
];

/** `2 merged · 2 building`; a lone slice needs no count, just the word. Slices still waiting on others are not counted. */
function summaryOf(entries: readonly Entry[], index: PlanIndex): string {
  return STATE_WORDS.flatMap(([word, is]) => {
    const count = entries.filter((entry) => is(entry, index)).length;
    if (count === 0) return [];
    return [entries.length === 1 ? `${word[0]?.toUpperCase()}${word.slice(1)}` : `${count} ${word}`];
  }).join(' · ');
}

interface WaveGroupsProps {
  readonly milestone: Milestone;
  readonly entries: readonly Entry[];
  readonly index: PlanIndex;
  readonly children: (entry: Entry) => ReactNode;
}

/** The milestone's slices grouped by wave, each group collapsible. */
export function WaveGroups({ milestone, entries, index, children }: WaveGroupsProps) {
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const toggle = (label: string) => setCollapsed((was) => {
    const next = new Set(was);
    if (!next.delete(label)) next.add(label);
    return next;
  });
  return (
    <div className="flex min-w-0 shrink-0 flex-col">
      {groupsOf(milestone, entries).map((group) => {
        const expanded = !collapsed.has(group.label);
        const summary = group.folded ? 'One slice each' : summaryOf(group.entries, index);
        return (
          <FlatGroup
            key={group.label}
            label={group.label}
            count={group.folded ? undefined : group.entries.length}
            expanded={expanded}
            onToggle={() => toggle(group.label)}
            actions={summary === '' ? undefined : <span className="text-xs font-normal tabular-nums text-muted-foreground max-md:pr-3">{summary}</span>}
          >
            {expanded && (
              <>
                {group.folded && <Text variant="small" muted as="p" className="px-4 pb-1.5 md:px-0">Each slice waits on the one before it, so only one can build at a time.</Text>}
                <FlatList aria-label={`${group.label} slices`}>{group.entries.map(children)}</FlatList>
              </>
            )}
          </FlatGroup>
        );
      })}
    </div>
  );
}
