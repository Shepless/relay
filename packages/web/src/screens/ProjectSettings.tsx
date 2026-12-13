import type { RpcOutput } from '@relay-v3/contract';
import { Fragment, useState, type ReactNode } from 'react';
import { RetentionSelect } from '../components/CleanupSheet';
import { ProjectDeliveryPanel } from '../components/ProjectDeliveryPanel';
import { ProjectIntegrationsPanel } from '../components/ProjectIntegrationsPanel';
import { RemoveProjectDialog, type RemoveTarget } from '../components/RemoveProjectDialog';
import { Button } from '../components/relay/Button';
import { Input } from '../components/relay/Form';
import { Panel, PanelRow, SettingRow } from '../components/relay/Panel';
import { PageHeader } from '../components/relay/Shell';
import { StatusBadge } from '../components/relay/Status';
import { Tabs } from '../components/relay/Tabs';
import { Page } from '../components/relay/Templates';
import { Skeleton, TextLink } from '../components/relay/Extras';
import { Text } from '../components/relay/Layout';
import { filled, useDraft, useRemote } from '../components/SettingsPanel';
import { navigate, projectHref, useLocation } from '../layouts/nav';
import { useLastReady, useTransport, useView } from '../transport/react';
import { cn } from '../ui/cn';
import { Modal } from '../ui/modal';
import { Button as SolidButton } from '../ui/button';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';
import { messageOf } from '../transport/error';

type Tab = 'general' | 'delivery' | 'integrations' | 'engine';
type Tests = RpcOutput<'pipeline.tests'>;
type Backup = RpcOutput<'global.projects.backups'>['backups'][number];

/** `short` is the phone label: four full labels would overflow the equal-width tabs at 390px. */
const TABS: readonly { readonly value: Tab; readonly label: string; readonly short: string }[] = [
  { value: 'general', label: 'General', short: 'General' },
  { value: 'delivery', label: 'Delivery & Releases', short: 'Delivery' },
  { value: 'integrations', label: 'Integrations', short: 'Integrations' },
  { value: 'engine', label: 'Backups & Engine', short: 'Engine' },
];
const STANDING = { passing: { tone: 'completed', text: 'Passing' }, failing: { tone: 'failed', text: 'Failing' } } as const;

const isTab = (value: string | null): value is Tab => TABS.some((tab) => tab.value === value);

/**
 * One project's settings in four tabs (kept in the URL as `?tab=`): General (house rules link, checks), Delivery & Releases
 * (target branch, delivery mode, release policy), Integrations (each Area's integration) and Backups & Engine. The tabs sit in the top bar on a desktop and under it on a phone.
 */
export function ProjectSettings({ projectId }: { readonly projectId: string }) {
  const phone = useMediaQuery(BELOW_MD);
  const asked = useLocation().params.get('tab');
  const tab = isTab(asked) ? asked : 'general';
  const choose = (next: string) => isTab(next) && navigate(projectHref(projectId, 'settings', { tab: next }));
  const scope = useProjectScope(projectId);
  const tabs = <Tabs items={TABS.map(({ value, label, short }) => ({ value, label: phone ? short : label }))} value={tab} onValueChange={choose} variant={phone ? 'equal' : 'bar'} />;
  return (
    <>
      <PageHeader title="Project settings" tabs={phone ? undefined : tabs} meta={phone ? 'Saved' : <><span className="truncate">{scope}</span><span aria-hidden className="shrink-0">·</span><span className="shrink-0">Saved</span></>} />
      {phone && tabs}
      <Page width="narrow" gap={4}>
        {phone && <Text variant="small" muted>{scope}</Text>}
        {tab === 'general' && <Fragment key={projectId}><HouseRulesLink projectId={projectId} /><FileRetention projectId={projectId} /><Checks projectId={projectId} /></Fragment>}
        {tab === 'integrations' && <ProjectIntegrationsPanel key={projectId} projectId={projectId} />}
        {tab === 'delivery' && <ProjectDeliveryPanel key={projectId} projectId={projectId} />}
        {tab === 'engine' && <Fragment key={projectId}><Backups projectId={projectId} /><Engine projectId={projectId} /></Fragment>}
      </Page>
    </>
  );
}

/** Says these settings are this one project's, named from the host's projects view once it has arrived. */
function useProjectScope(projectId: string): string {
  const project = useLastReady(useView({ name: 'projects' }))?.projects.find((entry) => entry.projectId === projectId);
  return `Applies to ${project === undefined ? 'this project' : project.summary.title || project.projectId} only`;
}

/** House rules are edited once, in Documents; this only points there. */
function HouseRulesLink({ projectId }: { readonly projectId: string }) {
  return (
    <Panel title="House rules">
      <SettingRow
        label="Rules every agent follows"
        description="They live under Documents → House rules."
        control={<TextLink arrow onClick={() => navigate(projectHref(projectId, 'documents', { tab: 'rules' }))}>Edit in Documents</TextLink>}
      />
    </Panel>
  );
}

/** How long unlinked screenshots and uploads are kept before the nightly clean-up deletes them (the same setting as the Clean up sheet's). */
function FileRetention({ projectId }: { readonly projectId: string }) {
  const socket = useTransport();
  const read = () => socket.call('files.settings', { op: 'get' }, projectId);
  const retention = useRemote(read);
  const phone = useMediaQuery(BELOW_MD);
  return (
    <Panel title="File retention">
      {retention.value === null ? (retention.busy && <PanelRow><Skeleton className="h-6 w-32" /></PanelRow>) : (
        <SettingRow
          label="Auto-clean unlinked screenshots & uploads after"
          description="Living Docs and files attached to active milestones or slices are never deleted."
          control={<RetentionSelect projectId={projectId} days={retention.value.retentionDays} size={phone ? 'touch' : 'md'} offLabel="Off" onSaved={(retentionDays) => void retention.run(() => Promise.resolve({ retentionDays }))} />}
        />
      )}
      {retention.error !== null && <PanelRow><p role="alert" className="small text-destructive">{retention.error}</p></PanelRow>}
    </Panel>
  );
}

/** The baseline badge: only for a saved check whose standing is known. */
const standingOf = (tests: Tests | null) => (tests === null || tests.command === null || tests.standing === 'unknown' ? null : STANDING[tests.standing]);

/** What the repository suggests for the check, offered as one click while it is not what is saved. */
function DetectedCheck({ detected, busy, onUse }: { readonly detected: string; readonly busy: boolean; readonly onUse: () => void }) {
  return (
    <PanelRow top>
      <span className="min-w-0 flex-1 text-xs break-words text-muted-foreground">Found in the repository: <code className="font-mono text-foreground">{detected}</code></span>
      <Button size="sm" disabled={busy} onClick={onUse}>Use detected</Button>
    </PanelRow>
  );
}

/** The check command's field, its Save and its inline run (which needs a saved, unedited command). */
function CheckForm({ command, saved, placeholder, busy, running, onChange, onSave, onRun }: {
  readonly command: string; readonly saved: string | null; readonly placeholder: string; readonly busy: boolean; readonly running: boolean;
  readonly onChange: (command: string) => void; readonly onSave: (command: string) => void; readonly onRun: () => void;
}) {
  const dirty = filled(command) && command.trim() !== (saved ?? '');
  return (
    <div className="flex w-full flex-wrap items-center gap-2 md:w-auto md:flex-nowrap">
      <Input code aria-label="Check command" placeholder={placeholder} className="w-full md:w-64" value={command} onChange={(event) => onChange(event.currentTarget.value)} />
      <Button size="sm" variant="primary" loading={busy && !running} disabled={!dirty} onClick={() => onSave(command.trim())}>Save</Button>
      <Button size="sm" disabled={busy || saved === null || dirty} onClick={onRun}>{running ? 'Running…' : 'Run check'}</Button>
    </div>
  );
}

/** The command that checks the project, how its baseline stands, and the check the repository suggests (accepted or run in one click). */
function Checks({ projectId }: { readonly projectId: string }) {
  const socket = useTransport();
  const tests = useRemote(() => socket.call('pipeline.tests', { op: 'get' }, projectId));
  const [command, setCommand] = useDraft(tests.value?.command ?? '');
  const [running, setRunning] = useState(false);
  const { command: saved = null, detectedCommand: detected } = tests.value ?? {};
  const use = (value: string) => void tests.run(() => socket.call('pipeline.tests', { op: 'set', command: value }, projectId));
  const runCheck = () => {
    setRunning(true);
    void tests.run(() => socket.call('pipeline.tests', { op: 'run' }, projectId), 'The check could not run').finally(() => setRunning(false));
  };
  const standing = standingOf(tests.value);
  return (
    <Panel title="Checks" actions={standing && <StatusBadge tone={standing.tone}>{standing.text}</StatusBadge>}>
      {tests.value === null ? (tests.busy && <PanelRow><Skeleton className="h-6 w-32" /></PanelRow>) : (
        <SettingRow
          label="Check command"
          control={<CheckForm command={command} saved={saved} placeholder={detected ?? 'npm test'} busy={tests.busy} running={running} onChange={setCommand} onSave={use} onRun={runCheck} />}
        />
      )}
      {detected !== undefined && detected !== saved && <DetectedCheck detected={detected} busy={tests.busy} onUse={() => use(detected)} />}
      {tests.error !== null && <PanelRow><p role="alert" className="small text-destructive">{tests.error}</p></PanelRow>}
    </Panel>
  );
}

const when = (at: number): string => new Date(at).toLocaleString();
const size = (bytes: number): string => (bytes >= 1e6 ? `${(bytes / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1e3))} KB`);

/** The project's record snapshots, newest first: take one now, or restore one after saying when it is from. */
function Backups({ projectId }: { readonly projectId: string }) {
  const socket = useTransport();
  const backups = useRemote(() => socket.call('global.projects.backups', { op: 'list', projectId }));
  const [restoring, setRestoring] = useState<Backup | null>(null);
  const [creating, setCreating] = useState(false);
  const create = () => {
    setCreating(true);
    void backups.run(() => socket.call('global.projects.backups', { op: 'create', projectId }), 'Backup failed').finally(() => setCreating(false));
  };
  const restore = (backup: Backup) => {
    setRestoring(null);
    void backups.run(() => socket.call('global.projects.backups', { op: 'restore', projectId, backupId: backup.id }), 'Restore failed');
  };
  const list = [...(backups.value?.backups ?? [])].sort((a, b) => b.at - a.at);
  return (
    <>
      <Panel title="Backups" actions={<Button size="sm" disabled={backups.busy} onClick={create}>{creating ? 'Backing up…' : 'Backup now'}</Button>}>
        {backups.value === null && backups.busy && <PanelRow><Skeleton className="h-6 w-32" /></PanelRow>}
        {backups.value !== null && list.length === 0 && <PanelRow><span className="text-sm text-muted-foreground">No backups yet</span></PanelRow>}
        {list.length > 0 && (
          <ul className="divide-y divide-border">
            {list.map((backup) => (
              <li key={backup.id}>
                <PanelRow>
                  <span className="min-w-0 flex-1 truncate text-sm">{when(backup.at)}</span>
                  <span className="caption text-muted-foreground">{size(backup.bytes)}</span>
                  <Button size="sm" variant="ghost" disabled={backups.busy} onClick={() => setRestoring(backup)}>Restore</Button>
                </PanelRow>
              </li>
            ))}
          </ul>
        )}
        {backups.error !== null && <PanelRow><p role="alert" className="small text-destructive">{backups.error}</p></PanelRow>}
      </Panel>
      <Ask
        open={restoring !== null}
        title="Restore backup?"
        go="Restore"
        onCancel={() => setRestoring(null)}
        onGo={() => restoring !== null && restore(restoring)}
        body={<p>The project&apos;s records go back to {restoring === null ? '' : when(restoring.at)}. Changes since then are lost.</p>}
      />
    </>
  );
}

/** Restarting the project's engine, and removing the project from Relay; once removed, the app's redirect replaces this page with Home. */
function Engine({ projectId }: { readonly projectId: string }) {
  const socket = useTransport();
  const path = useLastReady(useView({ name: 'projects' }))?.projects.find((project) => project.projectId === projectId)?.path ?? null;
  const [outcome, setOutcome] = useState<{ readonly ok: boolean; readonly text: string } | null>(null);
  const [restarting, setRestarting] = useState(false);
  const [removing, setRemoving] = useState<RemoveTarget | null>(null);
  const restart = () => {
    setRestarting(true);
    setOutcome(null);
    socket
      .call('global.projects.restartEngine', { projectId })
      .then(() => setOutcome({ ok: true, text: 'Engine restarted' }), (error: unknown) => setOutcome({ ok: false, text: `Restart failed: ${messageOf(error)}` }))
      .finally(() => setRestarting(false));
  };
  return (
    <>
      <Panel title="Engine">
        <SettingRow label="Restart engine" description="Running work resumes after the restart" control={<Button size="sm" disabled={restarting} onClick={restart}>{restarting ? 'Restarting…' : 'Restart'}</Button>} />
        {outcome !== null && (
          <PanelRow>
            <p role={outcome.ok ? 'status' : 'alert'} aria-live="polite" className={cn('text-sm', outcome.ok ? 'text-muted-foreground' : 'text-destructive')}>{outcome.text}</p>
          </PanelRow>
        )}
      </Panel>
      <Panel title="Remove project">
        <SettingRow
          label="Remove this project from Relay"
          description="You choose whether its files are deleted too"
          control={<Button size="sm" variant="danger" disabled={restarting} onClick={() => setRemoving({ projectId, path })}>Remove</Button>}
        />
      </Panel>
      <RemoveProjectDialog target={removing} onClose={() => setRemoving(null)} />
    </>
  );
}

/** A destructive question: Cancel (focused first) or go ahead. */
function Ask({ open, title, body, go, onCancel, onGo }: { readonly open: boolean; readonly title: string; readonly body: ReactNode; readonly go: string; readonly onCancel: () => void; readonly onGo: () => void }) {
  return (
    <Modal size="dialog" open={open} onOpenChange={(next) => !next && onCancel()} title={title} description={title}>
      <div className="flex flex-col gap-3 px-4 py-3 text-sm">{body}</div>
      <div className="flex justify-end gap-2 border-t px-4 py-3">
        <Button size="sm" autoFocus onClick={onCancel}>Cancel</Button>
        <SolidButton size="sm" variant="destructive" onClick={onGo}>{go}</SolidButton>
      </div>
    </Modal>
  );
}
