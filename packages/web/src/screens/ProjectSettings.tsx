import { formatCheckLabel, MAX_PROJECT_CHECKS, type RpcOutput } from '@relay-v3/contract';
import { Fragment, useState, type ReactNode } from 'react';
import { RetentionSelect } from '../components/CleanupSheet';
import { ProjectPipelinePanel } from '../components/ProjectPipelinePanel';
import { RemoveProjectDialog, type RemoveTarget } from '../components/RemoveProjectDialog';
import { Button, IconButton } from '../components/relay/Button';
import { Input } from '../components/relay/Form';
import { Panel, PanelRow, SettingRow } from '../components/relay/Panel';
import { PageHeader } from '../components/relay/Shell';
import { StatusBadge } from '../components/relay/Status';
import { Tabs } from '../components/relay/Tabs';
import { Page } from '../components/relay/Templates';
import { Skeleton, TextLink } from '../components/relay/Extras';
import { Text } from '../components/relay/Layout';
import { useDraft, useRemote } from '../components/SettingsPanel';
import { navigate, projectHref, useLocation } from '../layouts/nav';
import { useLastReady, useTransport, useView } from '../transport/react';
import { cn } from '../ui/cn';
import { Modal } from '../ui/modal';
import { Button as SolidButton } from '../ui/button';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';
import { messageOf } from '../transport/error';

type Tab = 'general' | 'pipeline' | 'engine';
type Tests = RpcOutput<'pipeline.tests'>;
const ROOT_CWD = '.';
type Backup = RpcOutput<'global.projects.backups'>['backups'][number];

/** `short` is the phone label: the full engine label would overflow the equal-width tabs at 390px. */
const TABS: readonly { readonly value: Tab; readonly label: string; readonly short: string }[] = [
  { value: 'general', label: 'General', short: 'General' },
  { value: 'pipeline', label: 'Pipeline', short: 'Pipeline' },
  { value: 'engine', label: 'Backups & Engine', short: 'Engine' },
];
const STANDING = { passing: { tone: 'completed', text: 'Passing' }, failing: { tone: 'failed', text: 'Failing' } } as const;

const isTab = (value: string | null): value is Tab => TABS.some((tab) => tab.value === value);
/** The tabs `?tab=` used to name, folded into Pipeline so links already shared keep working. */
const LEGACY_TABS = new Set(['delivery', 'integrations']);
const tabOf = (asked: string | null): Tab => (isTab(asked) ? asked : LEGACY_TABS.has(asked ?? '') ? 'pipeline' : 'general');

/**
 * One project's settings in three tabs (kept in the URL as `?tab=`): General (house rules link, checks), Pipeline
 * (code & PRs, builds & releases, preview, agent tools) and Backups & Engine. The tabs sit in the top bar on a desktop and under it on a phone.
 */
export function ProjectSettings({ projectId }: { readonly projectId: string }) {
  const phone = useMediaQuery(BELOW_MD);
  const asked = useLocation().params.get('tab');
  const tab = tabOf(asked);
  const choose = (next: string) => isTab(next) && navigate(projectHref(projectId, 'settings', { tab: next }));
  const scope = useProjectScope(projectId);
  const tabs = <Tabs items={TABS.map(({ value, label, short }) => ({ value, label: phone ? short : label }))} value={tab} onValueChange={choose} variant={phone ? 'equal' : 'bar'} />;
  return (
    <>
      <PageHeader title="Project settings" tabs={phone ? undefined : tabs} meta={phone ? 'Saved' : <><span className="truncate">{scope}</span><span aria-hidden className="shrink-0">·</span><span className="shrink-0">Saved</span></>} />
      {phone && tabs}
      <Page width="narrow" gap={4}>
        {phone && <Text variant="small" muted>{scope}</Text>}
        {tab === 'general' && <Fragment key={projectId}><WorkflowSummary projectId={projectId} /><HouseRulesLink projectId={projectId} /><FileRetention projectId={projectId} /><Checks projectId={projectId} /></Fragment>}
        {tab === 'pipeline' && <ProjectPipelinePanel key={projectId} projectId={projectId} />}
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

function WorkflowSummary({ projectId }: { readonly projectId: string }) {
  const view = useView({ name: 'projectWorkflows', projectId });
  const rows = useLastReady(view)?.workflows;
  const overrides = rows?.filter((row) => row.overridden).length;
  const inherited = rows?.filter((row) => row.scope === 'global').length;
  const location = useLocation();
  const manage = () => navigate(projectHref(projectId, 'settings', {
    ...Object.fromEntries(location.params), workflowScope: 'project', settings: 'workflows',
  }));
  return (
    <Panel title="Workflows">
      <SettingRow
        label="Project workflows"
        description={view.status === 'error' ? <span role="alert">{view.message}</span> : rows === undefined
          ? <Skeleton className="h-4 w-36" />
          : <span className="tabular-nums">{overrides} {overrides === 1 ? 'override' : 'overrides'} · {inherited} inherited</span>}
        control={<Button size="sm" onClick={manage}>Manage</Button>}
      />
    </Panel>
  );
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

/** The baseline badge: only when checks are saved and their standing is known. */
const standingOf = (tests: Tests | null) => (tests === null || tests.checks.length === 0 || tests.standing === 'unknown' ? null : STANDING[tests.standing]);

type CheckRow = { readonly cwd: string; readonly command: string };
const NO_CHECKS: readonly CheckRow[] = [];
/** What is sent for a row: a blank folder means the repository root. */
const normalized = (row: CheckRow): CheckRow => ({ cwd: row.cwd.trim() || ROOT_CWD, command: row.command.trim() });
const sameChecks = (a: readonly CheckRow[], b: readonly CheckRow[]) => a.length === b.length && a.every((row, at) => row.cwd === b[at]?.cwd && row.command === b[at]?.command);

/** What the repository suggests, offered as one click while it is not what is saved. */
function DetectedChecks({ detected, busy, onUse }: { readonly detected: readonly CheckRow[]; readonly busy: boolean; readonly onUse: () => void }) {
  return (
    <PanelRow top>
      <span className="min-w-0 flex-1 text-xs break-words text-muted-foreground">
        Found in the repository: {detected.map((check, at) => <Fragment key={at}>{at > 0 && ', '}<code className="font-mono text-foreground">{formatCheckLabel(check)}</code></Fragment>)}
      </span>
      <Button size="sm" disabled={busy} onClick={onUse}>Use detected</Button>
    </PanelRow>
  );
}

/** One check: the folder it runs in (blank is the repository root), its command, and its removal. */
function CheckEditRow({ row, placeholder, onChange, onRemove }: { readonly row: CheckRow; readonly placeholder: string; readonly onChange: (row: CheckRow) => void; readonly onRemove: () => void }) {
  return (
    <PanelRow className="flex-col items-stretch md:flex-row md:items-center">
      <Input code aria-label="Check folder" placeholder={ROOT_CWD} className="w-full md:w-44" value={row.cwd} onChange={(event) => onChange({ ...row, cwd: event.currentTarget.value })} />
      <Input code aria-label="Check command" placeholder={placeholder} className="min-w-0 flex-1" value={row.command} onChange={(event) => onChange({ ...row, command: event.currentTarget.value })} />
      <IconButton icon="trash-2" label="Remove check" size="sm" className="self-end md:self-auto" onClick={onRemove} />
    </PanelRow>
  );
}

/** Add, Cancel and Save for the edited list, with the scope hint once there is more than one check. */
function CheckActions({ count, dirty, valid, busy, saving, onAdd, onCancel, onSave }: {
  readonly count: number; readonly dirty: boolean; readonly valid: boolean; readonly busy: boolean; readonly saving: boolean;
  readonly onAdd: () => void; readonly onCancel: () => void; readonly onSave: () => void;
}) {
  return (
    <PanelRow top className="flex-wrap">
      <Button size="sm" variant="ghost" icon="plus" disabled={count >= MAX_PROJECT_CHECKS} onClick={onAdd}>Add check</Button>
      {count > 1 && <Text muted variant="small" className="min-w-0 flex-1 basis-full md:basis-0">Slice builds and merges run root checks and changed subfolder checks (or all checks if shared files changed).</Text>}
      <span className="flex-1" />
      {dirty && <Button size="sm" variant="ghost" disabled={busy} onClick={onCancel}>Cancel</Button>}
      <Button size="sm" variant="primary" loading={saving} disabled={!dirty || !valid || busy} onClick={onSave}>Save</Button>
    </PanelRow>
  );
}

/** The baseline badge and the button that runs every saved check. */
function CheckRun({ standing, count, disabled, running, onRun }: { readonly standing: ReturnType<typeof standingOf>; readonly count: number; readonly disabled: boolean; readonly running: boolean; readonly onRun: () => void }) {
  return (
    <>
      {standing && <StatusBadge tone={standing.tone}>{standing.text}</StatusBadge>}
      <Button size="sm" disabled={disabled} onClick={onRun}>{running ? 'Running…' : count > 1 ? 'Run all' : 'Run check'}</Button>
    </>
  );
}

/** The edited list of checks: what each action does to it, and whether it differs from (or can be saved over) what is saved. */
function useCheckDraft(saved: readonly CheckRow[]) {
  const [draft, setDraft] = useDraft<readonly CheckRow[]>(saved);
  const edited = draft.map(normalized);
  return {
    draft,
    edited,
    dirty: !sameChecks(edited, saved),
    valid: edited.every((row) => row.command !== ''),
    add: () => setDraft([...draft, { cwd: '', command: '' }]),
    change: (at: number, next: CheckRow) => setDraft(draft.map((each, index) => (index === at ? next : each))),
    remove: (at: number) => setDraft(draft.filter((_, index) => index !== at)),
    cancel: () => setDraft(saved),
  };
}

/** The project's checks: one row per check (folder + command), how their baseline stands, and the checks the repository suggests (saved in one click). */
function Checks({ projectId }: { readonly projectId: string }) {
  const socket = useTransport();
  const tests = useRemote(() => socket.call('pipeline.tests', { op: 'get' }, projectId));
  const [mode, setMode] = useState<'run' | 'save' | null>(null);
  const { checks: saved = NO_CHECKS, detectedChecks: detected = NO_CHECKS } = tests.value ?? {};
  const editor = useCheckDraft(saved);
  const send = (kind: 'run' | 'save', call: () => Promise<Tests>, failure?: string) => {
    setMode(kind);
    void tests.run(call, failure).finally(() => setMode(null));
  };
  const save = (checks: readonly CheckRow[]) => send('save', () => socket.call('pipeline.tests', { op: 'set', checks: checks.map(normalized) }, projectId));
  const standing = standingOf(tests.value);
  return (
    <Panel
      title="Checks"
      actions={<CheckRun standing={standing} count={saved.length} disabled={saved.length === 0 || editor.dirty || tests.busy} running={mode === 'run'} onRun={() => send('run', () => socket.call('pipeline.tests', { op: 'run' }, projectId), 'The check could not run')} />}
    >
      {tests.value === null ? (tests.busy && <PanelRow><Skeleton className="h-6 w-32" /></PanelRow>) : (
        <CheckList editor={editor} placeholder={tests.value.detectedCommand ?? 'npm run check'} busy={tests.busy} saving={mode === 'save'} onSave={() => save(editor.draft)} />
      )}
      {detected.length > 0 && !sameChecks(detected, saved) && <DetectedChecks detected={detected} busy={tests.busy} onUse={() => save(detected)} />}
      {tests.error !== null && <PanelRow><p role="alert" className="small text-destructive">{tests.error}</p></PanelRow>}
    </Panel>
  );
}

/** The rows (or the empty line) and the actions under them. */
function CheckList({ editor, placeholder, busy, saving, onSave }: { readonly editor: ReturnType<typeof useCheckDraft>; readonly placeholder: string; readonly busy: boolean; readonly saving: boolean; readonly onSave: () => void }) {
  return (
    <>
      {editor.draft.length === 0 && <PanelRow><Text muted variant="small">No checks configured. Add a check or use what Relay detected below.</Text></PanelRow>}
      {editor.draft.map((row, at) => (
        <CheckEditRow key={at} row={row} placeholder={placeholder} onChange={(next) => editor.change(at, next)} onRemove={() => editor.remove(at)} />
      ))}
      <CheckActions count={editor.draft.length} dirty={editor.dirty} valid={editor.valid} busy={busy} saving={saving} onAdd={editor.add} onCancel={editor.cancel} onSave={onSave} />
    </>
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
