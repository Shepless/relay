import type { RpcOutput } from '@relay-v3/contract';
import { formatSemver, parseSemver } from '@relay-v3/contract';
import { useState } from 'react';
import { createPortal } from 'react-dom';
import { useTransport } from '../transport/react';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../ui/collapsible';
import { Input } from '../ui/input';
import { Button } from './relay/Button';
import { Icon } from './relay/Icon';
import { Column } from './relay/Layout';
import { ItemCard } from './relay/ItemCard';
import { MobileFooter } from './relay/Mobile';
import { SegmentedControl } from './relay/SegmentedControl';
import { shownMilestoneCode } from './MilestoneParts';
import { useReleaseAction } from './release-parts';

export type Train = NonNullable<RpcOutput<'release.list'>['train']>;
type Bump = 'patch' | 'minor' | 'major' | 'custom';

export const slicesWord = (count: number): string => `${count} ${count === 1 ? 'slice' : 'slices'}`;
export const milestoneLabel = (milestone: { readonly code: string | null; readonly title: string }): string =>
  shownMilestoneCode(milestone) ?? milestone.title;

/** The tag each bump would give, from the newest shipped version (a project with none starts from v0.0.0). */
function bumpedVersions(latest: string | null): Readonly<Record<Exclude<Bump, 'custom'>, string>> {
  const [major, minor, patch] = (latest === null ? null : parseSemver(latest)) ?? [0, 0, 0];
  return { patch: formatSemver([major, minor, patch + 1]), minor: formatSemver([major, minor + 1, 0]), major: formatSemver([major + 1, 0, 0]) };
}

/** What the train carries, grouped by milestone, folded until asked for. */
function TrainSlices({ train, open, onChange }: { readonly train: Train; readonly open: boolean; readonly onChange: (open: boolean) => void }) {
  return (
    <Collapsible open={open} onOpenChange={onChange} className="flex min-w-0 flex-col gap-2">
      <CollapsibleTrigger className="group caption flex touch-target cursor-pointer items-center gap-1 self-start rounded-sm text-muted-foreground hover:text-foreground">
        <Icon name="chevron-right" size={14} className="transition-transform group-data-[state=open]:rotate-90" />
        {`${open ? 'Hide' : 'Show'} ${slicesWord(train.slices.length)}`}
      </CollapsibleTrigger>
      <CollapsibleContent className="flex min-w-0 flex-col gap-3 text-[13px]">
        {train.milestones.map((milestone) => {
          const code = shownMilestoneCode(milestone);
          const heading = code === null ? milestone.title : `${code} · ${milestone.title}`;
          return (
            <div key={milestone.milestoneId} className="min-w-0">
              <h4 className="small mb-1 text-muted-foreground">{`${heading} — ${milestone.complete ? 'milestone complete' : `${milestone.readyCount} of ${milestone.totalCount} slices`}`}</h4>
              <ul aria-label={`${milestoneLabel(milestone)} slices`} className="flex flex-col gap-1">
                {train.slices.filter((slice) => slice.milestoneId === milestone.milestoneId).map((slice) => (
                  <li key={slice.sliceId} className="flex min-w-0 items-center gap-2">
                    <span className="min-w-0 flex-1 truncate">{slice.title}</span>
                    {slice.commitId !== null && <code className="font-mono text-xs text-muted-foreground">{slice.commitId.slice(0, 7)}</code>}
                  </li>
                ))}
              </ul>
            </div>
          );
        })}
      </CollapsibleContent>
    </Collapsible>
  );
}

interface TrainCardProps {
  readonly projectId: string;
  readonly train: Train;
  /** The newest shipped version, which Patch / Minor / Major count up from. */
  readonly latest: string | null;
  readonly blocked: boolean;
  readonly phone: boolean;
  readonly footer: HTMLElement | null;
}

function CutControls({ projectId, latest, phone, footer }: Omit<TrainCardProps, 'blocked' | 'train'>) {
  const socket = useTransport();
  const { busy, error, run } = useReleaseAction();
  const [bump, setBump] = useState<Bump>('minor');
  const [custom, setCustom] = useState('');
  const versions = bumpedVersions(latest);
  const tag = bump === 'custom' ? custom.trim() : versions[bump];
  const cut = (
    <Button variant="primary" icon="rocket" size="md"
      loading={busy} disabled={tag === ''} onClick={() => void run(() => socket.call('release.cut', { title: tag }, projectId))}>
      Cut release
    </Button>
  );
  const sticky = phone && footer !== null;
  return (
    <>
      {phone && <span className="text-xs text-muted-foreground">Version</span>}
      {/* Pad the scrollport so the slim segments' 44px touch reach is not clipped while the bar stays 28px/36px. */}
      <div className="-my-1.5 overflow-x-auto py-1.5 scrollbar-none [&>div]:w-max [&>div]:max-w-none">
        <SegmentedControl
          aria-label="Version bump"
          size="slim"
          value={bump}
          onValueChange={(next) => setBump(next as Bump)}
          items={[
            { value: 'patch', label: `Patch ${versions.patch}` },
            { value: 'minor', label: `Minor ${versions.minor}` },
            { value: 'major', label: `Major ${versions.major}` },
            { value: 'custom', label: 'Custom' },
          ].map((item) => ({ ...item, disabled: busy }))}
        />
      </div>
      {bump === 'custom' && <Input disabled={busy} aria-label="Custom tag" placeholder={versions.minor} value={custom} onChange={(event) => setCustom(event.target.value)} />}
      {error !== null && <p role="alert" className="small text-destructive">{error}</p>}
      <div className="flex items-start gap-3">
        <span className="min-w-0 flex-1 text-xs text-muted-foreground">Relay writes release notes and verifies in a clean worktree, then waits for your approval before publishing.</span>
        {sticky ? createPortal(<MobileFooter>{cut}</MobileFooter>, footer) : cut}
      </div>
    </>
  );
}

function blockedCue(train: Train, blocked: boolean, phone: boolean) {
  if (!blocked || phone || train.milestones.length !== 1) return undefined;
  const [milestone] = train.milestones;
  return milestone?.code ? `${milestone.code} · ${milestone.readyCount}` : undefined;
}

/** The slices ready to ship as one release: what they are, the version to give it, and `Cut release`. */
export function TrainCard({ projectId, train, latest, blocked, phone, footer }: TrainCardProps) {
  const [open, setOpen] = useState(false);
  const reason = 'Finish or dismiss the open release first';
  const actions = (
    <Column gap={2}>
      {(!blocked || open) && <TrainSlices train={train} open={open} onChange={setOpen} />}
      {blocked ? (
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <Button variant="outline" icon="rocket" size="sm" disabled title={reason}>Cut release</Button>
          {reason}
        </div>
      ) : (
        <CutControls projectId={projectId} latest={latest} phone={phone} footer={footer} />
      )}
    </Column>
  );
  const count = train.slices.length;
  const cue = blockedCue(train, blocked, phone);
  return (
    <div className="min-w-0 rounded-lg border border-border bg-card">
      <ItemCard kind="release" expanded={open} onClick={() => setOpen(!open)} actions={actions}
        indicator={<Icon name={blocked ? 'clock' : 'rocket'} className="text-muted-foreground" />}
        title={blocked ? `Ready to release · ${count} more ${count === 1 ? 'slice' : 'slices'}` : 'Ready to release'}
        cue={blocked ? cue : slicesWord(count)}>
        <div className="flex flex-wrap gap-x-2.5 gap-y-1 text-xs text-muted-foreground max-md:text-[13px]">
          {blocked ? <span>Landed after the open release was cut. It rides the next train.</span> : <span className="sr-only"> across</span>}
          {cue === undefined && train.milestones.map((milestone) => <span key={milestone.milestoneId}>{`${milestoneLabel(milestone)} · ${milestone.readyCount}`}</span>)}
        </div>
      </ItemCard>
    </div>
  );
}
