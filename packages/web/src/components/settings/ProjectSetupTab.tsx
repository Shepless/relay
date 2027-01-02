import { type RenderedSurface, MAX_PROJECT_CHECKS, OS_LABELS, SETUP_ENV, type RpcOutput } from '@relay-v3/contract';
import { useMemo, useState, type ReactNode } from 'react';
import { describeSurface } from '../../transport/error';
import { useTransport } from '../../transport/react';
import { Button, IconButton } from '../relay/Button';
import { OwnerSurface } from '../relay/OwnerSurface';
import { Skeleton, Callout } from '../relay/Extras';
import { Input, Switch } from '../relay/Form';
import { EmptyState, FlatGroup, FlatList, FlatListRow } from '../relay/Panel';
import { StatusIcon } from '../relay/Status';
import { useDraft, useRemote } from '../SettingsPanel';
import { OsChips } from './OsChips';
import { dirtySections, draftOf, machineIsOff, problemsOf, ROOT_CWD, savePayload, type CheckRow, type MachineDraft, type SetupDraft } from './project-setup-draft';
import { SaveBar } from './SaveBar';
import { SettingGroup } from './SettingGroup';
import { SettingRow } from './SettingRow';
import { TagInput } from './TagInput';

type Tests = RpcOutput<'pipeline.tests'>;
const NO_CHECKS: readonly CheckRow[] = [];
const STANDING = { passing: { tone: 'completed', text: 'Passing' }, failing: { tone: 'failed', text: 'Failing' } } as const;

/** "Linux, macOS · 2 folders", or "Off" while nothing is set. */
export function machineSummary(machine: MachineDraft): string {
  if (machineIsOff(machine)) return 'Off';
  const systems = machine.os.length === 0 ? 'Any system' : machine.os.map((os) => OS_LABELS[os]).join(', ');
  return machine.path.length === 0 ? systems : `${systems} · ${machine.path.length} ${machine.path.length === 1 ? 'folder' : 'folders'}`;
}

const Problem = ({ text }: { readonly text: string | undefined }) => (text ? <p role="alert" className="m-0 pb-2 text-[13px] text-destructive">{text}</p> : null);

function WorkspaceSetup({ draft, problem, onChange }: { readonly draft: SetupDraft; readonly problem: string | undefined; readonly onChange: (text: string) => void }) {
  return (
    <SettingGroup title="Workspace setup" dirty={false} actions={<span className="text-xs text-muted-foreground">Optional</span>}>
      <SettingRow stacked label="Command" hint={<>Runs in each new working copy. Can use <code>${SETUP_ENV.workspacePath}</code>, <code>${SETUP_ENV.projectRoot}</code> (this computer only) and <code>${SETUP_ENV.toolsDir}</code>.</>}>
        <Input code aria-label="Workspace setup command" placeholder="npm ci" invalid={problem !== undefined} className="w-full" value={draft.workspaceCommand} onChange={(event) => onChange(event.currentTarget.value)} />
      </SettingRow>
      <Problem text={problem} />
    </SettingGroup>
  );
}

function CheckRows({ checks, onChange }: { readonly checks: readonly CheckRow[]; readonly onChange: (next: readonly CheckRow[]) => void }) {
  const edit = (at: number, next: CheckRow) => onChange(checks.map((each, index) => (index === at ? next : each)));
  return (
    <FlatList aria-label="Checks">
      {checks.map((row, at) => (
        <FlatListRow key={at} className="before:left-4 hover:bg-transparent focus-within:bg-transparent md:before:left-3">
          <div className="grid min-h-12 min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-2 px-4 py-3 md:flex md:px-3 md:py-2">
            <Input code icon="folder" aria-label="Check folder" placeholder={ROOT_CWD} className="col-span-full w-full md:w-40 md:shrink-0" value={row.cwd} onChange={(event) => edit(at, { ...row, cwd: event.currentTarget.value })} />
            <Input code aria-label="Check name" placeholder="static" title="Optional short name, used to pick this check in a workflow step" className="col-span-full w-full md:w-28 md:shrink-0" value={row.name ?? ''} onChange={(event) => edit(at, { ...row, name: event.currentTarget.value })} />
            <Input code aria-label="Check command" placeholder="npm run check" className="min-w-0 flex-1" value={row.command} onChange={(event) => edit(at, { ...row, command: event.currentTarget.value })} />
            <IconButton icon="trash-2" label="Remove check" size="sm" onClick={() => onChange(checks.filter((_, index) => index !== at))} />
          </div>
        </FlatListRow>
      ))}
    </FlatList>
  );
}

interface ChecksProps {
  readonly tests: Tests | null;
  readonly checks: readonly CheckRow[];
  readonly problem: string | undefined;
  readonly dirty: boolean;
  readonly busy: boolean;
  readonly running: boolean;
  readonly onChange: (next: readonly CheckRow[]) => void;
  readonly onRun: () => void;
  readonly onParallel: (enabled: boolean) => void;
}

function RunActions({ tests, dirty, busy, running, onRun }: Pick<ChecksProps, 'tests' | 'dirty' | 'busy' | 'running' | 'onRun'>) {
  const saved = tests?.checks.length ?? 0;
  const standing = tests === null || saved === 0 || tests.standing === 'unknown' ? null : STANDING[tests.standing];
  return (
    <>
      {standing && <span className="inline-flex items-center gap-1.5 text-xs font-medium whitespace-nowrap"><StatusIcon tone={standing.tone} size={14} />{standing.text}</span>}
      <Button size="sm" icon="play" loading={running} disabled={saved === 0 || dirty || busy} onClick={onRun}>{running ? 'Running…' : saved > 1 ? 'Run all' : 'Run check'}</Button>
    </>
  );
}

function ChecksGroup({ tests, checks, problem, dirty, busy, running, onChange, onRun, onParallel }: ChecksProps) {
  const folders = new Set(checks.map(({ cwd }) => cwd.trim() || ROOT_CWD).filter((cwd) => cwd !== ROOT_CWD)).size;
  const actions = <RunActions tests={tests} dirty={dirty} busy={busy} running={running} onRun={onRun} />;
  return (
    <FlatGroup label="Checks" count={checks.length > 0 ? checks.length : undefined} className="max-md:-mx-4" actions={actions}>
      {checks.length === 0 ? <div className="max-md:px-4"><EmptyState size="inline" description="No checks configured. Add a check to get started." /></div> : <CheckRows checks={checks} onChange={onChange} />}
      <div className="flex flex-wrap items-center gap-2 pt-2.5 max-md:px-4">
        <Button size="sm" variant="ghost" icon="plus" disabled={checks.length >= MAX_PROJECT_CHECKS} onClick={() => onChange([...checks, { cwd: '', command: '' }])}>Add check</Button>
      </div>
      {checks.length > 0 && <p className="m-0 pt-1 text-xs text-muted-foreground max-md:px-4">Names are optional. A workflow step can run just the checks with the names it picks.</p>}
      <Problem text={problem} />
      {tests !== null && folders > 1 && (
        <div className="mt-2 flex min-h-11 items-center justify-between gap-3 max-md:px-4">
          <span className="label">Run folders in parallel</span>
          <Switch aria-label="Run folders in parallel" checked={tests.parallel.enabled} disabled={busy} onCheckedChange={onParallel} />
        </div>
      )}
    </FlatGroup>
  );
}

function LocalFiles({ draft, problem, onChange }: { readonly draft: SetupDraft; readonly problem: string | undefined; readonly onChange: (next: string[]) => void }) {
  return (
    <SettingGroup title="Local files to copy" actions={<span className="text-xs text-muted-foreground">Optional</span>}>
      <SettingRow stacked label="Files" hint="Gitignored files copied from your main folder. Also sent to paired computers. Never overwrites tracked files.">
        <TagInput aria-label="Local files to copy" placeholder=".env" value={draft.localFiles} onChange={onChange} />
      </SettingRow>
      <Problem text={problem} />
    </SettingGroup>
  );
}

/** Which saved computers can take the project's work; shown only while machine setup is saved. */
function Computers({ setup }: { readonly setup: RpcOutput<'project.setup'> }) {
  if (setup.machine === null) return null;
  if (setup.machines.length === 0) {
    return <Callout icon="triangle-alert" title="No connected computer matches" description={setup.problem ?? 'Connect a computer that fits the systems chosen above.'} />;
  }
  return <p className="m-0 text-[13px] text-muted-foreground">Compatible computers: {setup.machines.map((each) => each.name).join(', ')}</p>;
}

interface MachineProps { readonly draft: SetupDraft; readonly setup: RpcOutput<'project.setup'>; readonly problem: string | undefined; readonly onChange: (next: MachineDraft) => void }

function MachineSetup({ draft, setup, problem, onChange }: MachineProps) {
  const [open, setOpen] = useState(!machineIsOff(draft.machine));
  const { machine } = draft;
  return (
    <FlatGroup variant="bar" label="Machine setup" expanded={open} onToggle={() => setOpen(!open)} actions={<span className="text-xs text-muted-foreground tabular-nums">{machineSummary(machine)}</span>}>
      {open && (
        <div className="flex min-w-0 flex-col px-1">
          <SettingRow stacked label="Command" hint={<>Installs tools once per computer into <code>${SETUP_ENV.toolsDir}</code>.</>}>
            <Input code aria-label="Machine setup command" placeholder="bash scripts/install-tools.sh" invalid={problem !== undefined} className="w-full" value={machine.command} onChange={(event) => onChange({ ...machine, command: event.currentTarget.value })} />
          </SettingRow>
          <SettingRow stacked label="PATH folders" hint="Folders under the tools folder put on PATH, first wins.">
            <TagInput aria-label="PATH folders" prefix={`$${SETUP_ENV.toolsDir}/`} placeholder="bin" value={machine.path} onChange={(path) => onChange({ ...machine, path })} />
          </SettingRow>
          <SettingRow label="Runs on" hint="None picked means any">
            <OsChips value={machine.os} onChange={(os) => onChange({ ...machine, os })} />
          </SettingRow>
          <Problem text={problem} />
          <Computers setup={setup} />
        </div>
      )}
    </FlatGroup>
  );
}

type Remote<T> = ReturnType<typeof useRemote<T>>;
const NO_SETUP = { machine: null, workspaceCommand: null, localFiles: [] } as const;

function Loaded({ projectId, setup, tests, onRun, onParallel, running, busy }: {
  readonly projectId: string; readonly setup: Remote<RpcOutput<'project.setup'>>; readonly tests: Remote<Tests>;
  readonly onRun: () => void; readonly onParallel: (enabled: boolean) => void; readonly running: boolean; readonly busy: boolean;
}) {
  const socket = useTransport();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<RenderedSurface | undefined>();
  // Setup and checks keep separate drafts: a fresh answer for one (a partial save, a check run) never wipes unsaved edits to the other.
  const savedSetup = useMemo(() => draftOf(setup.value ?? NO_SETUP, NO_CHECKS), [setup.value]);
  const savedChecks = tests.value?.checks ?? NO_CHECKS;
  const [setupDraft, setSetupDraft] = useDraft(savedSetup);
  const [checks, setChecks] = useDraft(savedChecks);
  const saved: SetupDraft = { ...savedSetup, checks: savedChecks };
  const draft: SetupDraft = { ...setupDraft, checks };
  const dirty = dirtySections(saved, draft);
  const problems = problemsOf(draft);
  const invalid = Object.keys(problems).length > 0;
  const edit = (patch: Partial<Omit<SetupDraft, 'checks'>>) => { setError(undefined); setSetupDraft({ ...setupDraft, ...patch }); };
  const editChecks = (next: readonly CheckRow[]) => { setError(undefined); setChecks(next); };
  // Save errors show only on the Save bar; each answer is committed as it lands, so a later failure keeps what already saved.
  const save = async () => {
    const payload = savePayload(saved, draft);
    setSaving(true);
    setError(undefined);
    try {
      if (payload.setup !== null) {
        const next = await socket.call('project.setup', payload.setup, projectId);
        await setup.run(() => Promise.resolve(next));
      }
      if (payload.checks !== null) {
        const next = await socket.call('pipeline.tests', { op: 'set', checks: [...payload.checks] }, projectId);
        await tests.run(() => Promise.resolve(next));
      }
    } catch (cause) {
      setError(describeSurface(cause));
    } finally {
      setSaving(false);
    }
  };
  const setupValue = setup.value;
  return (
    <>
      <WorkspaceSetup draft={draft} problem={problems['Workspace setup']} onChange={(workspaceCommand) => edit({ workspaceCommand })} />
      <ChecksGroup tests={tests.value} checks={checks} problem={problems.Checks} dirty={dirty.includes('Checks')} busy={busy} running={running} onChange={editChecks} onRun={onRun} onParallel={onParallel} />
      <LocalFiles draft={draft} problem={problems['Local files']} onChange={(localFiles) => edit({ localFiles })} />
      {setupValue !== null && <MachineSetup draft={draft} setup={setupValue} problem={problems['Machine setup']} onChange={(machine) => edit({ machine })} />}
      <SaveBar sections={dirty} saving={saving} invalid={invalid} error={error} onSave={() => void save()} onDiscard={() => { setError(undefined); setSetupDraft(savedSetup); setChecks(savedChecks); }} />
    </>
  );
}

/** The Setup tab of Project Settings: workspace setup, checks, local files and machine setup under one Save bar. */
export function ProjectSetupTab({ projectId }: { readonly projectId: string }): ReactNode {
  const socket = useTransport();
  const setup = useRemote(() => socket.call('project.setup', { op: 'get' }, projectId));
  const tests = useRemote(() => socket.call('pipeline.tests', { op: 'get' }, projectId));
  const [running, setRunning] = useState(false);
  const failed = setup.failed ?? tests.failed;
  if (setup.value === null || tests.value === null) {
    return failed !== null
      ? <OwnerSurface variant="inline" {...failed} />
      : <div role="status" aria-busy="true" aria-label="Loading setup" className="flex flex-col gap-3"><Skeleton className="h-9 w-full" /><Skeleton className="h-24 w-full" /></div>;
  }
  const value = tests.value;
  // Run and the switch keep the saved checks' identity, so neither resets the checks draft.
  const runAll = () => { setRunning(true); void tests.run(async () => ({ ...(await socket.call('pipeline.tests', { op: 'run' }, projectId)), checks: value.checks }), 'The check could not run').finally(() => setRunning(false)); };
  const setParallel = (enabled: boolean) => void tests.run(async () => ({ ...value, parallel: (await socket.call('pipeline.tests', { op: 'setParallel', enabled }, projectId)).parallel }));
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <Loaded projectId={projectId} setup={setup} tests={tests} running={running} busy={tests.busy} onRun={runAll} onParallel={setParallel} />
      {failed !== null && <OwnerSurface variant="inline" {...failed} />}
    </div>
  );
}
