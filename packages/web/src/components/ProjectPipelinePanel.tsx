// Project settings → Delivery: where finished work lands (Code), how it ships (Releases) and how it is tried (Preview), then
// the project's agent tools and issue source. Switches and pickers save at once; typed fields share one Save bar.
import type { RpcOutput } from '@relay-v3/contract';
import { useState } from 'react';
import { useTransport } from '../transport/react';
import { ConnectionStatus } from './McpCard';
import { PipelineIssuesStage, PrAlertsRow, useGithubSettings } from './PipelineIssuesStage';
import { PipelinePreviewStage } from './PipelinePreviewStage';
import { PipelinePublishStage } from './PipelinePublishStage';
import { ProjectMcpPanel } from './ProjectMcpPanel';
import { Button } from './relay/Button';
import { Callout, Skeleton } from './relay/Extras';
import { Input, Switch } from './relay/Form';
import { EmptyState } from './relay/Panel';
import { SegmentedControl } from './relay/SegmentedControl';
import { ghHint, useHostTools } from './host-tools';
import { filled, useDraft, useRemote } from './SettingsPanel';
import { ErrorNote } from './relay/ErrorNote';
import { SaveBar } from './settings/SaveBar';
import { SettingGroup } from './settings/SettingGroup';
import { SettingRow } from './settings/SettingRow';
import { useReportSection, useSaveSections, type ReportSection } from './settings/useSaveSections';

type Answer = RpcOutput<'release.settings'>;
type Settings = Answer['settings'];
type Mode = NonNullable<Settings['deliveryMode']>;
type Github = NonNullable<Answer['status']>['github'];
/** Sends settings changes; resolves to whether the host took them. */
type Save = (changes: Settings) => Promise<boolean>;

const DEFAULT_BRANCH = 'main';

/** A project's delivery, release, preview and agent-tool setup; switches and pickers save at once, typed fields through the one Save bar. */
export function ProjectPipelinePanel({ projectId }: { readonly projectId: string }) {
  const socket = useTransport();
  const read = () => socket.call('release.settings', { op: 'get' }, projectId);
  const remote = useRemote(read);
  const [saved, setSaved] = useState(false);
  const set: Save = async (changes) => {
    setSaved(false);
    const ok = await remote.run(() => socket.call('release.settings', { op: 'set', changes }, projectId));
    setSaved(ok);
    return ok;
  };
  const github = useGithubSettings(projectId);
  const bar = useSaveSections();
  const answer = remote.value;
  const target = answer?.settings.targetBranch ?? DEFAULT_BRANCH;
  return (
    <>
      <SettingGroup title="Code" actions={saved ? <span role="status" className="text-xs text-muted-foreground">Saved</span> : null}>
        {answer === null ? <ReadingRow error={remote.error} onRetry={() => void remote.run(read, 'Could not read')} /> : (
          <CodeAndPrs answer={answer} target={target} busy={remote.busy} set={set} alerts={github} report={bar.report} />
        )}
        {answer !== null && remote.failed !== null && <ErrorNote {...remote.failed} />}
      </SettingGroup>
      <PipelinePublishStage projectId={projectId} target={target} policy={answer?.settings.releasePolicy ?? 'manual'} ready={answer !== null} busy={remote.busy} set={set} report={bar.report} />
      <PipelinePreviewStage projectId={projectId} report={bar.report} />
      <ProjectMcpPanel projectId={projectId} />
      <PipelineIssuesStage state={github} repo={answer?.status?.github.repo} />
      <SaveBar sections={bar.sections} invalid={bar.invalid} saving={bar.saving} error={bar.error} onSave={bar.save} onDiscard={bar.discard} />
    </>
  );
}

/** The release settings before they are read: a skeleton, or why they could not be and a way to retry. */
function ReadingRow({ error, onRetry }: { readonly error: string | null; readonly onRetry: () => void }) {
  if (error === null) return <Skeleton className="my-2.5 h-24 w-full" />;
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

function CodeAndPrs({ answer: { settings, status }, target, busy, set, alerts, report }: { readonly answer: Answer; readonly target: string; readonly busy: boolean; readonly set: Save; readonly alerts: ReturnType<typeof useGithubSettings>; readonly report: ReportSection }) {
  const { gh } = useHostTools();
  const github = status?.github;
  return (
    <>
      <TargetBranch saved={target} set={set} report={report} />
      {status !== undefined && !status.checkoutMatchesTarget && (
        // a block wrapper so the Callout fills the width and a long branch name wraps instead of clipping
        <div className="border-t border-edge py-3">
          <Callout tone="attention" icon="triangle-alert" title="Checkout is not on the target branch" description={<span className="break-words">{`HEAD is ${status.checkoutBranch ?? 'detached'}, but work lands on ${target}.`}</span>} />
        </div>
      )}
      <DeliveryMode settings={settings} target={target} github={github} busy={busy} set={set} />
      <AutoPush settings={settings} busy={busy} set={set} />
      <div className="border-t border-edge"><PrAlertsRow state={alerts} connected={github?.connected ?? false} /></div>
      <SettingRow label="GitHub"><GithubStatus github={github} gh={gh} /></SettingRow>
    </>
  );
}

function TargetBranch({ saved, set, report }: { readonly saved: string; readonly set: Save; readonly report: ReportSection }) {
  const [branch, setBranch] = useDraft(saved);
  const trimmed = branch.trim();
  useReportSection(report, 'Code', trimmed !== saved, !filled(branch),
    async () => ((await set({ targetBranch: trimmed })) ? null : 'The target branch was not saved.'),
    () => setBranch(saved));
  return (
    <SettingRow label="Target branch" hint="Slices branch from and land here">
      <Input code icon="git-branch" aria-label="Target branch" className="min-w-0 flex-1 md:w-44 md:flex-none" value={branch} onChange={(event) => setBranch(event.target.value)} />
    </SettingRow>
  );
}

const MODE_HINT: Readonly<Record<Mode, string>> = {
  direct: 'Finished slices merge straight onto the target',
  pull_request: 'One GitHub pull request per slice',
  milestone_branch: 'Slices collect on one branch that lands with the milestone',
};

function DeliveryMode({ settings, target, github, busy, set }: { readonly settings: Settings; readonly target: string; readonly github: Github | undefined; readonly busy: boolean; readonly set: Save }) {
  // no status at all (no repository or target yet) reads as gh not connected
  const { gh } = useHostTools();
  const hint = ghHint(gh);
  const prReady = (github?.connected ?? false) && hint === undefined;
  const mode = settings.deliveryMode ?? 'direct';
  return (
    <>
      <MergeMethod mode={mode} prReady={prReady} hint={hint} busy={busy} set={set} />
      {mode === 'pull_request' && <PullRequestMerge mode={settings.prMergeMode ?? 'manual'} busy={busy} set={set} />}
      {mode === 'milestone_branch' && <MilestoneLands mode={settings.milestoneMergeMode ?? 'direct'} target={target} prReady={prReady} busy={busy} set={set} />}
    </>
  );
}

function MergeMethod({ mode, prReady, hint, busy, set }: { readonly mode: Mode; readonly prReady: boolean; readonly hint: string | undefined; readonly busy: boolean; readonly set: Save }) {
  return (
    <SettingRow label="Merge method" hint={prReady || mode === 'pull_request' ? MODE_HINT[mode] : (hint ?? 'Sign in to gh on the host to use pull requests')}>
      <SegmentedControl size="sm" aria-label="Merge method" value={mode} items={[
        { value: 'direct', label: 'Direct', disabled: busy },
        { value: 'pull_request', label: 'Pull request', disabled: busy || !prReady },
        { value: 'milestone_branch', label: 'Milestone', disabled: busy },
      ]} onValueChange={(next) => (next === 'direct' || next === 'pull_request' || next === 'milestone_branch') && void set({ deliveryMode: next })} />
    </SettingRow>
  );
}

function PullRequestMerge({ mode, busy, set }: { readonly mode: 'manual' | 'auto'; readonly busy: boolean; readonly set: Save }) {
  return (
    <SettingRow label="Pull request merge" hint="Auto-merge waits for approval">
      <SegmentedControl size="sm" aria-label="Pull request merge" value={mode} items={[{ value: 'manual', label: 'Manual', disabled: busy }, { value: 'auto', label: 'Auto-merge', disabled: busy }]} onValueChange={(next) => (next === 'manual' || next === 'auto') && void set({ prMergeMode: next })} />
    </SettingRow>
  );
}

function MilestoneLands({ mode, target, prReady, busy, set }: { readonly mode: 'direct' | 'pull_request'; readonly target: string; readonly prReady: boolean; readonly busy: boolean; readonly set: Save }) {
  return (
    <SettingRow label="Milestone branch lands" hint={`How the finished milestone reaches ${target}`}>
      <SegmentedControl size="sm" aria-label="Milestone branch lands" value={mode} items={[{ value: 'direct', label: 'Direct', disabled: busy }, { value: 'pull_request', label: 'Combined PR', disabled: busy || !prReady }]} onValueChange={(next) => (next === 'direct' || next === 'pull_request') && void set({ milestoneMergeMode: next })} />
    </SettingRow>
  );
}

function AutoPush({ settings, busy, set }: { readonly settings: Settings; readonly busy: boolean; readonly set: Save }) {
  const on = settings.autoPush ?? true;
  return (
    <SettingRow label="Auto-push" hint={on ? 'Pushes merged work to origin' : 'Merged work stays on this computer'}>
      <Switch aria-label="Auto-push to remote" checked={on} disabled={busy} onCheckedChange={(autoPush) => void set({ autoPush })} />
    </SettingRow>
  );
}

/** The live `gh` sign-in that the pull-request choices depend on; the host's own `gh` check wins while it is not ready. */
function GithubStatus({ github, gh }: { readonly github: Github | undefined; readonly gh: ReturnType<typeof useHostTools>['gh'] }) {
  if (gh?.state === 'missing') return <ConnectionStatus tone="needs_user" label="gh not installed" />;
  if (gh?.state === 'needs_auth') return <ConnectionStatus tone="needs_user" label="gh not signed in" />;
  if (github?.connected) return <ConnectionStatus tone="completed" label="Connected" suffix={github.repo} />;
  return <ConnectionStatus tone="needs_user" label={github?.reason ?? 'gh not connected'} />;
}
