import { renderSurface, type RenderedSurface, type RpcOutput } from '@relay-v3/contract';
import { useState, type ReactNode } from 'react';
import { describeSurface } from '../transport/error';
import { cn } from '../ui/cn';
import { OwnerSurface } from './relay/OwnerSurface';
import { Button } from './relay/Button';
import { Callout } from './relay/Extras';
import { Icon, Spinner } from './relay/Icon';
import { FlatGroup, SettingRow } from './relay/Panel';
import { StatusIcon } from './relay/Status';

type Status = RpcOutput<'global.server.status'>;
type InstallMode = NonNullable<Status['installMode']>;
type Service = NonNullable<Status['service']>;

const MODE_LABEL: Readonly<Record<InstallMode, string>> = {
  'native-systemd': 'Native · systemd',
  'native-launchd': 'Native · launchd',
  'native-direct': 'Native',
  homebrew: 'Homebrew',
  docker: 'Docker',
};

/** The command Homebrew installs run themselves; Relay never upgrades a package manager's files. */
const BREW_UPGRADE = 'brew upgrade relay';

/** Cancels `SettingRow`'s built-in `px-4` on desktop so labels align flush with the `FlatGroup` overline inside `SettingsModal`. */
const HAIRLINE_ROWS = 'flex flex-col divide-y divide-hairline md:-mx-4';

const version = (value: string): string => `v${value.replace(/^v/, '')}`;

export type ServiceOutcome =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly text: string; readonly surface: RenderedSurface };

interface UpdatesAndServicePanelProps {
  /** Null until the server's view has answered; the registry picker still shows. */
  readonly status: Pick<Status, 'version' | 'updateAvailable' | 'installMode' | 'service' | 'updateInfo'> | null;
  /** Which `global.server.act` is in flight, so the buttons wait on it. */
  readonly busy: 'checkUpdates' | 'update' | null;
  /** Another action (a backup, a restart) is running, or the server's view has not answered. */
  readonly disabled: boolean;
  readonly onCheck: () => void;
  readonly onUpdate: () => void;
  /** How the last Check now or Update ended, said here beside the buttons that asked. */
  readonly outcome: ServiceOutcome | null;
  /** The registry connection picker; only an install that pulls an image (Docker, or one that cannot tell) shows it. */
  readonly registry: ReactNode;
}

const usesRegistry = (mode: InstallMode | undefined): boolean => mode === 'docker' || mode === undefined;

/** How this host is installed and kept current: an update callout when needed, version and registry rows, and the start-at-login service. */
export function UpdatesAndServicePanel({ status, busy, disabled, onCheck, onUpdate, outcome, registry }: UpdatesAndServicePanelProps) {
  if (status === null) {
    return (
      <div className="flex min-w-0 flex-col gap-5">
        <FlatGroup label="Version" className="pt-0 first:pt-0 max-md:-mx-4">
          <div className={HAIRLINE_ROWS}>{registry}</div>
        </FlatGroup>
        <OutcomeLine outcome={outcome} />
      </div>
    );
  }
  const { installMode, service, updateInfo } = status;
  const updating = busy === 'update' || updateInfo?.updating === true;
  const showUpToDate = !updating && status.updateAvailable === null;
  return (
    <div className="flex min-w-0 flex-col gap-5">
      <UpdateBanner status={status} updating={updating} disabled={disabled} onUpdate={onUpdate} />
      <FlatGroup label="Version" className="pt-0 first:pt-0 max-md:-mx-4">
        <div className={HAIRLINE_ROWS}>
          <VersionRow
            current={status.version}
            checkedAt={updateInfo?.checkedAt ?? null}
            upToDate={showUpToDate}
            checking={busy === 'checkUpdates'}
            disabled={disabled || updating}
            onCheck={onCheck}
          />
          {usesRegistry(installMode) && registry}
        </div>
      </FlatGroup>
      {service !== undefined && installMode !== 'docker' && (
        <FlatGroup
          label="Service"
          className="pt-0 first:pt-0 max-md:-mx-4"
          actions={installMode === undefined ? undefined : <span className="text-xs text-muted-foreground">{MODE_LABEL[installMode]}</span>}
        >
          <div className={HAIRLINE_ROWS}>
            <ServiceRow service={service} />
          </div>
        </FlatGroup>
      )}
      <OutcomeLine outcome={outcome} />
    </div>
  );
}

export function OutcomeLine({ outcome }: { readonly outcome: ServiceOutcome | null }) {
  if (outcome === null) return null;
  return outcome.ok ? <p role="status" className="text-sm text-muted-foreground">{outcome.text}</p>
    : <OwnerSurface variant="inline" prefix={outcome.text} surface={outcome.surface} />;
}

interface VersionRowProps {
  readonly current: string;
  readonly checkedAt: number | null;
  readonly upToDate: boolean;
  readonly checking: boolean;
  readonly disabled: boolean;
  readonly onCheck: () => void;
}

function VersionRow({ current, checkedAt, upToDate, checking, disabled, onCheck }: VersionRowProps) {
  const checked = checkedAt === null ? 'Not checked yet' : `Checked ${new Date(checkedAt).toLocaleString()}`;
  return (
    <SettingRow
      label="Version"
      description={(
        <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-0.5 tabular-nums">
          <code>{version(current)}</code>
          <span aria-hidden="true">·</span>
          <span>{checked}</span>
          {upToDate && (
            <span className="inline-flex items-center gap-1 text-foreground">
              <StatusIcon tone="completed" size={14} />
              Up to date
            </span>
          )}
        </span>
      )}
      control={<Button size="sm" variant="ghost" icon="refresh-cw" loading={checking} disabled={disabled} onClick={onCheck}>Check now</Button>}
    />
  );
}

/** The update callout (only shown while updating or when a newer version exists); omitted when up to date. */
function UpdateBanner({ status, updating, disabled, onUpdate }: { readonly status: NonNullable<UpdatesAndServicePanelProps['status']>; readonly updating: boolean; readonly disabled: boolean; readonly onUpdate: () => void }) {
  const available = status.updateAvailable;
  const info = status.updateInfo;
  if (updating) return <Updating target={available} stage={info?.stage ?? null} />;
  if (available === null) return null;
  return <UpdateAvailable target={available} brew={status.installMode === 'homebrew'} notesUrl={info?.releaseNotesUrl ?? null} current={status.version} disabled={disabled} onUpdate={onUpdate} />;
}

function UpdateAvailable({ target, current, brew, notesUrl, disabled, onUpdate }: { readonly target: string; readonly current: string; readonly brew: boolean; readonly notesUrl: string | null; readonly disabled: boolean; readonly onUpdate: () => void }) {
  const [copyFailure, setCopyFailure] = useState<RenderedSurface | null>(null);
  const copy = () => {
    setCopyFailure(null);
    Promise.resolve()
      .then(() => {
        if (navigator.clipboard === undefined) return setCopyFailure(renderSurface({ code: 'problem.clipboard_unavailable' }));
        return navigator.clipboard.writeText(BREW_UPGRADE);
      })
      .catch((cause: unknown) => setCopyFailure(describeSurface(cause)));
  };
  return (
    <div className="min-w-0">
      <Callout
        tone="neutral"
        icon="package"
        title={`${version(target)} is available`}
        description={brew
          ? <>This install is managed by Homebrew. Run <code>{BREW_UPGRADE}</code> in a terminal; Relay restarts on the new version.</>
          : <span className="tabular-nums">{version(current)} → {version(target)} · Downloads, swaps in and health-checks the new build. If it doesn&apos;t come up healthy, Relay rolls back to {version(current)} by itself.</span>}
        actions={brew
          ? <Button size="sm" icon="copy" onClick={copy}>Copy command</Button>
          : <Button size="sm" variant="primary" disabled={disabled} onClick={onUpdate}>Update now</Button>}
        aside={!brew && notesUrl !== null ? <a href={notesUrl} target="_blank" rel="noreferrer" className="small inline-flex items-center gap-1 text-primary hover:underline">Release notes<Icon name="external-link" size={12} /></a> : undefined}
      />
      {copyFailure !== null && <OwnerSurface variant="inline" prefix="Couldn’t copy the command" surface={copyFailure} />}
    </div>
  );
}

function Updating({ target, stage }: { readonly target: string | null; readonly stage: string | null }) {
  return (
    <div role="status" className="flex min-w-0 items-start gap-3 rounded-lg border border-edge bg-card px-4 py-3">
      <Spinner size={14} className="mt-0.5 shrink-0 text-info" />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="label tabular-nums">{`Updating${target === null ? '' : ` to ${version(target)}`}${stage === null ? '' : ` · ${stage}`}`}</span>
        <span className="small text-muted-foreground">Relay will reconnect on its own. Running agents pause and resume.</span>
      </div>
    </div>
  );
}

/** What starts Relay at login on a native or Homebrew install, and whether it will. */
function ServiceRow({ service }: { readonly service: Service }) {
  const unit = service.unitName === null ? null : <code>{service.unitName}</code>;
  const what = service.mode === 'homebrew' ? <>Managed by <code>brew services</code></> : service.mode === 'native-launchd' ? <>launchd agent {unit}</> : service.mode === 'native-systemd' ? <>systemd user unit {unit}</> : 'Relay was started directly, not as a service';
  const cue = !service.installed
    ? { tone: 'held' as const, label: 'Not installed', muted: true }
    : service.enabled
      ? { tone: 'completed' as const, label: 'Enabled', muted: false }
      : { tone: 'held' as const, label: 'Not enabled', muted: false };
  return (
    <SettingRow
      label="Start at login"
      description={what}
      control={(
        <span className={cn('inline-flex items-center gap-1.5 text-xs whitespace-nowrap', cue.muted ? 'text-muted-foreground' : 'text-foreground')}>
          <StatusIcon tone={cue.tone} size={14} />
          {cue.label}
        </span>
      )}
    />
  );
}
