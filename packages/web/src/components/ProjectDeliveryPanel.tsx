import type { RpcOutput } from '@relay-v3/contract';
import type { ReactNode } from 'react';
import { useTransport } from '../transport/react';
import { cn } from '../ui/cn';
import { Badge } from './relay/Badge';
import { Button } from './relay/Button';
import { Callout, Skeleton } from './relay/Extras';
import { Input } from './relay/Form';
import { Panel, PanelRow, SettingRow } from './relay/Panel';
import { StatusBadge } from './relay/Status';
import { filled, useDraft, useRemote } from './SettingsPanel';

type Answer = RpcOutput<'release.settings'>;
type Settings = Answer['settings'];
type Mode = NonNullable<Settings['deliveryMode']>;
type Status = NonNullable<Answer['status']>;
type Github = Status['github'];
type Save = (changes: Settings) => void;

const DEFAULT_BRANCH = 'main';

/** Where the project delivers and how it releases; each choice saves at once through `release.settings`. */
export function ProjectDeliveryPanel({ projectId }: { readonly projectId: string }) {
  const socket = useTransport();
  const read = () => socket.call('release.settings', { op: 'get' }, projectId);
  const remote = useRemote(read);
  const set: Save = (changes) => void remote.run(() => socket.call('release.settings', { op: 'set', changes }, projectId));
  const answer = remote.value;
  if (answer === null) {
    if (remote.error === null) return <Skeleton className="h-40 w-full" />;
    return (
      <Panel title="Delivery & Releases">
        <PanelRow top>
          <div className="flex min-w-0 flex-col items-start gap-3">
            <ErrorLine error={remote.error} />
            <Button size="sm" icon="rotate-cw" onClick={() => void remote.run(read, 'Could not read')}>Try again</Button>
          </div>
        </PanelRow>
      </Panel>
    );
  }
  const { settings, status } = answer;
  const busy = remote.busy;
  const target = settings.targetBranch ?? DEFAULT_BRANCH;
  return (
    <>
      <TargetBranchPanel saved={target} status={status} busy={busy} set={set} />
      <DeliveryModePanel settings={settings} target={target} github={status?.github} busy={busy} set={set} />
      <Panel title="Release policy">
        <Choices<'manual' | 'auto_on_milestone'>
          label="Release policy"
          value={settings.releasePolicy ?? 'manual'}
          busy={busy}
          onChoose={(releasePolicy) => set({ releasePolicy })}
          options={[
            { value: 'manual', label: 'Manual “Cut release” train', badge: <Badge variant="outline">Default</Badge>, description: `You decide when what is on ${target} ships.` },
            { value: 'auto_on_milestone', label: 'Auto-prepare when a milestone finishes', description: 'Relay cuts, drafts notes and verifies; publishing still waits for your approval.' },
          ]}
        />
      </Panel>
      {remote.error !== null && <ErrorLine error={remote.error} />}
    </>
  );
}

function ErrorLine({ error }: { readonly error: string }) {
  return <p role="alert" className="small break-words text-destructive">{error}</p>;
}

function TargetBranchPanel({ saved, status, busy, set }: { readonly saved: string; readonly status: Status | undefined; readonly busy: boolean; readonly set: Save }) {
  const [branch, setBranch] = useDraft(saved);
  return (
    <Panel title="Target branch">
      <SettingRow
        label="Target branch"
        description="Slices branch from and land on this branch. Saved with the project."
        control={(
          <>
            <Input code aria-label="Target branch" value={branch} onChange={(event) => setBranch(event.target.value)} />
            <Button size="sm" variant="primary" disabled={busy || !filled(branch) || branch.trim() === saved} onClick={() => set({ targetBranch: branch.trim() })}>Save</Button>
          </>
        )}
      />
      {status !== undefined && !status.checkoutMatchesTarget && (
        // a block wrapper, not a flex PanelRow: the Callout fills the width and a long branch name wraps instead of clipping
        <div className="px-4 py-3">
          <Callout tone="attention" icon="triangle-alert" title="Checkout is not on the target branch" description={<span className="break-words">{`HEAD is ${status.checkoutBranch ?? 'detached'}, but work lands on ${saved}.`}</span>} />
        </div>
      )}
    </Panel>
  );
}

function DeliveryModePanel({ settings, target, github, busy, set }: { readonly settings: Settings; readonly target: string; readonly github: Github | undefined; readonly busy: boolean; readonly set: Save }) {
  const prReady = github?.connected ?? false;
  return (
    <Panel title="Delivery mode">
      <Choices<Mode>
        label="Delivery mode"
        value={settings.deliveryMode ?? 'direct'}
        busy={busy}
        onChoose={(deliveryMode) => set({ deliveryMode })}
        options={[
          { value: 'direct', label: 'Direct', description: `Completed slices merge straight onto ${target} through Relay’s merge queue.` },
          {
            value: 'pull_request', label: 'Pull requests', disabled: !prReady, badge: <GithubBadge github={github} />,
            description: prReady ? `Each slice opens a GitHub pull request into ${target}.` : 'Sign in to gh on the host to use pull requests.',
            nested: (
              <Choices<'manual' | 'auto'>
                label="Pull request merge"
                value={settings.prMergeMode ?? 'manual'}
                busy={busy}
                onChoose={(prMergeMode) => set({ prMergeMode })}
                options={[
                  { value: 'manual', label: 'Manual', description: 'You review and merge each pull request yourself.' },
                  { value: 'auto', label: 'Auto-merge', description: 'Relay turns on GitHub auto-merge once the reviews approve.' },
                ]}
              />
            ),
          },
          {
            value: 'milestone_branch', label: 'Milestone branch',
            description: `Slices land on one branch per milestone, which then lands on ${target}.`,
            nested: (
              <Choices<'direct' | 'pull_request'>
                label="Milestone branch lands"
                value={settings.milestoneMergeMode ?? 'direct'}
                busy={busy}
                onChoose={(milestoneMergeMode) => set({ milestoneMergeMode })}
                options={[
                  { value: 'direct', label: 'Direct', description: `One fast-forward onto ${target} when the milestone is done.` },
                  { value: 'pull_request', label: 'Combined PR', disabled: !prReady, description: prReady ? `One combined pull request into ${target}.` : 'Needs gh signed in on the host.' },
                ]}
              />
            ),
          },
        ]}
      />
    </Panel>
  );
}

/** The live `gh` sign-in that the pull-request choices depend on; no status at all (no repository or target yet) reads as not connected. */
function GithubBadge({ github }: { readonly github: Github | undefined }) {
  if (github?.connected) return <StatusBadge tone="completed">{github.repo === null ? 'Connected' : `Connected · ${github.repo}`}</StatusBadge>;
  return <StatusBadge tone="needs_user">{github?.reason ?? 'gh not connected'}</StatusBadge>;
}

interface Choice<T extends string> {
  readonly value: T;
  readonly label: string;
  readonly description: string;
  readonly badge?: ReactNode;
  readonly disabled?: boolean;
  /** Further choices shown inside the card while it is the chosen one. */
  readonly nested?: ReactNode;
}

/** Stacked radio cards: each option keeps its description visible and wraps, so nothing clips on a phone. */
function Choices<T extends string>({ label, value, options, busy, onChoose }: { readonly label: string; readonly value: T; readonly options: readonly Choice<T>[]; readonly busy: boolean; readonly onChoose: (value: T) => void }) {
  return (
    <div role="radiogroup" aria-label={label} className="flex min-w-0 flex-col gap-2 px-4 py-3">
      {options.map((option) => {
        const on = option.value === value;
        return (
          <div key={option.value} className={cn('flex min-w-0 flex-col rounded-lg border', on ? 'border-primary bg-primary/10' : 'border-border')}>
            <button
              type="button"
              role="radio"
              aria-checked={on}
              disabled={busy || option.disabled === true}
              onClick={() => !on && onChoose(option.value)}
              className="flex min-w-0 items-start gap-3 p-3 text-left focus-visible:outline-2 focus-visible:outline-primary disabled:cursor-not-allowed disabled:opacity-60"
            >
              <span aria-hidden className={cn('mt-0.5 grid size-4 shrink-0 place-items-center rounded-full border', on ? 'border-primary' : 'border-input')}>
                {on ? <span className="size-2 rounded-full bg-primary" /> : null}
              </span>
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="label flex min-w-0 flex-wrap items-center gap-2">{option.label}{option.badge}</span>
                <span className="small break-words text-muted-foreground">{option.description}</span>
              </span>
            </button>
            {on && option.nested !== undefined ? <div className="min-w-0 pl-7">{option.nested}</div> : null}
          </div>
        );
      })}
    </div>
  );
}
