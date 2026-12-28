import { formatCheckLabel, MAX_PROJECT_CHECKS, previewHostUrl, projectDisplayName, PROJECT_ICON_MIMES, type RpcInput, type RpcOutput } from '@relay-v3/contract';
import { Fragment, useRef, useState, type ReactNode } from 'react';
import { RetentionSelect } from '../components/CleanupSheet';
import { ProjectPipelinePanel } from '../components/ProjectPipelinePanel';
import { Monogram } from '../components/relay/Badge';
import { RemoveProjectDialog, type RemoveTarget } from '../components/RemoveProjectDialog';
import { AuditScheduleControl, scheduleText } from '../components/architecture/AuditScheduleControl';
import { Button, IconButton } from '../components/relay/Button';
import { Input, Switch } from '../components/relay/Form';
import { Icon, type IconName } from '../components/relay/Icon';
import { EmptyState, FlatGroup, FlatList, FlatListRow } from '../components/relay/Panel';
import { PageHeader } from '../components/relay/Shell';
import { StatusIcon } from '../components/relay/Status';
import { MobileTabBar, Tabs } from '../components/relay/Tabs';
import { Page } from '../components/relay/Templates';
import { Skeleton, TextLink } from '../components/relay/Extras';
import { Text } from '../components/relay/Layout';
import { useDraft, useRemote } from '../components/SettingsPanel';
import { ErrorNote } from '../components/relay/ErrorNote';
import { navigate, projectHref, useLocation } from '../layouts/nav';
import { useLastReady, useRetryView, useTransport, useView } from '../transport/react';
import { cn } from '../ui/cn';
import { ConfirmModal } from '../ui/modal';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';
import { messageOf } from '../transport/error';

type Tab = 'general' | 'pipeline' | 'engine';
type Tests = RpcOutput<'pipeline.tests'>;
const ROOT_CWD = '.';
type Backup = RpcOutput<'global.projects.backups'>['backups'][number];

/** `short` is the phone label: the full engine label would overflow the touch tabs at 390px. */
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
  const tabs = <Tabs items={TABS.map(({ value, label, short }) => ({ value, label: phone ? short : label }))} value={tab} onValueChange={choose} variant={phone ? 'touch' : 'bar'} />;
  return (
    <>
      <PageHeader title="Project settings" tabs={phone ? undefined : tabs} meta={phone ? 'Saved' : <><span className="truncate">{scope}</span><span aria-hidden className="shrink-0">·</span><span className="shrink-0">Saved</span></>} />
      {phone && <MobileTabBar>{tabs}</MobileTabBar>}
      <Page width="narrow" gap={4}>
        {phone && <Text variant="small" muted>{scope}</Text>}
        {tab === 'general' && <Fragment key={projectId}><ProjectDefaults projectId={projectId} /><Checks projectId={projectId} /></Fragment>}
        {tab === 'pipeline' && <ProjectPipelinePanel key={projectId} projectId={projectId} />}
        {tab === 'engine' && <Fragment key={projectId}><Backups projectId={projectId} /><EngineAndDanger projectId={projectId} /></Fragment>}
      </Page>
    </>
  );
}

/** Says these settings are this one project's, named from the host's projects view once it has arrived. */
function useProjectScope(projectId: string): string {
  const project = useLastReady(useView({ name: 'projects' }))?.projects.find((entry) => entry.projectId === projectId);
  return `Applies to ${project === undefined ? 'this project' : projectDisplayName(project.summary.title, project.path)} only`;
}

/** One static icon-led hairline row inside a `FlatList`: control sits inline on desktop and drops full-width below md when `stack`. */
function FlatSettingRow({ icon, iconClassName, label, description, control, stack = false, note }: {
  readonly icon: IconName;
  readonly iconClassName?: string;
  readonly label: string;
  readonly description?: ReactNode;
  readonly control: ReactNode;
  readonly stack?: boolean;
  readonly note?: ReactNode;
}) {
  return (
    <FlatListRow className="hover:bg-transparent focus-within:bg-transparent">
      <div className={cn('flex min-h-12 min-w-0 gap-3 px-4 py-3 md:flex-row md:items-center md:px-3 md:py-2', stack ? 'flex-col' : 'flex-wrap items-center')}>
        <span className={cn('flex w-5 shrink-0 justify-center text-muted-foreground', stack && 'max-md:hidden', iconClassName)}>
          <Icon name={icon} size={16} />
        </span>
        <div className="flex min-w-0 flex-1 flex-col">
          <span className="label">{label}</span>
          {description != null && <span className="small text-muted-foreground">{description}</span>}
        </div>
        <div className={cn('flex items-center gap-2', stack ? 'w-full md:w-auto md:shrink-0' : 'shrink-0')}>{control}</div>
      </div>
      {note}
    </FlatListRow>
  );
}

/** The map's switch, and while it is on, whether merges may re-check the code with AI. */
function ArchitectureDefaultRows({ projectId }: { readonly projectId: string }) {
  const socket = useTransport();
  const architecture = useRemote(() => socket.call('architecture.get', {}, projectId));
  const view = architecture.value;
  const toggle = (label: string, checked: boolean, op: 'setEnabled') => (
    <Switch
      aria-label={label}
      checked={checked}
      disabled={architecture.busy}
      onCheckedChange={(enabled) => void architecture.run(() => socket.call('architecture.act', { op, enabled }, projectId))}
    />
  );
  return (
    <>
      <FlatSettingRow
        icon="network"
        label="Architecture map"
        description="Maps your project's parts, conventions & trouble spots. Each merge refreshes the scan"
        control={view === null
          ? (architecture.busy ? <Skeleton className="h-5 w-9 rounded-full" /> : null)
          : toggle('Architecture map', view.enabled, 'setEnabled')}
        note={architecture.failed !== null ? <div className="px-4 pb-2.5 md:px-3"><ErrorNote {...architecture.failed} /></div> : null}
      />
      {view?.enabled && (
        <FlatSettingRow
          icon="refresh-cw"
          label="Deep audit schedule"
          stack
          description={`${scheduleText(view.schedule, view.nextRunAt)}. After your first Update map. Uses AI tokens`}
          control={(
            <AuditScheduleControl
              schedule={view.schedule}
              disabled={architecture.busy}
              onSave={(schedule) => architecture.run(() => socket.call('architecture.act', { op: 'setSchedule', schedule }, projectId))}
            />
          )}
        />
      )}
    </>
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

/** The project's display name, and the preview address that follows it on a host with a preview domain. */
function ProjectNameRow({ projectId }: { readonly projectId: string }) {
  const socket = useTransport();
  const { saved, addressOf } = useProjectNaming(projectId);
  const [draft, setDraft] = useDraft(saved ?? '');
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<{ readonly ok: boolean; readonly text: string } | null>(null);
  const address = addressOf(draft.trim());
  const locked = busy || saved === undefined;
  const save = async () => {
    setBusy(true);
    setOutcome(null);
    try {
      await socket.call('global.projects.rename', { projectId, name: draft });
      setOutcome({ ok: true, text: 'Name saved' });
    } catch (error) {
      setOutcome({ ok: false, text: `Not saved: ${messageOf(error)}` });
    } finally {
      setBusy(false);
    }
  };
  return (
    <FlatSettingRow
      icon="pen-line"
      stack
      label="Project name"
      description={<>Shown everywhere in Relay. The folder and repository keep their names.{address !== null && <span className="block break-all">Preview address: {address}</span>}</>}
      control={
        <form className="flex w-full items-center gap-2" onSubmit={(event) => { event.preventDefault(); void save(); }}>
          <Input aria-label="Project name" className="w-full md:w-56" value={draft} disabled={locked} onChange={(event) => { setDraft(event.target.value); setOutcome(null); }} />
          <Button size="sm" type="submit" loading={busy} disabled={locked || draft === saved}>Save</Button>
        </form>
      }
      note={outcome !== null ? (
        <p role={outcome.ok ? 'status' : 'alert'} className={cn('small px-4 pb-2.5 md:px-3', outcome.ok ? 'text-muted-foreground' : 'text-destructive')}>{outcome.text}</p>
      ) : null}
    />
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
  const [outcome, setOutcome] = useState<{ readonly ok: boolean; readonly text: string } | null>(null);
  const change = async (op: IconChange['op'], input: () => Promise<IconChange>) => {
    setBusy(op);
    setOutcome(null);
    try {
      const { iconUrl: next } = await socket.call('global.projects.setIcon', await input());
      const unchanged = op === 'detect' && next === iconUrl;
      setOutcome({ ok: true, text: unchanged ? 'No new icon found in the repository' : op === 'clear' ? 'Icon reset' : 'Icon saved' });
    } catch (error) {
      setOutcome({ ok: false, text: `Not saved: ${messageOf(error)}` });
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
    <FlatSettingRow
      icon="image"
      stack
      label="Project icon"
      description="Shown beside the project’s name. PNG, SVG, WebP, JPEG or ICO, up to 256 KB"
      control={<div className="flex flex-wrap items-center gap-2">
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
      </div>}
      note={outcome !== null ? (
        <p role={outcome.ok ? 'status' : 'alert'} className={cn('small px-4 pb-2.5 md:px-3', outcome.ok ? 'text-muted-foreground' : 'text-destructive')}>{outcome.text}</p>
      ) : null}
    />
  );
}

/** General's single-row defaults unified into one pure-flat hairline group. */
function ProjectDefaults({ projectId }: { readonly projectId: string }) {
  const view = useView({ name: 'projectWorkflows', projectId });
  const rows = useLastReady(view)?.workflows;
  const overrides = rows?.filter((row) => row.overridden).length;
  const inherited = rows?.filter((row) => row.scope === 'global').length;
  const location = useLocation();
  const socket = useTransport();
  const retention = useRemote(() => socket.call('files.settings', { op: 'get' }, projectId));
  const manage = () => navigate(projectHref(projectId, 'settings', {
    ...Object.fromEntries(location.params), workflowScope: 'project', settings: 'workflows',
  }));
  return (
    <FlatGroup label="Project defaults" className="max-md:-mx-4">
      <FlatList aria-label="Project defaults">
        <ProjectNameRow projectId={projectId} />
        <ProjectIconRow projectId={projectId} />
        <FlatSettingRow
          icon="workflow"
          label="Project workflows"
          description={view.status === 'error' ? <span role="alert">{view.message}</span> : rows === undefined
            ? <Skeleton className="h-4 w-36" />
            : <span className="tabular-nums">{overrides} {overrides === 1 ? 'override' : 'overrides'} · {inherited} inherited</span>}
          control={<Button size="sm" onClick={manage}>Manage</Button>}
        />
        <FlatSettingRow
          icon="file-text"
          label="House rules"
          description="Rules every agent follows. They live under Documents → House rules."
          control={<TextLink arrow onClick={() => navigate(projectHref(projectId, 'documents', { tab: 'rules' }))}>Edit in Documents</TextLink>}
        />
        <FlatSettingRow
          icon="eraser"
          stack
          label="Auto-clean unlinked screenshots & uploads after"
          description="Living Docs and files attached to active milestones or slices are never deleted."
          control={retention.value === null
            ? (retention.busy ? <Skeleton className="h-8 w-36" /> : null)
            : <RetentionSelect projectId={projectId} days={retention.value.retentionDays} offLabel="Off" onSaved={(retentionDays) => void retention.run(() => Promise.resolve({ retentionDays }))} />}
          note={retention.failed !== null ? <div className="px-4 pb-2.5 md:px-3"><ErrorNote {...retention.failed} /></div> : null}
        />
        <ArchitectureDefaultRows projectId={projectId} />
      </FlatList>
    </FlatGroup>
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
    <div className="mt-2 flex flex-wrap items-center gap-2 rounded-md bg-card px-3 py-2 text-xs leading-[18px] text-muted-foreground max-md:mx-4">
      <Icon name="search" size={14} className="shrink-0" />
      <span className="min-w-0 flex-1 break-words">
        Found in the repository: {detected.map((check, at) => <Fragment key={at}>{at > 0 && ', '}<code className="font-mono text-foreground">{formatCheckLabel(check)}</code></Fragment>)}
      </span>
      <Button size="sm" disabled={busy} onClick={onUse}>Use detected</Button>
    </div>
  );
}

/** One check: the folder it runs in (blank is the repository root), its command, and its removal. */
function CheckEditRow({ row, placeholder, onChange, onRemove }: { readonly row: CheckRow; readonly placeholder: string; readonly onChange: (row: CheckRow) => void; readonly onRemove: () => void }) {
  return (
    <FlatListRow className="before:left-4 hover:bg-transparent focus-within:bg-transparent md:before:left-3">
      <div className="grid min-h-12 min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-2 px-4 py-3 md:flex md:px-3 md:py-2">
        <Input code icon="folder" aria-label="Check folder" placeholder={ROOT_CWD} className="col-span-full w-full md:w-44 md:shrink-0" value={row.cwd} onChange={(event) => onChange({ ...row, cwd: event.currentTarget.value })} />
        <Input code aria-label="Check command" placeholder={placeholder} className="min-w-0 flex-1" value={row.command} onChange={(event) => onChange({ ...row, command: event.currentTarget.value })} />
        <IconButton icon="trash-2" label="Remove check" size="sm" onClick={onRemove} />
      </div>
    </FlatListRow>
  );
}

/** Add, Cancel and Save for the edited list, with the scope hint once there is more than one check. */
function CheckActions({ count, dirty, valid, busy, saving, onAdd, onCancel, onSave }: {
  readonly count: number; readonly dirty: boolean; readonly valid: boolean; readonly busy: boolean; readonly saving: boolean;
  readonly onAdd: () => void; readonly onCancel: () => void; readonly onSave: () => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2 pt-2.5 max-md:px-4">
      <Button size="sm" variant="ghost" icon="plus" disabled={count >= MAX_PROJECT_CHECKS} onClick={onAdd}>Add check</Button>
      {count > 1 && <Text muted variant="small" className="min-w-0 flex-1 basis-full md:basis-0">Slice builds and merges run root checks and changed subfolder checks (or all checks if shared files changed).</Text>}
      <span className="flex-1" />
      {dirty && <Button size="sm" variant="ghost" disabled={busy} onClick={onCancel}>Cancel</Button>}
      <Button size="sm" variant="primary" loading={saving} disabled={!dirty || !valid || busy} onClick={onSave}>Save</Button>
    </div>
  );
}

/** The calm baseline glyph + word and the button that runs every saved check. */
function CheckRun({ standing, count, disabled, running, onRun }: { readonly standing: ReturnType<typeof standingOf>; readonly count: number; readonly disabled: boolean; readonly running: boolean; readonly onRun: () => void }) {
  return (
    <>
      {standing && (
        <span className={cn('inline-flex shrink-0 items-center gap-1.5 text-xs font-medium whitespace-nowrap', standing.tone === 'failed' ? 'text-destructive' : 'text-foreground')}>
          <StatusIcon tone={standing.tone} size={14} />
          <span>{standing.text}</span>
        </span>
      )}
      <Button size="sm" icon="play" loading={running} disabled={disabled} onClick={onRun}>{running ? 'Running…' : count > 1 ? 'Run all' : 'Run check'}</Button>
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

/** Only two or more subfolders have anything to run side by side. */
const hasTwoFolders = (checks: readonly CheckRow[]): boolean => new Set(checks.map(({ cwd }) => cwd).filter((cwd) => cwd !== '.')).size > 1;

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
  // Only the switch's own state is taken from the answer: a fresh `checks` list would drop the owner's unsaved edits.
  const { value } = tests;
  const setParallel = (enabled: boolean) => value !== null && void tests.run(async () => ({ ...value, parallel: (await socket.call('pipeline.tests', { op: 'setParallel', enabled }, projectId)).parallel }));
  const setSandbox = (enabled: boolean) => value !== null && void tests.run(async () => ({ ...value, sandbox: (await socket.call('pipeline.tests', { op: 'setSandbox', enabled }, projectId)).sandbox }));
  const runAll = () => send('run', () => socket.call('pipeline.tests', { op: 'run' }, projectId), 'The check could not run');
  return (
    <FlatGroup
      label="Checks"
      count={saved.length > 0 ? saved.length : undefined}
      className="max-md:-mx-4"
      actions={<CheckRun standing={standing} count={saved.length} disabled={saved.length === 0 || editor.dirty || tests.busy} running={mode === 'run'} onRun={runAll} />}
    >
      <ChecksBody tests={tests} editor={editor} saving={mode === 'save'} saved={saved} detected={detected} onSave={save} />
      {value?.environment && <EnvironmentStatus environment={value.environment} />}
      {value !== null && <SandboxSwitch projectId={projectId} read={value.sandbox} busy={tests.busy} onChange={setSandbox} />}
      {value !== null && hasTwoFolders(saved) && <ParallelSwitch parallel={value.parallel} busy={tests.busy} onChange={setParallel} />}
    </FlatGroup>
  );
}

const OS_LABEL: Readonly<Record<string, string>> = { linux: 'Linux', darwin: 'macOS', win32: 'Windows' };

/** Where the project's committed tools file says it runs, which connected computers fit, and why none does or why the file is unusable. */
function EnvironmentStatus({ environment }: { readonly environment: NonNullable<Tests['environment']> }) {
  if (environment.status === 'invalid') {
    return <p role="alert" className="small mt-2 text-destructive max-md:px-4">The project&apos;s setup file cannot be used: {environment.reason}</p>;
  }
  const needs = [environment.os.map((os) => OS_LABEL[os] ?? os).join(' or '), environment.arch?.join(' or '), environment.requires?.length ? `labelled ${environment.requires.join(', ')}` : undefined];
  return (
    <div className="mt-2 flex flex-col gap-0.5 max-md:px-4">
      <span className="label">Runs on</span>
      <span className="caption text-muted-foreground">{needs.filter(Boolean).join(' · ')}</span>
      <span className={cn('caption', environment.problem === undefined ? 'text-muted-foreground' : 'text-destructive')}>
        {environment.problem ?? `Matching now: ${environment.machines.map(({ name }) => name).join(', ')}`}
      </span>
    </div>
  );
}

/** Whether separate folders' checks run side by side. */
function ParallelSwitch({ parallel, busy, onChange }: { readonly parallel: Tests['parallel']; readonly busy: boolean; readonly onChange: (enabled: boolean) => void }) {
  return (
    <div className="mt-2 flex min-h-11 items-center justify-between gap-3 max-md:px-4">
      <span className="flex min-w-0 flex-col">
        <span className="label">Run folders side by side</span>
        {!parallel.enabled && parallel.collisions > 1 && <span className="caption text-muted-foreground">Turned off after checks twice failed only when run together.</span>}
      </span>
      <Switch aria-label="Run folders side by side" checked={parallel.enabled} disabled={busy} onCheckedChange={onChange} />
    </div>
  );
}

/**
 * Whether delivery jobs run in a safety box: it follows the live `sandbox` view, so a change from Lead or another screen
 * shows at once. Only a live value can be changed: until the view first arrives `read` is shown, and once the server
 * ends the view (an engine restart) the last value may be stale, so the switch waits, disabled, for a retried one.
 */
function SandboxSwitch({ projectId, read, busy, onChange }: { readonly projectId: string; readonly read: boolean; readonly busy: boolean; readonly onChange: (enabled: boolean) => void }) {
  const ref = { name: 'sandbox', projectId } as const;
  const entry = useView(ref);
  const retry = useRetryView(ref);
  const live = entry.status === 'ready' ? entry.value.enabled : null;
  return (
    <div className="mt-2 flex min-h-11 items-center justify-between gap-3 max-md:px-4">
      <span className="flex min-w-0 flex-col">
        <span className="label">Run jobs in a safety box</span>
        <span className="caption text-muted-foreground">On computers that support it, delivery jobs cannot see your Home folder, other projects or Relay&apos;s databases. On computers that do not, jobs run as usual. It is not a network wall: jobs can still reach services on your network. Each computer&apos;s support shows on the Workers screen.</span>
        {entry.status === 'error' && (
          <span role="alert" className="caption mt-1 flex flex-wrap items-center gap-2 text-destructive">
            Can&apos;t show whether this is on right now.
            <Button size="sm" onClick={retry}>Try again</Button>
          </span>
        )}
      </span>
      <Switch aria-label="Run jobs in a safety box" checked={live ?? read} disabled={busy || live === null} onCheckedChange={onChange} />
    </div>
  );
}

/** Loading shimmer, check rows (or inline empty state), detected strip, and any error. */
function ChecksBody({ tests, editor, saving, saved, detected, onSave }: {
  readonly tests: ReturnType<typeof useRemote<Tests>>;
  readonly editor: ReturnType<typeof useCheckDraft>;
  readonly saving: boolean;
  readonly saved: readonly CheckRow[];
  readonly detected: readonly CheckRow[];
  readonly onSave: (checks: readonly CheckRow[]) => void;
}) {
  return (
    <>
      {tests.value === null ? (tests.busy && (
        <div role="status" aria-busy="true" aria-label="Loading checks" className="px-4 py-2 md:px-0">
          <Skeleton className="h-9 w-full" />
        </div>
      )) : (
        <CheckList editor={editor} placeholder={tests.value.detectedCommand ?? 'npm run check'} busy={tests.busy} saving={saving} onSave={() => onSave(editor.draft)} />
      )}
      {detected.length > 0 && !sameChecks(detected, saved) && <DetectedChecks detected={detected} busy={tests.busy} onUse={() => onSave(detected)} />}
      {tests.failed !== null && <div className="mt-2 max-md:px-4"><ErrorNote {...tests.failed} /></div>}
    </>
  );
}

/** The rows (or the empty line) and the actions under them. */
function CheckList({ editor, placeholder, busy, saving, onSave }: { readonly editor: ReturnType<typeof useCheckDraft>; readonly placeholder: string; readonly busy: boolean; readonly saving: boolean; readonly onSave: () => void }) {
  return (
    <>
      {editor.draft.length === 0 ? (
        <div className="max-md:px-4">
          <EmptyState size="inline" description="No checks configured. Add a check or use what Relay detected below." />
        </div>
      ) : (
        <FlatList aria-label="Checks">
          {editor.draft.map((row, at) => (
            <CheckEditRow key={at} row={row} placeholder={placeholder} onChange={(next) => editor.change(at, next)} onRemove={() => editor.remove(at)} />
          ))}
        </FlatList>
      )}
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
      <FlatGroup
        label="Backups"
        count={backups.value !== null ? list.length : undefined}
        className="max-md:-mx-4"
        actions={<Button size="sm" icon="archive" loading={creating} disabled={backups.busy} onClick={create}>{creating ? 'Backing up…' : 'Backup now'}</Button>}
      >
        {backups.value === null && backups.busy && (
          <div role="status" aria-busy="true" aria-label="Loading backups" className="px-4 py-2 md:px-0">
            <Skeleton className="h-12 w-full" />
          </div>
        )}
        {backups.value !== null && list.length === 0 && (
          <div className="max-md:px-4">
            <EmptyState size="inline" description="No backups yet" />
          </div>
        )}
        {list.length > 0 && (
          <FlatList aria-label="Backups">
            {list.map((backup) => (
              <FlatListRow key={backup.id} className="group/backup">
                <div className="flex min-h-12 min-w-0 items-center gap-3 px-4 py-2 md:min-h-11 md:px-3">
                  <span className="flex w-5 shrink-0 justify-center text-muted-foreground">
                    <Icon name="archive" size={16} />
                  </span>
                  <div className="flex min-w-0 flex-1 flex-col">
                    <span className="label truncate tabular-nums">{when(backup.at)}</span>
                    <span className="caption tabular-nums text-muted-foreground">{size(backup.bytes)}</span>
                  </div>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={backups.busy}
                    className="transition-opacity pointer-fine:opacity-0 pointer-fine:group-hover/backup:opacity-100 pointer-fine:group-focus-within/backup:opacity-100"
                    onClick={() => setRestoring(backup)}
                  >
                    Restore
                  </Button>
                </div>
              </FlatListRow>
            ))}
          </FlatList>
        )}
        {backups.failed !== null && <div className="mt-2 max-md:px-4"><ErrorNote {...backups.failed} /></div>}
      </FlatGroup>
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

/** Restarting the project's engine, and removing the project from Relay; once removed, the app's redirect replaces this page with Home. */
function EngineAndDanger({ projectId }: { readonly projectId: string }) {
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
      <FlatGroup label="Engine & danger zone" className="max-md:-mx-4">
        <FlatList aria-label="Engine & danger zone">
          <FlatSettingRow
            icon="refresh-cw"
            label="Restart engine"
            description="Running work resumes after the restart"
            control={<Button size="sm" loading={restarting} disabled={restarting} onClick={restart}>{restarting ? 'Restarting…' : 'Restart'}</Button>}
            note={outcome !== null ? (
              <p role={outcome.ok ? 'status' : 'alert'} aria-live="polite" className={cn('px-4 pb-2.5 text-sm md:px-3', outcome.ok ? 'text-muted-foreground' : 'text-destructive')}>{outcome.text}</p>
            ) : null}
          />
          <FlatSettingRow
            icon="trash-2"
            iconClassName="text-destructive"
            label="Remove this project from Relay"
            description="You choose whether its files are deleted too"
            control={<Button size="sm" variant="danger" disabled={restarting} onClick={() => setRemoving({ projectId, path })}>Remove</Button>}
          />
        </FlatList>
      </FlatGroup>
      <RemoveProjectDialog target={removing} onClose={() => setRemoving(null)} />
    </>
  );
}
