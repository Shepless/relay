import { type RenderedSurface, previewHostUrl, projectDisplayName, PROJECT_ICON_MIMES, type RpcInput, type RpcOutput } from '@relay-v3/contract';
import { useEffect, useRef, useState } from 'react';
import { RetentionSelect } from '../components/CleanupSheet';
import { useOwnerDraft } from '../components/owner-draft-handoff';
import { OwnerList } from '../components/OwnerList';
import { ProjectMcpPanel } from '../components/ProjectMcpPanel';
import { ProjectPipelinePanel } from '../components/ProjectPipelinePanel';
import { useGithubSettings, WorkSourceRows } from '../components/PipelineIssuesStage';
import { StandardsEditor } from '../components/StandardsEditor';
import { Monogram } from '../components/relay/Badge';
import { RemoveProjectDialog, type RemoveTarget } from '../components/RemoveProjectDialog';
import { Button } from '../components/relay/Button';
import { Input, Switch } from '../components/relay/Form';
import { EmptyState } from '../components/relay/Panel';
import { PageHeader } from '../components/relay/Shell';
import { MobileTabBar, Tabs } from '../components/relay/Tabs';
import { Page } from '../components/relay/Templates';
import { Skeleton } from '../components/relay/Extras';
import { Text } from '../components/relay/Layout';
import { useDraft, useRemote } from '../components/SettingsPanel';
import { OwnerSurface } from '../components/relay/OwnerSurface';
import { ProjectSetupTab } from '../components/settings/ProjectSetupTab';
import { SaveBar, saveNotice } from '../components/settings/SaveBar';
import { SettingGroup } from '../components/settings/SettingGroup';
import { SettingRow } from '../components/settings/SettingRow';
import { useReportSection, useSaveSections, type ReportSection } from '../components/settings/useSaveSections';
import { navigate, projectHref, useLocation } from '../layouts/nav';
import { useLastReady, useTransport, useView } from '../transport/react';
import { RpcFailure } from '../transport/rpc';
import { useStore } from '../transport/store';
import { ConfirmModal } from '../ui/modal';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';
import { describeSurface, messageOf, rawTextOf } from '../transport/error';

type Tab = 'general' | 'setup' | 'delivery' | 'standards' | 'tools' | 'advanced';
type Backup = RpcOutput<'global.projects.backups'>['backups'][number];

/** `short` is the phone label: longer names would crowd the touch tabs at 390px. */
const TABS: readonly { readonly value: Tab; readonly label: string; readonly short: string }[] = [
  { value: 'general', label: 'General', short: 'General' },
  { value: 'setup', label: 'Setup', short: 'Setup' },
  { value: 'delivery', label: 'Delivery', short: 'Delivery' },
  { value: 'standards', label: 'Standards & modules', short: 'Standards' },
  { value: 'tools', label: 'Agent tools', short: 'Tools' },
  { value: 'advanced', label: 'Advanced', short: 'Advanced' },
];

const isTab = (value: string | null): value is Tab => TABS.some((tab) => tab.value === value);
/** Tabs `?tab=` used to name, so links already shared keep working. */
const LEGACY_TABS: Readonly<Record<string, Tab>> = { pipeline: 'delivery', integrations: 'delivery', engine: 'advanced' };
const tabOf = (asked: string | null): Tab => (isTab(asked) ? asked : LEGACY_TABS[asked ?? ''] ?? 'general');

/**
 * One project's settings in six tabs (kept in the URL as `?tab=`): General, Setup, Delivery, Standards & modules, Agent tools and Advanced.
 * The tabs sit in the top bar on a desktop and under it on a phone.
 */
export function ProjectSettings({ projectId }: { readonly projectId: string }) {
  const phone = useMediaQuery(BELOW_MD);
  const asked = useLocation().params.get('tab');
  const tab = tabOf(asked);
  const choose = (next: string) => isTab(next) && navigate(projectHref(projectId, 'settings', { tab: next }));
  const scope = useProjectScope(projectId);
  const tabs = <Tabs items={TABS.map(({ value, label, short }) => ({ value, label: phone ? short : label }))} value={tab} onValueChange={choose} variant={phone ? 'touch' : 'bar'} />;
  return (
    <>
      <PageHeader title="Project settings" tabs={phone ? undefined : tabs} meta={phone ? 'Saved' : <><span className="truncate">{scope}</span><span aria-hidden className="shrink-0">·</span><span className="shrink-0">Saved</span></>} />
      {phone && <MobileTabBar>{tabs}</MobileTabBar>}
      <Page width="narrow" gap={4}>
        {phone && <Text variant="small" muted>{scope}</Text>}
        {tab === 'general' && <General key={projectId} projectId={projectId} />}
        {tab === 'setup' && <ProjectSetupTab key={projectId} projectId={projectId} />}
        {tab === 'delivery' && <ProjectPipelinePanel key={projectId} projectId={projectId} />}
        {tab === 'standards' && <StandardsTab key={projectId} projectId={projectId} />}
        {tab === 'tools' && <ProjectMcpPanel key={projectId} projectId={projectId} />}
        {tab === 'advanced' && <Advanced key={projectId} projectId={projectId} />}
      </Page>
    </>
  );
}

/** Says these settings are this one project's, named from the host's projects view once it has arrived. */
function useProjectScope(projectId: string): string {
  const project = useLastReady(useView({ name: 'projects' }))?.projects.find((entry) => entry.projectId === projectId);
  return `Applies to ${project === undefined ? 'this project' : projectDisplayName(project.summary.title, project.path)} only`;
}

/** The outcome of an at-once action, said under its row's hint. */
type ActionOutcome = { ok: boolean; text: string } | { prefix: string; surface: RenderedSurface };

function Outcome({ outcome }: { readonly outcome: ActionOutcome | null }) {
  if (!outcome) return null;
  if ('surface' in outcome) return <OwnerSurface variant="inline" {...outcome} />;
  return <span role={outcome.ok ? 'status' : 'alert'} className={outcome.ok ? 'block' : 'block text-destructive'}>{outcome.text}</span>;
}

/** General: the project itself, where its work comes from, the architecture map and file clean-up. Typed fields share one Save bar. */
function General({ projectId }: { readonly projectId: string }) {
  const bar = useSaveSections();
  return (
    <>
      <ProjectGroup projectId={projectId} report={bar.report} />
      <WorkGroup projectId={projectId} report={bar.report} />
      <ArchitectureGroup projectId={projectId} />
      <FilesGroup projectId={projectId} />
      <SaveBar sections={bar.sections} invalid={bar.invalid} saving={bar.saving} error={saveNotice(bar.error)} onSave={bar.save} onDiscard={bar.discard} />
    </>
  );
}

function ProjectGroup({ projectId, report }: { readonly projectId: string; readonly report: ReportSection }) {
  return (
    <SettingGroup title="Project">
      <ProjectNameRow projectId={projectId} report={report} />
      <ProjectIconRow projectId={projectId} />
    </SettingGroup>
  );
}

function WorkGroup({ projectId, report }: { readonly projectId: string; readonly report: ReportSection }) {
  const socket = useTransport();
  const view = useView({ name: 'projectWorkflows', projectId });
  const rows = useLastReady(view)?.workflows;
  const overrides = rows?.filter((row) => row.overridden).length;
  const inherited = rows?.filter((row) => row.scope === 'global').length;
  const location = useLocation();
  const github = useGithubSettings(projectId);
  const release = useRemote(() => socket.call('release.settings', { op: 'get' }, projectId));
  const manage = () => navigate(projectHref(projectId, 'settings', {
    ...Object.fromEntries(location.params), workflowScope: 'project', settings: 'workflows',
  }));
  return (
    <SettingGroup title="Work">
      <WorkSourceRows state={github} repo={release.value?.status?.github.repo} report={report} />
      <SettingRow
        label="Workflows"
        hint={view.status === 'error' ? <OwnerSurface variant="inline" prefix="Couldn’t read workflows" failure={view.failure} /> : rows === undefined
          ? <Skeleton className="h-4 w-36" />
          : <span className="tabular-nums">{overrides} changed here · {inherited} shared</span>}
      >
        <Button size="sm" onClick={manage}>Manage</Button>
      </SettingRow>
    </SettingGroup>
  );
}

/** The System Architecture switch and optional review after each milestone completes. */
function ArchitectureGroup({ projectId }: { readonly projectId: string }) {
  const socket = useTransport();
  const architecture = useRemote(() => socket.call('architecture.get', { op: 'summary' }, projectId));
  const head = architecture.value?.head ?? null;
  const save = (enabled: boolean, afterMilestone: boolean) => {
    if (!head) return;
    void architecture.run(() => socket.call('architecture.act', {
      op: 'configure', expectedRev: head.configRev, enabled, afterMilestone: enabled && afterMilestone,
    }, projectId).then(() => socket.call('architecture.get', { op: 'summary' }, projectId)));
  };
  return (
    <SettingGroup title="Architecture">
      <SettingRow label="System Architecture" hint="Maps layers, shared concerns, and verified issues">
        {head === null
          ? (architecture.busy ? <Skeleton className="h-5 w-9 rounded-full" /> : null)
          : <Switch aria-label="Architecture map" checked={head.enabled} disabled={architecture.busy} onCheckedChange={(enabled) => save(enabled, head.afterMilestone)} />}
      </SettingRow>
      {head?.enabled && (
        <SettingRow label="Review after milestones" hint="Queues a review when a milestone completes. Uses AI tokens">
          <Switch aria-label="Review after milestones" checked={head.afterMilestone} disabled={architecture.busy} onCheckedChange={(afterMilestone) => save(true, afterMilestone)} />
        </SettingRow>
      )}
      {architecture.failed !== null && <OwnerSurface variant="inline" {...architecture.failed} />}
    </SettingGroup>
  );
}

function FilesGroup({ projectId }: { readonly projectId: string }) {
  const socket = useTransport();
  const retention = useRemote(() => socket.call('files.settings', { op: 'get' }, projectId));
  return (
    <SettingGroup title="Files">
      <SettingRow label="Auto-clean" hint="Unused screenshots and uploads. Docs and attached files stay.">
        {retention.value === null
          ? (retention.busy ? <Skeleton className="h-8 w-36" /> : null)
          : <RetentionSelect projectId={projectId} days={retention.value.retentionDays} offLabel="Off" onSaved={(retentionDays) => void retention.run(() => Promise.resolve({ retentionDays }))} />}
      </SettingRow>
      {retention.failed !== null && <OwnerSurface variant="inline" {...retention.failed} />}
    </SettingGroup>
  );
}

/** The project's name as shown, and the preview address it would have as `name` (null without a preview domain). */
function useProjectNaming(projectId: string) {
  const projects = useLastReady(useView({ name: 'projects' }))?.projects;
  const domain = useLastReady(useView({ name: 'host' }))?.previewDomain;
  const named = projects?.map((entry) => ({ id: entry.projectId, name: entry.summary.title || entry.projectId }));
  // the address falls back to the ID as the server's does; the name field never shows it
  const saved = projects?.find((entry) => entry.projectId === projectId)?.summary.title;
  const addressOf = (name: string) => (domain === undefined || named === undefined || name === ''
    ? null
    : previewHostUrl(named.map((entry) => (entry.id === projectId ? { ...entry, name } : entry)), projectId, domain));
  return { saved, addressOf };
}

/** The project's display name, saved from the Save bar; with a preview domain, the address that follows it. */
function ProjectNameRow({ projectId, report }: { readonly projectId: string; readonly report: ReportSection }) {
  const socket = useTransport();
  const { saved: live, addressOf } = useProjectNaming(projectId);
  const [override, setOverride] = useState<{ readonly of: string | undefined; readonly name: string } | null>(null);
  // the name the server stored stands in until the projects view catches up to it
  const saved = override !== null && override.of === live ? override.name : live;
  const [draft, setDraft] = useDraft(saved ?? '');
  const trimmed = draft.trim();
  const address = addressOf(trimmed);
  useReportSection(report, 'Name', saved !== undefined && trimmed !== saved, trimmed === '',
    async () => {
      try {
        const { name } = await socket.call('global.projects.rename', { projectId, name: trimmed });
        setOverride({ of: live, name });
        return null;
      } catch (error) {
        return messageOf(error);
      }
    },
    () => setDraft(saved ?? ''));
  return (
    <SettingRow label="Name" hint={address === null ? 'Shown everywhere in Relay' : <span className="break-all">Preview at {address}</span>}>
      <Input aria-label="Project name" className="w-full md:w-56" value={draft} disabled={saved === undefined} onChange={(event) => setDraft(event.target.value)} />
    </SettingRow>
  );
}

const MAX_ICON_BYTES = 256 * 1024;
const ICON_ACCEPT = [...PROJECT_ICON_MIMES, '.ico'].join(',');
type IconMime = (typeof PROJECT_ICON_MIMES)[number];
type IconChange = RpcInput<'global.projects.setIcon'>;

/** Browsers name `.ico` files several ways, or not at all. */
const iconMimeOf = (file: File): IconMime | undefined =>
  file.name.toLowerCase().endsWith('.ico') ? 'image/x-icon' : PROJECT_ICON_MIMES.find((mime) => mime === file.type);

const base64Of = (file: File): Promise<string> => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
  reader.onerror = () => reject(new Error('The file could not be read'));
  reader.readAsDataURL(file);
});

/** The project's custom icon: its live preview, and upload, detect-from-repository and reset. */
function ProjectIconRow({ projectId }: { readonly projectId: string }) {
  const socket = useTransport();
  const project = useLastReady(useView({ name: 'projects' }))?.projects.find((entry) => entry.projectId === projectId);
  const iconUrl = project?.iconUrl ?? null;
  const picker = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState<IconChange['op'] | null>(null);
  const [outcome, setOutcome] = useState<ActionOutcome | null>(null);
  const change = async (op: IconChange['op'], input: () => Promise<IconChange>) => {
    setBusy(op);
    setOutcome(null);
    try {
      const { iconUrl: next } = await socket.call('global.projects.setIcon', await input());
      const unchanged = op === 'detect' && next === iconUrl;
      setOutcome({ ok: true, text: unchanged ? 'No new icon found in the repository' : op === 'clear' ? 'Icon reset' : 'Icon saved' });
    } catch (error) {
      setOutcome({ prefix: 'Not saved', surface: describeSurface(error) });
    } finally {
      setBusy(null);
    }
  };
  const upload = (file: File) => {
    const mime = iconMimeOf(file);
    if (mime === undefined) return setOutcome({ ok: false, text: 'Choose a PNG, SVG, WebP, JPEG or ICO file' });
    if (file.size > MAX_ICON_BYTES) return setOutcome({ ok: false, text: `An icon may be at most ${MAX_ICON_BYTES / 1024} KB` });
    void change('upload', async () => ({ op: 'upload', projectId, mime, data: await base64Of(file) }));
  };
  return (
    <SettingRow label="Icon" hint={<>PNG, SVG, WebP, JPEG or ICO, up to 256 KB<Outcome outcome={outcome} /></>}>
      <Monogram name={projectDisplayName(project?.summary.title, project?.path)} iconUrl={iconUrl} size="lg" />
      <input
        ref={picker}
        type="file"
        accept={ICON_ACCEPT}
        hidden
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = '';
          if (file !== undefined) upload(file);
        }}
      />
      <Button size="sm" loading={busy === 'upload'} disabled={busy !== null} onClick={() => picker.current?.click()}>Upload</Button>
      <Button size="sm" loading={busy === 'detect'} disabled={busy !== null} onClick={() => void change('detect', async () => ({ op: 'detect', projectId }))}>Detect from repo</Button>
      {iconUrl !== null && <Button size="sm" variant="ghost" loading={busy === 'clear'} disabled={busy !== null} onClick={() => void change('clear', async () => ({ op: 'clear', projectId }))}>Reset</Button>}
    </SettingRow>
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
      <SettingGroup
        title="Backups"
        actions={<>
          {backups.value !== null && <span className="text-xs tabular-nums text-muted-foreground">{list.length}</span>}
          <Button size="sm" icon="archive" loading={creating} disabled={backups.busy} onClick={create}>{creating ? 'Backing up…' : 'Back up now'}</Button>
        </>}
      >
        {backups.value === null && backups.busy && (
          <div role="status" aria-busy="true" aria-label="Loading backups" className="py-2"><Skeleton className="h-12 w-full" /></div>
        )}
        {backups.value !== null && list.length === 0 && <EmptyState size="inline" description="No backups yet" />}
        {list.length > 0 && (
          <div role="list" aria-label="Backups" className="flex flex-col">
            {list.map((backup) => (
              <div key={backup.id} role="listitem" className="group/backup flex min-h-13 min-w-0 items-center gap-3 py-2 not-first:border-t not-first:border-edge">
                <div className="flex min-w-0 flex-1 flex-col">
                  <b className="truncate text-sm leading-5 font-medium tabular-nums">{when(backup.at)}</b>
                  <span className="text-[13px] leading-[18px] tabular-nums text-muted-foreground">{size(backup.bytes)}</span>
                </div>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={backups.busy}
                  className="shrink-0 transition-opacity pointer-fine:opacity-0 pointer-fine:group-hover/backup:opacity-100 pointer-fine:group-focus-within/backup:opacity-100"
                  onClick={() => setRestoring(backup)}
                >
                  Restore
                </Button>
              </div>
            ))}
          </div>
        )}
        {backups.failed !== null && <OwnerSurface variant="inline" {...backups.failed} />}
      </SettingGroup>
      <ConfirmModal
        open={restoring !== null}
        title="Restore backup?"
        action="Restore"
        onCancel={() => setRestoring(null)}
        onConfirm={() => restoring !== null && restore(restoring)}
        message={<p>The project&apos;s records go back to {restoring === null ? '' : when(restoring.at)}. Changes since then are lost.</p>}
      />
    </>
  );
}

/** Standards & modules: inherited host standards, editable project standards, and protected module definitions. */
function StandardsTab({ projectId }: { readonly projectId: string }) {
  return (
    <>
      <ProjectStandards projectId={projectId} />
      <ProjectOwners projectId={projectId} />
    </>
  );
}

function ProjectStandards({ projectId }: { readonly projectId: string }) {
  const socket = useTransport();
  const online = useStore(socket.connection, status => status === 'open');
  const readHost = () => socket.call('global.rules', { op: 'standards' });
  const projectStandards = async (input: RpcInput<'global.rules'>) => {
    const result = await socket.call('roadmap.rules', input, projectId);
    if (!('tokens' in result)) throw new Error('Expected project standards but received modules.');
    return result;
  };
  const readProject = () => projectStandards({ op: 'standards' });
  const host = useRemote(readHost);
  const project = useRemote(readProject);
  const failed = host.failed ?? project.failed;
  const retry = () => {
    if (host.failed) void host.run(readHost, 'Could not read host standards');
    if (project.failed) void project.run(readProject, 'Could not read project standards');
  };
  const editingHost = useLocation().settings?.tab === 'rules';
  const wasEditingHost = useRef(editingHost);
  useEffect(() => {
    // Host settings open over this page. Refresh inherited rows without losing the project draft.
    if (wasEditingHost.current && !editingHost) void host.run(readHost, 'Could not read host standards');
    wasEditingHost.current = editingHost;
  }, [editingHost]);

  return (
    <>
      {failed && <div><OwnerSurface variant="inline" {...failed} /><Button size="sm" onClick={retry}>Retry</Button></div>}
      {host.value && project.value ? (
        <StandardsEditor inherited={host.value.rows} saved={project.value} disabled={!online} onSave={async input => {
          try {
            return await projectStandards({ op: 'saveStandards', ...input });
          } catch (error) {
            if (error instanceof RpcFailure && error.code === 'conflict') void project.run(readProject, 'Could not read project standards');
            throw error;
          }
        }} />
      ) : !failed && <Skeleton className="h-48 w-full" />}
    </>
  );
}

function ProjectOwners({ projectId }: { readonly projectId: string }) {
  const socket = useTransport();
  const online = useStore(socket.connection, status => status === 'open');
  const call = (input: RpcInput<'roadmap.rules'>) => socket.call('roadmap.rules', input, projectId);
  const list = async (input: Extract<RpcInput<'roadmap.rules'>, { op: 'owners' | 'saveOwners' }>) => {
    const result = await call(input);
    if (!('configured' in result)) throw new Error('Expected the project modules.');
    return { ...result, rows: [...result.rows], missing: result.missing ?? [] };
  };
  const read = () => list({ op: 'owners' });
  const owners = useRemote(read);
  const reload = () => owners.run(read, 'Could not read modules');
  const { draft: handoff, clear } = useOwnerDraft(projectId, useLocation().params.get('protect'));

  return <>
    {owners.failed && <div><OwnerSurface variant="inline" {...owners.failed} /><Button size="sm" onClick={reload}>Retry</Button></div>}
    {owners.value ? <OwnerList saved={owners.value} disabled={!online} handoff={handoff} onHandoffDone={clear}
      onDraft={async () => {
        const result = await call({ op: 'draftOwners' });
        if (!('hasCode' in result)) throw new Error('Expected a draft list of modules.');
        return result;
      }}
      onPreview={async (proposal, cursor) => {
        try {
          const result = await call({ op: 'previewOwners', ...proposal, ...(cursor && { cursor }) });
          if (!('impacted' in result)) throw new Error('Expected a module preview.');
          return result;
        } catch (error) {
          void reload();
          throw error;
        }
      }}
      onLookup={async (id, cursor) => {
        const result = await call({ op: 'lookupOwner', id, ...(cursor && { cursor }) });
        if (!('sites' in result)) throw new Error('Expected outside uses.');
        return result;
      }}
      onSave={async proposal => {
        try {
          const saved = await list({ op: 'saveOwners', ...proposal });
          await owners.run(async () => saved);
        } catch (error) {
          // A target change can arrive as an ordinary engine failure. Refresh without remounting the sheet.
          void reload();
          if (error instanceof RpcFailure && rawTextOf(error) === 'Missing or invalid module path') {
            throw new Error('A module path is missing or invalid. Check that each file or folder is committed.');
          }
          throw error;
        }
      }}
    /> : !owners.failed && <Skeleton className="h-32 w-full" />}
  </>;
}

/** Advanced: backups, the engine, and removing the project. */
function Advanced({ projectId }: { readonly projectId: string }) {
  return (
    <>
      <Backups projectId={projectId} />
      <EngineAndDanger projectId={projectId} />
    </>
  );
}

/** Restarting the project's engine, and removing the project from Relay; once removed, the app's redirect replaces this page with Home. */
function EngineAndDanger({ projectId }: { readonly projectId: string }) {
  const socket = useTransport();
  const path = useLastReady(useView({ name: 'projects' }))?.projects.find((project) => project.projectId === projectId)?.path ?? null;
  const [outcome, setOutcome] = useState<ActionOutcome | null>(null);
  const [restarting, setRestarting] = useState(false);
  const [removing, setRemoving] = useState<RemoveTarget | null>(null);
  const restart = () => {
    setRestarting(true);
    setOutcome(null);
    socket
      .call('global.projects.restartEngine', { projectId })
      .then(() => setOutcome({ ok: true, text: 'Engine restarted' }), (error: unknown) => setOutcome({ prefix: 'Restart failed', surface: describeSurface(error) }))
      .finally(() => setRestarting(false));
  };
  return (
    <>
      <SettingGroup title="Engine">
        <SettingRow label="Restart engine" hint={<>Running work picks up again after<Outcome outcome={outcome} /></>}>
          <Button size="sm" loading={restarting} disabled={restarting} onClick={restart}>{restarting ? 'Restarting…' : 'Restart'}</Button>
        </SettingRow>
      </SettingGroup>
      <div className="rounded-lg border border-destructive/40 px-3 pb-1.5 pt-1">
        <SettingGroup title="Danger zone">
          <SettingRow label="Remove project" hint="You choose whether its files go too">
            <Button size="sm" variant="danger" disabled={restarting} onClick={() => setRemoving({ projectId, path })}>Remove…</Button>
          </SettingRow>
        </SettingGroup>
      </div>
      <RemoveProjectDialog target={removing} onClose={() => setRemoving(null)} />
    </>
  );
}
