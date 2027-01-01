// The GitHub-backed settings of `external.items`: the pull-request alerts switch (Delivery) and the Work source rows (General → Work).
// Switches and choices save at once and the answer becomes what is shown; the issue filters are typed fields saved from the tab's Save bar.
import { githubWebhookNotice, type RpcInput, type RpcOutput } from '@relay-v3/contract';
import { useEffect, useState, type ReactNode } from 'react';
import { openSettings } from '../layouts/nav';
import { useTransport } from '../transport/react';
import { ConfirmModal } from '../ui/modal';
import { ConnectionStatus } from './McpCard';
import { Button } from './relay/Button';
import { Icon } from './relay/Icon';
import { Skeleton, TextLink } from './relay/Extras';
import { SegmentedControl } from './relay/SegmentedControl';
import { Input, Switch } from './relay/Form';
import { OwnerSurface } from './relay/OwnerSurface';
import { ghHint, useHostTools } from './host-tools';
import { useDraft, useRemote } from './SettingsPanel';
import { SettingRow } from './settings/SettingRow';
import { saveNotice } from './settings/SaveBar';
import { useReportSection, type ReportSection } from './settings/useSaveSections';

type Items = RpcOutput<'external.items'>;
type GithubSettings = Extract<Items, { op: 'settings' }>['settings'];
type Change = Omit<Extract<RpcInput<'external.items'>, { op: 'settings_set' }>, 'op'>;

/** The project's saved GitHub settings, read once and replaced by each save's answer. */
export function useGithubSettings(projectId: string) {
  const socket = useTransport();
  const send = (input: RpcInput<'external.items'>) => socket.call('external.items', input, projectId).then((answer) => {
    if (answer.op !== 'settings') throw new Error(answer.op === 'fault' ? answer.fault.message : 'The work source could not be read.');
    return answer.settings;
  });
  const read = () => send({ op: 'settings_get' });
  const remote = useRemote(read);
  return { projectId, remote, retry: () => remote.run(read, 'Could not read'), save: (change: Change) => remote.run(() => send({ op: 'settings_set', ...change })) };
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

type Webhook = Extract<Items, { op: 'webhook' }>['webhook'];
type WebhookOp = Extract<RpcInput<'external.items'>, { op: 'webhook_get' | 'webhook_register' | 'webhook_remove' }>;

/** How many times, and how far apart, a still-pending webhook is read again before the row stops asking. */
const WAIT_READS = 5;
const WAIT_MS = 3000;

/** The project's webhook status; `ask` sends one webhook op and shows its answer. A pending or just-registered hook is read again a few times. */
function useWebhook(projectId: string) {
  const socket = useTransport();
  const send = (input: WebhookOp) => socket.call('external.items', input, projectId).then((answer) => {
    if (answer.op !== 'webhook') throw new Error('Unexpected answer');
    return answer.webhook;
  });
  const remote = useRemote<Webhook>(() => send({ op: 'webhook_get' }));
  const [reads, setReads] = useState(0);
  const state = remote.value?.state;
  // a stored problem keeps the hook 'registered' or 'pending', so only a problem-free one is still waiting on GitHub
  const pending = (state === 'pending' || state === 'registered') && remote.value?.problem === null;
  const { run, busy } = remote;
  // a read still in flight counts as waiting; once the bounded reads are spent the row shows its warning and actions
  const waiting = pending && (reads < WAIT_READS || busy);
  useEffect(() => {
    if (!pending || busy || reads >= WAIT_READS) return undefined;
    const timer = setTimeout(() => { setReads((n) => n + 1); void run(() => send({ op: 'webhook_get', refresh: true }), 'Could not read'); }, WAIT_MS);
    return () => clearTimeout(timer);
  }, [pending, busy, reads, run]);
  const ask = (input: WebhookOp, failure: string) => { setReads(0); return remote.run(() => send(input), failure); };
  return { remote, waiting, ask };
}

type Ask = ReturnType<typeof useWebhook>['ask'];

/** The recovery actions for a webhook that is not working: the one place to fix it, or Check again beside Re-register. */
function WarningActions({ hook, busy, ask }: { readonly hook: Webhook; readonly busy: boolean; readonly ask: Ask }) {
  if (hook.state === 'no_public_url') return <TextLink arrow onClick={() => openSettings('server', 'access')}>Server &amp; Updates · Access</TextLink>;
  const register = (label: string, variant: 'outline' | 'ghost') => (
    <Button size="sm" variant={variant} icon="rotate-cw" disabled={busy} onClick={() => void ask({ op: 'webhook_register' }, 'Could not register')}>{label}</Button>
  );
  if (hook.problem === 'no_admin') return register('Try again', 'outline');
  return (
    <>
      <Button size="sm" icon="rotate-cw" disabled={busy} onClick={() => void ask({ op: 'webhook_get', refresh: true }, 'Could not check')}>Check again</Button>
      {register(hook.state === 'removed' ? 'Register' : 'Re-register', 'ghost')}
    </>
  );
}

/** Delivery, under the alerts switch: whether GitHub tells Relay at once (instant) or Relay checks every few minutes. Hidden while alerts are off. */
export function InstantAlertsRow({ projectId, enabled }: { readonly projectId: string; readonly enabled: boolean }) {
  if (!enabled) return null;
  return <InstantAlerts projectId={projectId} />;
}

function InstantAlerts({ projectId }: { readonly projectId: string }) {
  const { remote, waiting, ask } = useWebhook(projectId);
  const [removing, setRemoving] = useState(false);
  const hook = remote.value;
  if (hook === null) {
    return remote.failed === null ? <Skeleton className="my-2.5 h-9 w-full" /> : <OwnerSurface variant="inline" {...remote.failed} />;
  }
  if (hook.state === 'off') return null;
  const busy = remote.busy;
  const repo = hook.repo ?? 'this repository';
  const shared = hook.sharedProjects > 1 ? ` Shared with ${hook.sharedProjects} projects.` : '';
  const notice = githubWebhookNotice(hook);
  let hint: ReactNode = `GitHub tells Relay the moment something changes on ${repo}.${shared}`;
  let controls: ReactNode;
  if (hook.state === 'verified') {
    controls = (
      <>
        <ConnectionStatus tone="completed" label="Instant alerts active" />
        <Button size="sm" variant="ghost" icon="rotate-cw" disabled={busy} onClick={() => void ask({ op: 'webhook_register' }, 'Could not register')}>Re-register</Button>
        <Button size="sm" variant="ghost" icon="trash-2" disabled={busy} onClick={() => setRemoving(true)}>Remove</Button>
      </>
    );
  } else if (waiting) {
    hint = `Waiting for GitHub's test message on ${repo}…`;
    controls = <span role="status" aria-live="polite" className="inline-flex items-center gap-1 text-xs text-muted-foreground"><Icon name="loader-circle" size={14} />Checking…</span>;
  } else {
    hint = (
      <span className="flex items-start gap-1.5 text-warning">
        <Icon name="circle-alert" size={14} className="mt-0.5 shrink-0" />
        <span>{notice === null ? 'Instant alerts are not on.' : `${notice.title}. ${notice.description}`}</span>
      </span>
    );
    controls = <WarningActions hook={hook} busy={busy} ask={ask} />;
  }
  return (
    <>
      <SettingRow label="Instant alerts" hint={hint}>{controls}</SettingRow>
      {remote.failed !== null && <OwnerSurface variant="inline" {...remote.failed} />}
      <ConfirmModal
        open={removing}
        title={`Remove the webhook from ${repo}?`}
        message={hook.sharedProjects > 1 ? `It is shared with ${hook.sharedProjects} projects. All of them go back to background checks, a few minutes slower. Re-register brings it back.` : 'Alerts go back to background checks, a few minutes slower. Re-register brings it back.'}
        action="Remove"
        onCancel={() => setRemoving(false)}
        onConfirm={() => { setRemoving(false); void ask({ op: 'webhook_remove' }, 'Could not remove'); }}
      />
    </>
  );
}

/** An unavailable saved integration rejects settings_get. The binding still names it. */
export function WorkSourceFailure({ state }: { readonly state: GithubSettingsState }) {
  const socket = useTransport();
  const binding = useRemote(async () => (await socket.call('integrations.bindings', { op: 'get' }, state.projectId)).work);
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      {binding.value?.problem
        ? <p role="alert" className="small wrap-anywhere text-warning">{binding.value.problem}</p>
        : state.remote.failed && <OwnerSurface variant="inline" {...state.remote.failed} />}
      <Button size="sm" disabled={state.remote.busy} onClick={() => void state.retry()}>Try again</Button>
    </div>
  );
}

function useIssueImportProblem(repo: string | null | undefined) {
  const hint = ghHint(useHostTools().gh, 'import issues');
  if (hint !== undefined) return hint;
  if (repo === undefined) return 'GitHub connection status is unavailable.';
  if (repo === null) return 'Connect a GitHub repository to import its issues.';
  return undefined;
}

/** General → Work: where the project's backlog comes from (saved at once), and for GitHub Issues the label and milestone filters (Save bar). */
export function WorkSourceRows({ state, repo, report }: { readonly state: GithubSettingsState; readonly repo: string | null | undefined; readonly report: ReportSection }) {
  const { remote, save } = state;
  const unavailable = useIssueImportProblem(repo);
  const settings = remote.value;
  if (settings === null && remote.failed === null) return <Skeleton className="my-2.5 h-9 w-full" />;
  const source = settings?.workSource ?? '';
  const hint = unavailable ?? (source === 'github' ? `Issues from ${repo}` : 'Where new work comes from');
  return (
    <>
      <SettingRow label="Work source" hint={hint}>
        <SegmentedControl size="sm" aria-label="Work source" value={source} items={[
          { value: 'local', label: 'Relay', disabled: remote.busy },
          { value: 'github', label: 'GitHub Issues', disabled: remote.busy || unavailable !== undefined },
        ]} onValueChange={(next) => (next === 'local' || next === 'github') && void save({ workSource: next })} />
      </SettingRow>
      {settings?.workSource === 'github' && <IssueFilters settings={settings} save={save} report={report} />}
      {settings === null ? <WorkSourceFailure state={state} /> : remote.failed && <OwnerSurface variant="inline" {...remote.failed} />}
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
    return ok ? null : saveNotice('The issue filters were not saved.');
  };
  useReportSection(report, 'Issue filters', dirty, false, apply, () => { setLabel(settings.githubIssueFilter.label ?? ''); setMilestone(settings.githubIssueFilter.milestone ?? ''); });
  return (
    <SettingRow label="Issue filters" hint="Leave empty to list all open issues">
      <Input aria-label="Label filter" placeholder="Label" className="min-w-0 flex-1 md:w-32 md:flex-none" value={label} onChange={(event) => setLabel(event.target.value)} />
      <Input aria-label="Milestone filter" placeholder="Milestone" className="min-w-0 flex-1 md:w-32 md:flex-none" value={milestone} onChange={(event) => setMilestone(event.target.value)} />
    </SettingRow>
  );
}
