import type { RpcOutput } from '@relay-v3/contract';
import { useState, type ReactNode } from 'react';
import { messageOf } from '../transport/error';
import { Badge } from './relay/Badge';
import { Button } from './relay/Button';
import { Callout } from './relay/Extras';
import { Icon } from './relay/Icon';
import { Panel, PanelRow, SettingRow } from './relay/Panel';
import { StatusBadge } from './relay/Status';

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

const version = (value: string): string => `v${value.replace(/^v/, '')}`;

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
  readonly outcome: { readonly ok: boolean; readonly text: string } | null;
  /** The registry connection picker; only an install that pulls an image (Docker, or one that cannot tell) shows it. */
  readonly registry: ReactNode;
}

const usesRegistry = (mode: InstallMode | undefined): boolean => mode === 'docker' || mode === undefined;

/** How this host is installed and kept current: the install-mode badge, the version and its update, and the start-at-login service. */
export function UpdatesAndServicePanel({ status, busy, disabled, onCheck, onUpdate, outcome, registry }: UpdatesAndServicePanelProps) {
  if (status === null) return <Panel title="Updates & Service">{registry}<OutcomeRow outcome={outcome} /></Panel>;
  const { installMode, service, updateInfo } = status;
  const updating = busy === 'update' || updateInfo?.updating === true;
  return (
    <Panel title="Updates & Service" actions={installMode === undefined ? null : <Badge>{MODE_LABEL[installMode]}</Badge>}>
      <VersionRow current={status.version} checkedAt={updateInfo?.checkedAt ?? null} checking={busy === 'checkUpdates'} disabled={disabled || updating} onCheck={onCheck} />
      {usesRegistry(installMode) && registry}
      <UpdateState status={status} updating={updating} disabled={disabled} onUpdate={onUpdate} />
      {service !== undefined && installMode !== 'docker' && <ServiceRow service={service} />}
      <OutcomeRow outcome={outcome} />
    </Panel>
  );
}

function OutcomeRow({ outcome }: { readonly outcome: UpdatesAndServicePanelProps['outcome'] }) {
  if (outcome === null) return null;
  return (
    <PanelRow>
      <span role={outcome.ok ? 'status' : 'alert'} className={outcome.ok ? 'small text-muted-foreground' : 'small text-destructive'}>{outcome.text}</span>
    </PanelRow>
  );
}

function VersionRow({ current, checkedAt, checking, disabled, onCheck }: { readonly current: string; readonly checkedAt: number | null; readonly checking: boolean; readonly disabled: boolean; readonly onCheck: () => void }) {
  return (
    <SettingRow
      label="Version"
      description={checkedAt === null ? 'Not checked yet' : `Checked ${new Date(checkedAt).toLocaleString()}`}
      control={<><code>{version(current)}</code><Button size="sm" variant="ghost" icon="refresh-cw" loading={checking} disabled={disabled} onClick={onCheck}>Check now</Button></>}
    />
  );
}

/** The one update fact this host has right now: updating, an update to take, or up to date. */
function UpdateState({ status, updating, disabled, onUpdate }: { readonly status: NonNullable<UpdatesAndServicePanelProps['status']>; readonly updating: boolean; readonly disabled: boolean; readonly onUpdate: () => void }) {
  const available = status.updateAvailable;
  const info = status.updateInfo;
  if (updating) return <Updating target={available} stage={info?.stage ?? null} />;
  if (available === null) return <SettingRow label="Relay is up to date" control={<StatusBadge tone="completed">Latest</StatusBadge>} />;
  return <UpdateAvailable target={available} brew={status.installMode === 'homebrew'} notesUrl={info?.releaseNotesUrl ?? null} current={status.version} disabled={disabled} onUpdate={onUpdate} />;
}

function UpdateAvailable({ target, current, brew, notesUrl, disabled, onUpdate }: { readonly target: string; readonly current: string; readonly brew: boolean; readonly notesUrl: string | null; readonly disabled: boolean; readonly onUpdate: () => void }) {
  const [copyFailure, setCopyFailure] = useState<string | null>(null);
  const copy = () => {
    setCopyFailure(null);
    Promise.resolve()
      .then(() => {
        if (navigator.clipboard === undefined) throw new Error('No clipboard outside a secure context');
        return navigator.clipboard.writeText(BREW_UPGRADE);
      })
      .catch((cause: unknown) => setCopyFailure(`Copy failed: ${messageOf(cause)}`));
  };
  return (
    <PanelRow top>
      <div className="min-w-0 flex-1">
        <Callout
          tone="neutral"
          icon="package"
          title={`${version(target)} is available`}
          description={brew
            ? <>This install is managed by Homebrew. Run <code>{BREW_UPGRADE}</code> in a terminal; Relay restarts on the new version.</>
            : `Downloads, swaps in and health-checks the new build. If it doesn't come up healthy, Relay rolls back to ${version(current)} by itself.`}
          actions={brew
            ? <Button size="sm" icon="copy" onClick={copy}>Copy command</Button>
            : <Button size="sm" variant="primary" disabled={disabled} onClick={onUpdate}>Update now</Button>}
          aside={!brew && notesUrl !== null ? <a href={notesUrl} target="_blank" rel="noreferrer" className="small inline-flex items-center gap-1 text-primary hover:underline">Release notes<Icon name="external-link" size={12} /></a> : undefined}
        />
        {copyFailure !== null && <span role="alert" className="small mt-2 block text-destructive">{copyFailure}</span>}
      </div>
    </PanelRow>
  );
}

function Updating({ target, stage }: { readonly target: string | null; readonly stage: string | null }) {
  return (
    <PanelRow top>
      <div role="status" className="flex min-w-0 flex-1 flex-col gap-1.5">
        <span className="label flex items-center gap-2"><Icon name="loader-circle" size={14} className="text-info motion-safe:animate-spin" />{`Updating${target === null ? '' : ` to ${version(target)}`}${stage === null ? '' : ` · ${stage}`}`}</span>
        <span className="small text-muted-foreground">Relay will reconnect on its own. Running agents pause and resume.</span>
      </div>
    </PanelRow>
  );
}

/** What starts Relay at login on a native or Homebrew install, and whether it will. */
function ServiceRow({ service }: { readonly service: Service }) {
  const unit = service.unitName === null ? null : <code>{service.unitName}</code>;
  const what = service.mode === 'homebrew' ? <>Managed by <code>brew services</code></> : service.mode === 'native-launchd' ? <>launchd agent {unit}</> : service.mode === 'native-systemd' ? <>systemd user unit {unit}</> : 'Relay was started directly, not as a service';
  return (
    <SettingRow
      label="Start at login"
      description={what}
      control={service.installed
        ? <StatusBadge tone={service.enabled ? 'completed' : 'held'}>{service.enabled ? 'Enabled' : 'Not enabled'}</StatusBadge>
        : <StatusBadge tone="held">Not installed</StatusBadge>}
    />
  );
}
