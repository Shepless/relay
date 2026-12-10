import type { RpcOutput } from '@relay-v3/contract';
import { Fragment, useState, type ReactNode } from 'react';
import { ProjectIntegrationsPanel } from '../components/ProjectIntegrationsPanel';
import { Failure, filled, messageOf, Panel, Saving, useDraft, useRemote, waiting } from '../components/SettingsPanel';
import { SettingRow } from '../components/ThemeControls';
import { useLastReady, useTransport, useView } from '../transport/react';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { ButtonGroup } from '../ui/button-group';
import { Card, CardDescription, CardHeader, CardTitle } from '../ui/card';
import { Checkbox } from '../ui/checkbox';
import { cn } from '../ui/cn';
import { Input } from '../ui/input';
import { Modal } from '../ui/modal';
import { Textarea } from '../ui/textarea';

type Tab = 'general' | 'integrations' | 'engine';
type Tests = RpcOutput<'pipeline.tests'>;
type Backup = RpcOutput<'global.projects.backups'>['backups'][number];

const TABS: readonly { readonly value: Tab; readonly label: string }[] = [{ value: 'general', label: 'General' }, { value: 'integrations', label: 'Integrations' }, { value: 'engine', label: 'Backups & Engine' }];
const STANDING = { passing: { variant: 'success', text: 'Passing' }, failing: { variant: 'destructive', text: 'Failing' } } as const;

/** One project's settings in three tabs: General (house rules, checks), Integrations (each Area's integration) and Backups & Engine. */
export function ProjectSettings({ projectId, onRemoved }: { readonly projectId: string | null; readonly onRemoved: () => void }) {
  const [tab, setTab] = useState<Tab>('general');
  if (projectId === null) {
    return (
      <div className="p-4 md:p-8">
        <Card>
          <CardHeader>
            <CardTitle>Project settings</CardTitle>
            <CardDescription>Choose a project in the sidebar to change its settings.</CardDescription>
          </CardHeader>
        </Card>
      </div>
    );
  }
  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-4 px-3 py-4 md:p-6">
      <h1 className="sr-only">Project settings</h1>
      <ButtonGroup label="Settings section" options={TABS} value={tab} onChange={setTab} size="lg" fill />
      {tab === 'general' && <Fragment key={projectId}><HouseRules projectId={projectId} /><Checks projectId={projectId} /></Fragment>}
      {tab === 'integrations' && <ProjectIntegrationsPanel key={projectId} projectId={projectId} />}
      {tab === 'engine' && <Fragment key={projectId}><Backups projectId={projectId} /><Engine projectId={projectId} onRemoved={onRemoved} /></Fragment>}
    </div>
  );
}

function HouseRules({ projectId }: { readonly projectId: string }) {
  const socket = useTransport();
  const rules = useRemote(() => socket.call('roadmap.rules', { op: 'get' }, projectId));
  const [content, setContent] = useDraft(rules.value?.content ?? '');
  const importedAt = rules.value?.importedFromV2At ?? null;
  return (
    <Panel title="House rules" aside={<Saving dirty={rules.value !== null && content !== rules.value.content} busy={rules.busy} onSave={() => void rules.run(() => socket.call('roadmap.rules', { op: 'set', content }, projectId))} />}>
      <div className="border-t px-3.5 py-3 sm:px-5">
        {rules.value === null ? waiting(rules) : (
          <Textarea aria-label="House rules" rows={9} className="field-sizing-fixed resize-y font-mono text-xs md:text-xs" value={content} onChange={(event) => setContent(event.currentTarget.value)} />
        )}
        {importedAt !== null && <p className="pt-2 text-xs text-muted-foreground">Imported from v2 on {new Date(importedAt).toLocaleDateString()}</p>}
      </div>
      <Failure text={rules.error} />
    </Panel>
  );
}

/** The baseline badge: only for a saved check whose standing is known. */
const standingOf = (tests: Tests | null) => (tests === null || tests.command === null || tests.standing === 'unknown' ? null : STANDING[tests.standing]);

/** What the repository suggests for the check, offered as one click while it is not what is saved. */
function DetectedCheck({ detected, busy, onUse }: { readonly detected: string; readonly busy: boolean; readonly onUse: () => void }) {
  return (
    <div className="flex flex-wrap items-center gap-2 border-t px-3.5 py-3 text-xs text-muted-foreground sm:px-5">
      <span className="min-w-0 flex-1 break-words">Found in the repository: <code className="font-mono text-foreground">{detected}</code></span>
      <Button size="sm" variant="outline" disabled={busy} onClick={onUse}>Use detected</Button>
    </div>
  );
}

/** The check command's field, its Save and its inline run (which needs a saved, unedited command). */
function CheckForm({ command, saved, placeholder, busy, running, onChange, onSave, onRun }: {
  readonly command: string; readonly saved: string | null; readonly placeholder: string; readonly busy: boolean; readonly running: boolean;
  readonly onChange: (command: string) => void; readonly onSave: (command: string) => void; readonly onRun: () => void;
}) {
  const dirty = filled(command) && command.trim() !== (saved ?? '');
  return (
    <>
      <Input aria-label="Check command" placeholder={placeholder} className="min-w-0 flex-1 font-mono" value={command} onChange={(event) => onChange(event.currentTarget.value)} />
      <Saving dirty={dirty} busy={busy && !running} onSave={() => onSave(command.trim())} />
      <Button size="sm" variant="outline" disabled={busy || saved === null || dirty} onClick={onRun}>{running ? 'Running…' : 'Run check'}</Button>
    </>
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
    <Panel title="Checks" aside={standing && <Badge variant={standing.variant}>{standing.text}</Badge>}>
      <div className="flex flex-wrap items-center gap-2 border-t px-3.5 py-3 sm:px-5">
        {tests.value === null ? waiting(tests) : (
          <CheckForm command={command} saved={saved} placeholder={detected ?? 'npm test'} busy={tests.busy} running={running} onChange={setCommand} onSave={use} onRun={runCheck} />
        )}
      </div>
      {detected !== undefined && detected !== saved && <DetectedCheck detected={detected} busy={tests.busy} onUse={() => use(detected)} />}
      <Failure text={tests.error} />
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
    <Panel title="Backups" aside={<Button size="sm" variant="outline" disabled={backups.busy} onClick={create}>{creating ? 'Backing up…' : 'Backup now'}</Button>}>
      {backups.value === null && <div className="border-t px-3.5 py-3 empty:hidden sm:px-5">{waiting(backups)}</div>}
      {backups.value !== null && list.length === 0 && <p className="border-t px-3.5 py-3 text-sm text-muted-foreground sm:px-5">No backups yet</p>}
      <ul>
        {list.map((backup) => (
          <li key={backup.id} className="flex items-center gap-3 border-t px-3.5 py-2 sm:px-5">
            <span className="min-w-0 flex-1 truncate text-sm">{when(backup.at)}</span>
            <span className="font-mono text-xs text-muted-foreground tabular-nums">{size(backup.bytes)}</span>
            <Button size="sm" variant="ghost" disabled={backups.busy} onClick={() => setRestoring(backup)}>Restore</Button>
          </li>
        ))}
      </ul>
      <Failure text={backups.error} />
      <Ask
        open={restoring !== null}
        title="Restore backup?"
        go="Restore"
        onCancel={() => setRestoring(null)}
        onGo={() => restoring !== null && restore(restoring)}
        body={<p>The project&apos;s records go back to {restoring === null ? '' : when(restoring.at)}. Changes since then are lost.</p>}
      />
    </Panel>
  );
}

/** Restarting the project's engine, and removing the project from Relay (its files kept unless the owner ticks otherwise); once removed, `onRemoved` drops it as the chosen project. */
function Engine({ projectId, onRemoved }: { readonly projectId: string; readonly onRemoved: () => void }) {
  const socket = useTransport();
  const path = useLastReady(useView({ name: 'projects' }))?.projects.find((project) => project.projectId === projectId)?.path ?? null;
  const [outcome, setOutcome] = useState<{ readonly ok: boolean; readonly text: string } | null>(null);
  const [busy, setBusy] = useState<'restart' | 'remove' | null>(null);
  const [removing, setRemoving] = useState(false);
  const [deleteFiles, setDeleteFiles] = useState(false);
  const act = (kind: 'restart' | 'remove', call: () => Promise<unknown>, done: string, failed: string) => {
    setRemoving(false);
    setBusy(kind);
    setOutcome(null);
    call()
      .then(() => setOutcome({ ok: true, text: done }), (error: unknown) => setOutcome({ ok: false, text: `${failed}: ${messageOf(error)}` }))
      .finally(() => setBusy(null));
  };
  const restart = () => act('restart', () => socket.call('global.projects.restartEngine', { projectId }), 'Engine restarted', 'Restart failed');
  const remove = () =>
    act('remove', () => socket.call('global.projects.remove', { projectId, deleteFiles }).then(() => {
      onRemoved();
      window.location.hash = '#/';
    }), 'Project removed', 'Remove failed');
  const ask = () => {
    setDeleteFiles(false);
    setRemoving(true);
  };
  return (
    <Panel title="Engine">
      <SettingRow label="Restart engine" hint="Running work resumes after the restart">
        <Button size="sm" variant="outline" disabled={busy !== null} onClick={restart}>{busy === 'restart' ? 'Restarting…' : 'Restart'}</Button>
      </SettingRow>
      <SettingRow label="Remove project">
        <Button size="sm" variant="outline" className="border-destructive/35 text-destructive" disabled={busy !== null} onClick={ask}>{busy === 'remove' ? 'Removing…' : 'Remove'}</Button>
      </SettingRow>
      {outcome !== null && (
        <p role={outcome.ok ? 'status' : 'alert'} aria-live="polite" className={cn('border-t px-3.5 py-3 text-sm sm:px-5', outcome.ok ? 'text-muted-foreground' : 'text-destructive')}>{outcome.text}</p>
      )}
      <Ask open={removing} title="Remove project?" go={deleteFiles ? 'Remove and delete files' : 'Remove'} onCancel={() => setRemoving(false)} onGo={remove} body={<RemoveBody path={path} deleteFiles={deleteFiles} onDeleteFiles={setDeleteFiles} />} />
    </Panel>
  );
}

/** What removing does, and the choice (off unless ticked) to delete the project's folder, named in full. */
function RemoveBody({ path, deleteFiles, onDeleteFiles }: { readonly path: string | null; readonly deleteFiles: boolean; readonly onDeleteFiles: (on: boolean) => void }) {
  return (
    <>
      <p>Relay stops tracking this project and drops its records.</p>
      <label className="flex items-center gap-2">
        <Checkbox checked={deleteFiles} onCheckedChange={onDeleteFiles} />
        Delete project files
      </label>
      <p className="truncate font-mono text-xs text-muted-foreground" title={path ?? undefined}>{path ?? 'Path not known'}</p>
      {deleteFiles && <p className="text-destructive">Every file in this folder is deleted for good.</p>}
    </>
  );
}

/** A destructive question: Cancel (focused first) or go ahead. */
function Ask({ open, title, body, go, onCancel, onGo }: { readonly open: boolean; readonly title: string; readonly body: ReactNode; readonly go: string; readonly onCancel: () => void; readonly onGo: () => void }) {
  return (
    <Modal size="dialog" open={open} onOpenChange={(next) => !next && onCancel()} title={title} description={title}>
      <div className="flex flex-col gap-3 px-4 py-3 text-sm">{body}</div>
      <div className="flex justify-end gap-2 border-t px-4 py-3">
        <Button size="sm" variant="outline" autoFocus onClick={onCancel}>Cancel</Button>
        <Button size="sm" variant="destructive" onClick={onGo}>{go}</Button>
      </div>
    </Modal>
  );
}
