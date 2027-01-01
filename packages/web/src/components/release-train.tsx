import type { RpcOutput } from '@relay-v3/contract';
import { formatSemver, parseSemver } from '@relay-v3/contract';
import { useState } from 'react';
import { useTransport } from '../transport/react';
import { cn } from '../ui/cn';
import { Input } from '../ui/input';
import { plainTitle } from './display-subject';
import { OwnerSurface } from './relay/OwnerSurface';
import { Button } from './relay/Button';
import { Icon } from './relay/Icon';
import { FlatGroup, FlatList, FlatListRow, StatusRow } from './relay/Panel';
import { SegmentedControl } from './relay/SegmentedControl';
import { DetailHeader } from './relay/Templates';
import { shownMilestoneCode } from './MilestoneParts';
import { useReleaseAction } from './release-parts';

export type Train = NonNullable<RpcOutput<'release.list'>['train']>;
type Bump = 'patch' | 'minor' | 'major' | 'custom';

const BLOCKED_REASON = 'Finish or dismiss the open release first';

const sliceNoun = (count: number): string => (count === 1 ? 'slice' : 'slices');
export const slicesWord = (count: number): string => `${count} ${sliceNoun(count)}`;
/** The next train's title; while a release is open the train only gathers slices for after it. */
export const trainTitle = (count: number, blocked: boolean): string =>
  (blocked ? `Ready to release · ${count} more ${sliceNoun(count)}` : 'Ready to release');
export const milestoneLabel = (milestone: { readonly code: string | null; readonly title: string }): string =>
  shownMilestoneCode(milestone) ?? milestone.title;
/** The heading standalone quick tasks, which have no milestone, are grouped under. */
export const QUICK_TASKS = 'Quick tasks';
export const tasksWord = (count: number): string => `${count} ${count === 1 ? 'task' : 'tasks'}`;

/** The train's slices as its screens group them: each milestone's, then the standalone quick tasks. */
export function trainGroups(train: Train) {
  const groups = train.milestones.map((milestone) => {
    const code = shownMilestoneCode(milestone);
    return {
      key: milestone.milestoneId as string,
      name: milestoneLabel(milestone),
      heading: code === null ? milestone.title : `${code} · ${milestone.title}`,
      countLabel: milestone.complete ? 'milestone complete' : `${milestone.readyCount} of ${milestone.totalCount} slices`,
      chip: `${milestoneLabel(milestone)} · ${milestone.readyCount}`,
      slices: train.slices.filter((slice) => slice.milestoneId === milestone.milestoneId),
    };
  });
  const quick = train.slices.filter((slice) => slice.milestoneId === null);
  if (quick.length === 0) return groups;
  return [...groups, { key: 'quick', name: QUICK_TASKS, heading: QUICK_TASKS, countLabel: tasksWord(quick.length), chip: `${QUICK_TASKS} · ${quick.length}`, slices: quick }];
}

/** A train of nothing but quick tasks is a patch unless the owner says otherwise. */
export const defaultBump = (train: Train | null): 'patch' | 'minor' =>
  (train !== null && train.slices.length > 0 && train.slices.every((slice) => slice.milestoneId === null) ? 'patch' : 'minor');

/** The tag each bump would give, from the newest shipped version (a project with none starts from v0.0.0). */
function bumpedVersions(latest: string | null): Readonly<Record<Exclude<Bump, 'custom'>, string>> {
  const [major, minor, patch] = (latest === null ? null : parseSemver(latest)) ?? [0, 0, 0];
  return { patch: formatSemver([major, minor, patch + 1]), minor: formatSemver([major, minor + 1, 0]), major: formatSemver([major + 1, 0, 0]) };
}

export function useTrainCut(projectId: string, latest: string | null, train: Train | null) {
  const socket = useTransport();
  const { busy, error, run } = useReleaseAction();
  const [picked, setBump] = useState<Bump | null>(null);
  const bump = picked ?? defaultBump(train);
  const [custom, setCustom] = useState('');
  const versions = bumpedVersions(latest);
  const tag = bump === 'custom' ? custom.trim() : versions[bump];
  const cut = () => void run(() => socket.call('release.cut', { title: tag }, projectId));
  return { bump, setBump, custom, setCustom, versions, tag, busy, error, cut };
}

type TrainCut = ReturnType<typeof useTrainCut>;

export function NextTrainCutButton({ blocked, cut, size }: {
  readonly blocked: boolean;
  readonly cut: TrainCut;
  readonly size: 'sm' | 'md';
}) {
  if (blocked) {
    return (
      <Button variant="outline" icon="rocket" size={size} disabled title={BLOCKED_REASON}>
        Cut release
      </Button>
    );
  }
  return (
    <Button variant="primary" icon="rocket" size={size} loading={cut.busy} disabled={cut.tag === ''} onClick={cut.cut}>
      Cut release
    </Button>
  );
}

interface NextTrainHeaderProps {
  readonly train: Train;
  readonly blocked: boolean;
  readonly embedded?: boolean;
  readonly cut: TrainCut;
}

export function NextTrainHeader({ train, blocked, embedded = false, cut }: NextTrainHeaderProps) {
  const count = train.slices.length;
  return (
    <DetailHeader
      breadcrumb={embedded ? 'Next train' : undefined}
      title={trainTitle(count, blocked)}
      actions={<NextTrainCutButton blocked={blocked} cut={cut} size="sm" />}
      badges={
        <>
          <span>{slicesWord(count)}</span>
          {trainGroups(train).map((group) => <span key={group.key}>{group.chip}</span>)}
          {train.targetBranch ? (
            <span className="inline-flex items-center gap-1">
              <Icon name="git-branch" size={14} />
              <span>{train.targetBranch}</span>
            </span>
          ) : null}
        </>
      }
      className={embedded ? 'px-0 pt-0 pb-0 md:px-0 md:pt-0' : undefined}
    />
  );
}

interface NextTrainBodyProps {
  readonly train: Train;
  readonly blocked: boolean;
  readonly embedded?: boolean;
  /** Roadmap codes by slice id; null while the plan loads, so rows show no code rather than a made-up one. */
  readonly codes: ReadonlyMap<string, string> | null;
  readonly cut: TrainCut;
}

function TrainCutControls({ cut, embedded }: { readonly cut: TrainCut; readonly embedded: boolean }) {
  return (
    <div className={cn('flex min-w-0 flex-col gap-2.5', embedded ? 'pb-4' : 'px-4 pt-1 pb-3')}>
      <div className="flex min-w-0 flex-col gap-2 md:flex-row md:flex-wrap md:items-center md:gap-2.5">
        <span className="text-xs text-muted-foreground">Version</span>
        {/* Pad the scrollport so the slim segments' 44px touch reach is not clipped while the bar stays 28px/36px. */}
        <div className="-my-1.5 overflow-x-auto py-1.5 scrollbar-none [&>div]:w-max [&>div]:max-w-none">
          <SegmentedControl
            aria-label="Version bump"
            size="slim"
            value={cut.bump}
            onValueChange={(next) => cut.setBump(next as Bump)}
            items={[
              { value: 'patch', label: `Patch ${cut.versions.patch}` },
              { value: 'minor', label: `Minor ${cut.versions.minor}` },
              { value: 'major', label: `Major ${cut.versions.major}` },
              { value: 'custom', label: 'Custom' },
            ].map((item) => ({ ...item, disabled: cut.busy }))}
          />
        </div>
      </div>
      {cut.bump === 'custom' && (
        <Input
          disabled={cut.busy}
          aria-label="Custom tag"
          placeholder={cut.versions.minor}
          value={cut.custom}
          onChange={(event) => cut.setCustom(event.target.value)}
        />
      )}
      {cut.error !== null && <OwnerSurface variant="inline" failure={cut.error} />}
      {embedded && (
        <p className="text-xs text-muted-foreground">
          Relay writes release notes and verifies in a clean worktree, then waits for your approval before publishing.
        </p>
      )}
    </div>
  );
}

/** Inline Next train view: version bump controls above grouped flat rows of ready slices. */
export function NextTrainBody({ train, blocked, embedded = false, codes, cut }: NextTrainBodyProps) {
  return (
    <div className="flex min-w-0 flex-col tabular-nums">
      {blocked ? (
        <p className={cn('text-xs text-muted-foreground', embedded ? 'pb-4' : 'px-4 pt-1 pb-3')}>
          {`Landed after the open release was cut. It rides the next train. ${BLOCKED_REASON}.`}
        </p>
      ) : (
        <TrainCutControls cut={cut} embedded={embedded} />
      )}
      <div className={cn('flex min-w-0 flex-col border-t border-hairline pt-1', embedded && 'md:-mx-6 md:px-6')}>
        {trainGroups(train).map(({ key, name, heading, countLabel, slices }) => (
            <FlatGroup key={key} label={heading} count={countLabel}>
              <FlatList aria-label={`${name} slices`}>
                {slices.map((slice) => (
                  <FlatListRow key={slice.sliceId} data-slice={slice.sliceId}>
                    <StatusRow
                      tone="completed"
                      code={codes?.get(slice.sliceId)}
                      title={plainTitle(slice.title)}
                      meta={slice.commitId !== null ? <code className="font-mono text-xs">{slice.commitId.slice(0, 7)}</code> : undefined}
                    />
                  </FlatListRow>
                ))}
              </FlatList>
            </FlatGroup>
        ))}
      </div>
      {!embedded && !blocked && (
        <p className="px-4 py-4 text-xs text-muted-foreground">
          Relay writes release notes and verifies in a clean worktree, then waits for your approval before publishing.
        </p>
      )}
    </div>
  );
}
