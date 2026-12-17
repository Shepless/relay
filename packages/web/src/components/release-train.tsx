import type { RpcOutput } from '@relay-v3/contract';
import { formatSemver, parseSemver } from '@relay-v3/contract';
import { useState, type ReactNode } from 'react';
import { useTransport } from '../transport/react';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../ui/collapsible';
import { Input } from '../ui/input';
import { Textarea } from '../ui/textarea';
import { Badge } from './relay/Badge';
import { Button } from './relay/Button';
import { Icon } from './relay/Icon';
import { Column } from './relay/Layout';
import { Panel, PanelRow } from './relay/Panel';
import { SegmentedControl } from './relay/SegmentedControl';
import { ChatMarkdown } from './ChatMarkdown';
import { useReleaseAction, type Release } from './release-parts';

/** The next train and the owner's release-notes editor: the two parts of the Releases screen that are not a release's status. */

export type Train = NonNullable<RpcOutput<'release.list'>['train']>;
type Bump = 'patch' | 'minor' | 'major' | 'custom';

export const slicesWord = (count: number): string => `${count} ${count === 1 ? 'slice' : 'slices'}`;
export const milestoneLabel = (milestone: { readonly code: string | null; readonly title: string }): string => milestone.code ?? milestone.title;

/** The tag each bump would give, from the newest shipped version (a project with none starts from v0.0.0). */
function bumpedVersions(latest: string | null): Readonly<Record<Exclude<Bump, 'custom'>, string>> {
  const [major, minor, patch] = (latest === null ? null : parseSemver(latest)) ?? [0, 0, 0];
  return { patch: formatSemver([major, minor, patch + 1]), minor: formatSemver([major, minor + 1, 0]), major: formatSemver([major + 1, 0, 0]) };
}

function MilestoneBadges({ train }: { readonly train: Train }) {
  return <>{train.milestones.map((milestone) => <Badge key={milestone.milestoneId}>{`${milestoneLabel(milestone)} · ${milestone.readyCount}`}</Badge>)}</>;
}

/** What the train carries, grouped by milestone, folded until asked for. */
function TrainSlices({ train }: { readonly train: Train }) {
  return (
    <Collapsible className="flex min-w-0 flex-col gap-2">
      <CollapsibleTrigger className="group caption flex min-h-11 cursor-pointer items-center gap-1 self-start rounded-sm text-muted-foreground hover:text-foreground md:min-h-0">
        <Icon name="chevron-right" size={14} className="transition-transform group-data-[state=open]:rotate-90" />
        {`Show ${slicesWord(train.slices.length)}`}
      </CollapsibleTrigger>
      <CollapsibleContent className="flex min-w-0 flex-col gap-3 text-[13px]">
        {train.milestones.map((milestone) => (
          <div key={milestone.milestoneId} className="min-w-0">
            <h4 className="small mb-1 text-muted-foreground">{`${milestone.code === null ? milestone.title : `${milestone.code} · ${milestone.title}`} — ${milestone.complete ? 'milestone complete' : `${milestone.readyCount} of ${milestone.totalCount} slices`}`}</h4>
            <ul aria-label={`${milestoneLabel(milestone)} slices`} className="flex flex-col gap-1">
              {train.slices.filter((slice) => slice.milestoneId === milestone.milestoneId).map((slice) => (
                <li key={slice.sliceId} className="flex min-w-0 items-center gap-2">
                  <span className="min-w-0 flex-1 truncate">{slice.title}</span>
                  {slice.commitId !== null && <code className="font-mono text-xs text-muted-foreground">{slice.commitId.slice(0, 7)}</code>}
                </li>
              ))}
            </ul>
          </div>
        ))}
      </CollapsibleContent>
    </Collapsible>
  );
}

interface TrainCardProps {
  readonly projectId: string;
  readonly train: Train;
  /** The newest shipped version, which Patch / Minor / Major count up from. */
  readonly latest: string | null;
  /** A release is still open: the next train waits for it, so it only says what is queued. */
  readonly blocked: boolean;
  readonly phone: boolean;
}

/** The slices ready to ship as one release: what they are, the version to give it, and `Cut release`. */
export function TrainCard({ projectId, train, latest, blocked, phone }: TrainCardProps) {
  const socket = useTransport();
  const { busy, error, run } = useReleaseAction();
  const [bump, setBump] = useState<Bump>('minor');
  const [custom, setCustom] = useState('');
  const versions = bumpedVersions(latest);
  const tag = bump === 'custom' ? custom.trim() : versions[bump];
  if (blocked) {
    return (
      <Panel>
        <PanelRow top className="flex-wrap items-center gap-2 text-[13px]">
          <span className="min-w-0 flex-1 text-muted-foreground">
            <strong className="font-medium text-foreground">{`Ready to release · ${train.slices.length} more ${train.slices.length === 1 ? 'slice' : 'slices'}`}</strong> landed after the open release was cut. It rides the next train.
          </span>
          <MilestoneBadges train={train} />
          <Button variant="outline" size={phone ? 'touch' : 'sm'} disabled title="Finish or dismiss the open release first">Cut release</Button>
        </PanelRow>
      </Panel>
    );
  }
  return (
    <Panel title="Ready to release" count={train.slices.length} {...(train.targetBranch === null ? {} : { actions: <Badge variant="outline">{`On ${train.targetBranch}`}</Badge> })}>
      <PanelRow top className="flex-col items-start gap-3">
        <span className="flex flex-wrap items-center gap-1.5 text-[13px] text-muted-foreground">{`${slicesWord(train.slices.length)} across`}<MilestoneBadges train={train} /></span>
        <TrainSlices train={train} />
        <Column gap={2} className="w-full min-w-0">
          <div className="max-w-full overflow-x-auto">
            <SegmentedControl
              aria-label="Version bump"
              size={phone ? 'touch' : 'md'}
              value={bump}
              onValueChange={(next) => setBump(next as Bump)}
              items={[
                { value: 'patch', label: `Patch ${versions.patch}` },
                { value: 'minor', label: `Minor ${versions.minor}` },
                { value: 'major', label: `Major ${versions.major}` },
                { value: 'custom', label: 'Custom' },
              ]}
            />
          </div>
          {bump === 'custom' && <Input aria-label="Custom tag" placeholder={versions.minor} value={custom} onChange={(event) => setCustom(event.target.value)} />}
        </Column>
        {error !== null && <p role="alert" className="small text-destructive">{error}</p>}
      </PanelRow>
      <PanelRow className="flex-wrap">
        <span className="min-w-0 flex-1 text-xs text-muted-foreground">Relay writes release notes and verifies in a clean worktree, then waits for your approval before publishing.</span>
        <Button variant="primary" icon="rocket" size={phone ? 'touch' : 'md'} disabled={busy || tag === ''} onClick={() => void run(() => socket.call('release.cut', { title: tag }, projectId))}>Cut release</Button>
      </PanelRow>
    </Panel>
  );
}

const sourceNote = (release: Release): string => {
  if (release.notesSource === 'owner') return 'edited by you';
  if (release.notesSource === 'deterministic') return "Relay's own summary";
  return release.notesModel == null ? 'drafted by Relay' : `drafted by ${release.notesModel}`;
};

/** Notes stay the owner's to change while the release is safe to refresh (not running, released, or at git/push). */
const notesEditable = (release: Release): boolean =>
  (release.state === 'pending' || release.state === 'awaiting_gate' || release.state === 'held')
  && release.publishPhase !== 'git'
  && release.publishPhase !== 'push';

/** Keep the editor mounted while folded so the draft survives. */
export function NotesDisclosure({ children }: { readonly children: ReactNode }) {
  return (
    <details className="group/notes min-w-0 w-full">
      <summary className="flex min-h-11 cursor-pointer list-none items-center gap-1 rounded-sm text-[13px] font-medium hover:text-primary focus-visible:outline-primary md:min-h-7 [&::-webkit-details-marker]:hidden">
        <Icon name="chevron-right" size={14} className="text-muted-foreground group-open/notes:rotate-90" />
        <span className="group-open/notes:hidden">Release notes</span>
        <span className="hidden group-open/notes:inline">Hide notes</span>
      </summary>
      <div className="pt-2">{children}</div>
    </details>
  );
}

/** The release notes as `Preview | Edit`; saving keeps the owner's text over what later steps write. */
export function ReleaseNotesEditor({ projectId, release }: { readonly projectId: string; readonly release: Release }) {
  const socket = useTransport();
  const { busy, error, run } = useReleaseAction();
  const [mode, setMode] = useState<'preview' | 'edit'>('preview');
  const [draft, setDraft] = useState(release.notes);
  const editable = notesEditable(release);
  const showing = editable ? mode : 'preview';
  return (
    <div className="flex w-full min-w-0 flex-col gap-2">
      <NotesDisclosure>
        <div className="flex min-w-0 flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="label">Release notes <small className="text-muted-foreground">{`· ${sourceNote(release)}${editable ? ' · editable until you publish' : ''}`}</small></span>
            <span className="flex-1" />
            {editable && (
              <SegmentedControl
                aria-label="Notes mode"
                size="sm"
                value={mode}
                onValueChange={(next) => {
                  const nextMode = next as 'preview' | 'edit';
                  if (nextMode === 'edit') setDraft(release.notes);
                  setMode(nextMode);
                }}
                items={[{ value: 'preview', label: 'Preview' }, { value: 'edit', label: 'Edit' }]}
              />
            )}
          </div>
          {showing === 'preview'
            ? <div className="min-w-0 rounded-md border border-border px-3 py-2 text-[13px]">{release.notes.trim() === '' ? <span className="text-muted-foreground">No notes yet.</span> : <ChatMarkdown text={release.notes} streaming={false} renderCard={() => null} />}</div>
            : (
              <>
                <Textarea aria-label="Release notes markdown" rows={10} className="font-mono" value={draft} onChange={(event) => setDraft(event.target.value)} />
                <div className="flex gap-1.5">
                  <Button size="sm" variant="primary" disabled={busy || draft === release.notes} onClick={() => void run(() => socket.call('release.editNotes', { releaseId: release.releaseId, notes: draft }, projectId))}>Save notes</Button>
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => { setDraft(release.notes); setMode('preview'); }}>Discard</Button>
                </div>
              </>
            )}
        </div>
      </NotesDisclosure>
      {/* The save can fail after the owner folds the editor. */}
      {error !== null && <p role="alert" className="small text-destructive">{error}</p>}
    </div>
  );
}
