// Project settings → Pipeline: the GitHub-backed settings of `external.items` — the pull-request alerts switch (stage 1) and the
// Issues & Docs stage (stage 5). One read serves both; every change saves at once and the answer becomes what is shown.
import type { RpcInput, RpcOutput } from '@relay-v3/contract';
import { useTransport } from '../transport/react';
import { PipelineStage, StageRow, StageSettingRow } from './PipelineStage';
import { Button } from './relay/Button';
import { Skeleton } from './relay/Extras';
import { ChoiceCards } from './relay/ChoiceCards';
import { Input, Switch } from './relay/Form';
import { ErrorNote } from './relay/ErrorNote';
import { ghHint, useHostTools } from './host-tools';
import { useDraft, useRemote } from './SettingsPanel';

type Items = RpcOutput<'external.items'>;
export type GithubSettings = Extract<Items, { op: 'settings' }>['settings'];
type Change = Omit<Extract<RpcInput<'external.items'>, { op: 'settings_set' }>, 'op'>;
type WorkSource = GithubSettings['workSource'];

/** The project's saved GitHub settings, read once and replaced by each save's answer. */
export function useGithubSettings(projectId: string) {
  const socket = useTransport();
  const send = (input: RpcInput<'external.items'>) => socket.call('external.items', input, projectId).then((answer) => {
    if (answer.op !== 'settings') throw new Error('Unexpected answer');
    return answer.settings;
  });
  const remote = useRemote(() => send({ op: 'settings_get' }));
  return { remote, save: (change: Change) => void remote.run(() => send({ op: 'settings_set', ...change })) };
}
export type GithubSettingsState = ReturnType<typeof useGithubSettings>;

/** Stage 1's switch: whether open pull requests raise alerts in the Inbox (off also stops the host watching them). */
export function PrAlertsRow({ state, connected }: { readonly state: GithubSettingsState; readonly connected: boolean }) {
  const { remote, save } = state;
  const on = remote.value?.githubPrAlerts ?? true;
  return (
    <StageSettingRow
      label="Pull request alerts"
      description={connected ? 'Failed checks, requested changes and new comments on your pull requests show in the Inbox. Off stops watching them.' : 'Connect GitHub to get alerts on your pull requests.'}
      control={<Switch aria-label="Pull request alerts" checked={on && connected} disabled={!connected || remote.value === null || remote.busy} onCheckedChange={(githubPrAlerts) => save({ githubPrAlerts })} />}
    />
  );
}

/** Stage 5: where the project's backlog comes from, with the saved label and milestone filters for GitHub Issues. */
export function PipelineIssuesStage({ state, repo }: { readonly state: GithubSettingsState; readonly repo: string | null | undefined }) {
  const { remote, save } = state;
  const { gh } = useHostTools();
  const hint = ghHint(gh, 'import issues');
  const settings = remote.value;
  return (
    <PipelineStage step={5} title="Issues & Docs" sub="Where this project’s work comes from.">
      {settings === null ? (
        <StageRow>{remote.failed === null ? <Skeleton className="h-16 w-full" /> : <ErrorNote {...remote.failed} />}</StageRow>
      ) : (
        <>
          <div className="-mx-4">
            <ChoiceCards<WorkSource>
              label="Work source"
              value={settings.workSource}
              disabled={remote.busy}
              onChoose={(workSource) => save({ workSource })}
              options={[
                { value: 'local', label: 'Relay Local', description: 'Work is planned and tracked in Relay.' },
                {
                  value: 'github', label: 'GitHub Issues', disabled: repo == null || hint !== undefined,
                  description: repo == null ? 'Connect a GitHub repository to import its issues.' : `Import issues from ${repo} and start work on them.`,
                  ...(hint === undefined ? {} : { hint }),
                },
              ]}
            />
          </div>
          {settings.workSource === 'github' && <IssueFilters settings={settings} busy={remote.busy} save={save} />}
          {remote.failed !== null && <StageRow><ErrorNote {...remote.failed} /></StageRow>}
        </>
      )}
    </PipelineStage>
  );
}

function IssueFilters({ settings, busy, save }: { readonly settings: GithubSettings; readonly busy: boolean; readonly save: (change: Change) => void }) {
  const [label, setLabel] = useDraft(settings.githubIssueFilter.label ?? '');
  const [milestone, setMilestone] = useDraft(settings.githubIssueFilter.milestone ?? '');
  const dirty = label.trim() !== (settings.githubIssueFilter.label ?? '') || milestone.trim() !== (settings.githubIssueFilter.milestone ?? '');
  const apply = () => {
    const { state, mine, text } = settings.githubIssueFilter;
    // empty boxes drop their part of the saved search; the other parts are kept as they were
    save({ githubIssueFilter: { ...(state === undefined ? {} : { state }), ...(mine === undefined ? {} : { mine }), ...(text === undefined ? {} : { text }), ...(label.trim() === '' ? {} : { label: label.trim() }), ...(milestone.trim() === '' ? {} : { milestone: milestone.trim() }) } });
  };
  return (
    <StageSettingRow
      label="Issue filters"
      description="Only list issues with this label or milestone. Leave empty to list all open issues."
      control={(
        <>
          <Input aria-label="Label filter" placeholder="Label" className="min-w-0 flex-1 md:w-32 md:flex-none" value={label} onChange={(event) => setLabel(event.target.value)} />
          <Input aria-label="Milestone filter" placeholder="Milestone" className="min-w-0 flex-1 md:w-32 md:flex-none" value={milestone} onChange={(event) => setMilestone(event.target.value)} />
          <Button size="sm" variant="primary" disabled={busy || !dirty} onClick={apply}>Save filters</Button>
        </>
      )}
    />
  );
}
