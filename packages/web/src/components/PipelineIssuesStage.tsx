// The GitHub-backed settings of `external.items`: the pull-request alerts switch (Delivery) and the Work source rows (General → Work).
// Switches and choices save at once and the answer becomes what is shown; the issue filters are typed fields saved from the tab's Save bar.
import type { RpcInput, RpcOutput } from '@relay-v3/contract';
import { useTransport } from '../transport/react';
import { Skeleton } from './relay/Extras';
import { SegmentedControl } from './relay/SegmentedControl';
import { Input, Switch } from './relay/Form';
import { ErrorNote } from './relay/ErrorNote';
import { ghHint, useHostTools } from './host-tools';
import { useDraft, useRemote } from './SettingsPanel';
import { SettingRow } from './settings/SettingRow';
import { useReportSection, type ReportSection } from './settings/useSaveSections';

type Items = RpcOutput<'external.items'>;
type GithubSettings = Extract<Items, { op: 'settings' }>['settings'];
type Change = Omit<Extract<RpcInput<'external.items'>, { op: 'settings_set' }>, 'op'>;

/** The project's saved GitHub settings, read once and replaced by each save's answer. */
export function useGithubSettings(projectId: string) {
  const socket = useTransport();
  const send = (input: RpcInput<'external.items'>) => socket.call('external.items', input, projectId).then((answer) => {
    if (answer.op !== 'settings') throw new Error('Unexpected answer');
    return answer.settings;
  });
  const remote = useRemote(() => send({ op: 'settings_get' }));
  return { remote, save: (change: Change) => remote.run(() => send({ op: 'settings_set', ...change })) };
}
export type GithubSettingsState = ReturnType<typeof useGithubSettings>;

/** Stage 1's switch: whether open pull requests raise alerts in the Inbox (off also stops the host watching them). */
export function PrAlertsRow({ state, connected }: { readonly state: GithubSettingsState; readonly connected: boolean }) {
  const { remote, save } = state;
  const on = remote.value?.githubPrAlerts ?? true;
  return (
    <SettingRow
      label="Pull request alerts"
      hint={connected ? 'Failed checks, requested changes and new comments on your pull requests, and on ones you own, show in the Inbox. Off stops watching both.' : 'Connect GitHub to get alerts on your pull requests.'}
    >
      <Switch aria-label="Pull request alerts" checked={on && connected} disabled={!connected || remote.value === null || remote.busy} onCheckedChange={(githubPrAlerts) => void save({ githubPrAlerts })} />
    </SettingRow>
  );
}

/** General → Work: where the project's backlog comes from (saved at once), and for GitHub Issues the label and milestone filters (Save bar). */
export function WorkSourceRows({ state, repo, report }: { readonly state: GithubSettingsState; readonly repo: string | null | undefined; readonly report: ReportSection }) {
  const { remote, save } = state;
  const { gh } = useHostTools();
  const hint = ghHint(gh, 'import issues');
  const settings = remote.value;
  if (settings === null) {
    return remote.failed === null ? <Skeleton className="my-2.5 h-9 w-full" /> : <ErrorNote {...remote.failed} />;
  }
  const githubOff = repo == null || hint !== undefined;
  return (
    <>
      <SettingRow label="Work source" hint={settings.workSource === 'github' ? `Importing issues from ${repo ?? 'GitHub'}` : githubOff ? (repo == null ? 'Connect a GitHub repository to import its issues' : hint) : 'Where new work comes from'}>
        <SegmentedControl size="sm" aria-label="Work source" value={settings.workSource} items={[
          { value: 'local', label: 'Relay', disabled: remote.busy },
          { value: 'github', label: 'GitHub Issues', disabled: remote.busy || githubOff },
        ]} onValueChange={(next) => (next === 'local' || next === 'github') && void save({ workSource: next })} />
      </SettingRow>
      {settings.workSource === 'github' && <IssueFilters settings={settings} save={save} report={report} />}
      {remote.failed !== null && <ErrorNote {...remote.failed} />}
    </>
  );
}

function IssueFilters({ settings, save, report }: { readonly settings: GithubSettings; readonly save: GithubSettingsState['save']; readonly report: ReportSection }) {
  const [label, setLabel] = useDraft(settings.githubIssueFilter.label ?? '');
  const [milestone, setMilestone] = useDraft(settings.githubIssueFilter.milestone ?? '');
  const dirty = label.trim() !== (settings.githubIssueFilter.label ?? '') || milestone.trim() !== (settings.githubIssueFilter.milestone ?? '');
  const apply = async () => {
    const { state, mine, text } = settings.githubIssueFilter;
    // empty boxes drop their part of the saved search; the other parts are kept as they were
    const ok = await save({ githubIssueFilter: { ...(state === undefined ? {} : { state }), ...(mine === undefined ? {} : { mine }), ...(text === undefined ? {} : { text }), ...(label.trim() === '' ? {} : { label: label.trim() }), ...(milestone.trim() === '' ? {} : { milestone: milestone.trim() }) } });
    return ok ? null : 'The issue filters were not saved.';
  };
  useReportSection(report, 'Issue filters', dirty, false, apply, () => { setLabel(settings.githubIssueFilter.label ?? ''); setMilestone(settings.githubIssueFilter.milestone ?? ''); });
  return (
    <SettingRow label="Issue filters" hint="Leave empty to list all open issues">
      <Input aria-label="Label filter" placeholder="Label" className="min-w-0 flex-1 md:w-32 md:flex-none" value={label} onChange={(event) => setLabel(event.target.value)} />
      <Input aria-label="Milestone filter" placeholder="Milestone" className="min-w-0 flex-1 md:w-32 md:flex-none" value={milestone} onChange={(event) => setMilestone(event.target.value)} />
    </SettingRow>
  );
}
