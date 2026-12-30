// Project settings → Pipeline: the project's whole delivery path, top to bottom in five numbered stages — Code & PRs,
// Builds & Releases, Preview, Agent Tools and Issues & Docs. Stages 1–2 share one `release.settings` read; each stage owns its other data.
import type { RpcOutput } from '@relay-v3/contract';
import { useTransport } from '../transport/react';
import { ConnectionStatus } from './McpCard';
import { PipelineStage, StageRow, StageSettingRow } from './PipelineStage';
import { PipelineIssuesStage, PrAlertsRow, useGithubSettings, type GithubSettingsState } from './PipelineIssuesStage';
import { PipelinePreviewStage } from './PipelinePreviewStage';
import { PipelinePublishStage } from './PipelinePublishStage';
import { ProjectMcpPanel } from './ProjectMcpPanel';
import { Button } from './relay/Button';
import { Callout, Skeleton } from './relay/Extras';
import { ChoiceCards } from './relay/ChoiceCards';
import { Input, Switch } from './relay/Form';
import { EmptyState } from './relay/Panel';
import { SegmentedControl } from './relay/SegmentedControl';
import { ghHint, useHostTools } from './host-tools';
import { filled, useDraft, useRemote } from './SettingsPanel';
import { ErrorNote } from './relay/ErrorNote';

type Answer = RpcOutput<'release.settings'>;
type Settings = Answer['settings'];
type Mode = NonNullable<Settings['deliveryMode']>;
type Github = NonNullable<Answer['status']>['github'];
type Save = (changes: Settings) => void;

const DEFAULT_BRANCH = 'main';

/** A project's delivery, release, preview and agent-tool setup; each choice saves at once or through its own Save. */
export function ProjectPipelinePanel({ projectId }: { readonly projectId: string }) {
  const socket = useTransport();
  const read = () => socket.call('release.settings', { op: 'get' }, projectId);
  const remote = useRemote(read);
  const set: Save = (changes) => void remote.run(() => socket.call('release.settings', { op: 'set', changes }, projectId));
  const github = useGithubSettings(projectId);
  const answer = remote.value;
  const target = answer?.settings.targetBranch ?? DEFAULT_BRANCH;
  return (
    <>
      <PipelineStage step={1} title="Code & PRs" sub="Where finished slices land.">
        {answer === null ? <ReadingRow error={remote.error} onRetry={() => void remote.run(read, 'Could not read')} /> : (
          <CodeAndPrs answer={answer} target={target} busy={remote.busy} set={set} alerts={github} />
        )}
        {answer !== null && remote.failed !== null && <StageRow><ErrorNote {...remote.failed} /></StageRow>}
      </PipelineStage>
      <PipelinePublishStage projectId={projectId} target={target} policy={answer?.settings.releasePolicy ?? 'manual'} ready={answer !== null} busy={remote.busy} set={set} />
      <PipelinePreviewStage projectId={projectId} />
      <ProjectMcpPanel projectId={projectId} />
      <PipelineIssuesStage state={github} repo={answer?.status?.github.repo} />
    </>
  );
}

/** The release settings before they are read: a skeleton, or why they could not be and a way to retry. */
function ReadingRow({ error, onRetry }: { readonly error: string | null; readonly onRetry: () => void }) {
  if (error === null) return <StageRow><Skeleton className="h-24 w-full" /></StageRow>;
  return (
    <EmptyState
      size="panel"
      tone="error"
      icon="circle-alert"
      description={error}
      action={<Button size="sm" icon="rotate-cw" onClick={onRetry}>Try again</Button>}
    />
  );
}

function CodeAndPrs({ answer: { settings, status }, target, busy, set, alerts }: { readonly answer: Answer; readonly target: string; readonly busy: boolean; readonly set: Save; readonly alerts: GithubSettingsState }) {
  return (
    <>
      <TargetBranch saved={target} busy={busy} set={set} />
      {status !== undefined && !status.checkoutMatchesTarget && (
        // a block wrapper so the Callout fills the width and a long branch name wraps instead of clipping
        <div className="py-3">
          <Callout tone="attention" icon="triangle-alert" title="Checkout is not on the target branch" description={<span className="break-words">{`HEAD is ${status.checkoutBranch ?? 'detached'}, but work lands on ${target}.`}</span>} />
        </div>
      )}
      <DeliveryMode settings={settings} target={target} github={status?.github} busy={busy} set={set} />
      <AutoPush settings={settings} target={target} busy={busy} set={set} />
      <PrAlertsRow state={alerts} connected={status?.github.connected ?? false} />
    </>
  );
}

function TargetBranch({ saved, busy, set }: { readonly saved: string; readonly busy: boolean; readonly set: Save }) {
  const [branch, setBranch] = useDraft(saved);
  return (
    <StageSettingRow
      label="Target branch"
      description="Slices branch from and land on this branch."
      control={(
        <>
          <Input code icon="git-branch" aria-label="Target branch" className="min-w-0 flex-1 md:w-44 md:flex-none" value={branch} onChange={(event) => setBranch(event.target.value)} />
          <Button size="sm" variant="primary" disabled={busy || !filled(branch) || branch.trim() === saved} onClick={() => set({ targetBranch: branch.trim() })}>Save</Button>
        </>
      )}
    />
  );
}

function DeliveryMode({ settings, target, github, busy, set }: { readonly settings: Settings; readonly target: string; readonly github: Github | undefined; readonly busy: boolean; readonly set: Save }) {
  // no status at all (no repository or target yet) reads as gh not connected
  const { gh } = useHostTools();
  const hint = ghHint(gh);
  const prReady = (github?.connected ?? false) && hint === undefined;
  const mode = settings.deliveryMode ?? 'direct';
  return (
    <>
      <div className="-mx-4">
        <ChoiceCards<Mode>
          label="Delivery mode"
          value={mode}
          disabled={busy}
          onChoose={(deliveryMode) => set({ deliveryMode })}
          options={[
            { value: 'direct', label: `Direct to ${target}`, description: `Completed slices merge straight onto ${target} through Relay’s merge queue.` },
            {
              value: 'pull_request', label: 'Pull request', disabled: !prReady, badge: <GithubStatus github={github} gh={gh} />,
              // with a host hint, the hint says what to do and the description keeps saying what the option is
              description: prReady || hint !== undefined ? 'One GitHub pull request per slice.' : 'Sign in to gh on the host to use pull requests.',
              hint,
            },
            { value: 'milestone_branch', label: 'Milestone branch', description: 'Slices collect on a milestone branch that lands once, when the milestone is done.' },
          ]}
        />
      </div>
      {mode === 'pull_request' && (
        <StageSettingRow
          label="Pull request merge"
          description="Auto-merge turns on GitHub auto-merge once reviews approve."
          control={<SegmentedControl size="sm" aria-label="Pull request merge" value={settings.prMergeMode ?? 'manual'} items={[{ value: 'manual', label: 'Manual', disabled: busy }, { value: 'auto', label: 'Auto-merge', disabled: busy }]} onValueChange={(next) => (next === 'manual' || next === 'auto') && set({ prMergeMode: next })} />}
        />
      )}
      {mode === 'milestone_branch' && (
        <StageSettingRow
          label="Milestone branch lands"
          description={`How the finished milestone reaches ${target}.`}
          control={<SegmentedControl size="sm" aria-label="Milestone branch lands" value={settings.milestoneMergeMode ?? 'direct'} items={[{ value: 'direct', label: 'Direct', disabled: busy }, { value: 'pull_request', label: 'Combined PR', disabled: busy || !prReady }]} onValueChange={(next) => (next === 'direct' || next === 'pull_request') && set({ milestoneMergeMode: next })} />}
        />
      )}
    </>
  );
}

function AutoPush({ settings, target, busy, set }: { readonly settings: Settings; readonly target: string; readonly busy: boolean; readonly set: Save }) {
  const on = settings.autoPush ?? true;
  return (
    <StageSettingRow
      label="Auto-push to remote"
      description={autoPushNote(settings, target, on)}
      control={<Switch aria-label="Auto-push to remote" checked={on} disabled={busy} onCheckedChange={(autoPush) => set({ autoPush })} />}
    />
  );
}

/** What the Auto-push switch does under the project's delivery mode, and how its milestone branches land. */
function autoPushNote({ deliveryMode: mode = 'direct', milestoneMergeMode }: Settings, target: string, on: boolean): string {
  if (mode === 'pull_request') {
    return on ? 'Work merged locally is pushed to origin. Pull requests push their own branches either way.'
      : 'Off: GitHub pull requests still push their own branches.';
  }
  if (mode === 'milestone_branch' && milestoneMergeMode === 'pull_request') {
    return on ? `Pushes the milestone branch after each slice to origin, if the project has one. ${target} changes on GitHub, when the combined pull request merges.`
      : 'Off: merged work stays on this computer until the combined pull request is opened.';
  }
  if (!on) return 'Off: merged work stays on this computer until you push it.';
  const branches = mode === 'milestone_branch' ? `the milestone branch after each slice, and ${target} when the milestone lands` : `${target} after each merge`;
  return `Pushes ${branches} to origin, if the project has one. A failed push never undoes a merge.`;
}

/** The live `gh` sign-in that the pull-request choices depend on; the host's own `gh` check wins while it is not ready. */
function GithubStatus({ github, gh }: { readonly github: Github | undefined; readonly gh: ReturnType<typeof useHostTools>['gh'] }) {
  if (gh?.state === 'missing') return <ConnectionStatus tone="needs_user" label="gh not installed" />;
  if (gh?.state === 'needs_auth') return <ConnectionStatus tone="needs_user" label="gh not signed in" />;
  if (github?.connected) return <ConnectionStatus tone="completed" label="Connected" suffix={github.repo} />;
  return <ConnectionStatus tone="needs_user" label={github?.reason ?? 'gh not connected'} />;
}
