import type { RpcOutput } from '@relay-v3/contract';
import { Fragment, useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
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
import { Switch } from '../ui/switch';
import { Textarea } from '../ui/textarea';

type Tab = 'general' | 'recipes' | 'engine';
type Recipe = RpcOutput<'release.recipe'>['recipe'];
type Tests = RpcOutput<'pipeline.tests'>;
type Recipes = RpcOutput<'release.recipe'>;
type Kind = Recipe['kind'];
type Settings = RpcOutput<'release.settings'>['settings'];
type Backup = RpcOutput<'global.projects.backups'>['backups'][number];

const TABS: readonly { readonly value: Tab; readonly label: string }[] = [{ value: 'general', label: 'General' }, { value: 'recipes', label: 'Recipes' }, { value: 'engine', label: 'Backups & Engine' }];
const KINDS: readonly { readonly value: Kind; readonly label: string }[] = [{ value: 'none', label: 'None' }, { value: 'tag', label: 'Tag' }, { value: 'command', label: 'Command' }, { value: 'registry', label: 'Registry' }];
/** The recipe a kind starts from when it is chosen: its fields empty, so Save waits until they are filled. */
const BLANK: Readonly<Record<Kind, Recipe>> = { none: { kind: 'none' }, tag: { kind: 'tag' }, command: { kind: 'command', command: '' }, registry: { kind: 'registry', registry: '', image: '' } };
const STANDING = { passing: { variant: 'success', text: 'Passing' }, failing: { variant: 'destructive', text: 'Failing' } } as const;

const messageOf = (failure: unknown): string => (failure instanceof Error ? failure.message : String(failure));
const filled = (text: string | undefined): boolean => (text ?? '').trim() !== '';

/** One project's settings in four tabs: General (house rules, checks), Recipes (release, preview), Triggers and Backups & Engine. */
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
      {tab === 'recipes' && <Fragment key={projectId}><Releases projectId={projectId} /><PreviewRecipe projectId={projectId} /></Fragment>}
      {tab === 'engine' && <Fragment key={projectId}><Backups projectId={projectId} /><Engine projectId={projectId} onRemoved={onRemoved} /></Fragment>}
    </div>
  );
}

/** A titled card; `aside` sits right of the title (a Save, a badge, a link). */
function Panel({ title, aside, children }: { readonly title: string; readonly aside?: ReactNode; readonly children: ReactNode }) {
  return (
    <Card role="region" aria-label={title} className="gap-0 overflow-hidden py-0">
      <div className="flex min-w-0 items-center gap-3 px-3.5 py-3.5 sm:px-5">
        <h2 className="flex-1 text-sm font-semibold">{title}</h2>
        {aside}
      </div>
      {children}
    </Card>
  );
}

const Skeleton = () => <div className="h-6 w-32 animate-pulse rounded bg-muted" />;
/** What stands in a control's place before its value is read: a grey bar, or nothing once the read failed (its error says why). */
const waiting = (remote: { readonly busy: boolean }) => (remote.busy ? <Skeleton /> : null);
const Failure = ({ text }: { readonly text: string | null }) => (text === null ? null : <p role="alert" className="border-t px-3.5 py-3 text-sm text-destructive sm:px-5">{text}</p>);
const Saving = ({ dirty, busy, onSave }: { readonly dirty: boolean; readonly busy: boolean; readonly onSave: () => void }) => (
  <Button size="sm" disabled={!dirty || busy} onClick={onSave}>{busy ? 'Saving…' : 'Save'}</Button>
);

interface Remote<T> {
  /** What the server last answered; null while it is read. */
  readonly value: T | null;
  readonly busy: boolean;
  readonly error: string | null;
  /** Sends a change; its answer becomes the value, a refusal keeps the value and says why. Resolves to whether it went through. */
  readonly run: (commit: () => Promise<T>, failure?: string) => Promise<boolean>;
}

/** A value read once from the server and changed only by an explicit action, so the screen never shows what was not confirmed. */
function useRemote<T>(read: () => Promise<T>): Remote<T> {
  const [state, setState] = useState<{ readonly value: T | null; readonly busy: boolean; readonly error: string | null }>({ value: null, busy: false, error: null });
  const live = useRef(true);
  /** Bumped by every request and every unmount: only the latest request's answer is shown. */
  const seq = useRef(0);
  const run = useCallback(async (commit: () => Promise<T>, failure = 'Not saved') => {
    const id = ++seq.current;
    const current = () => live.current && id === seq.current;
    setState((state) => ({ ...state, busy: true, error: null }));
    try {
      const value = await commit();
      if (current()) setState({ value, busy: false, error: null });
      return true;
    } catch (error) {
      if (current()) setState((state) => ({ ...state, busy: false, error: `${failure}: ${messageOf(error)}` }));
      return false;
    }
  }, []);
  const first = useRef(read);
  useEffect(() => {
    live.current = true;
    void run(first.current, 'Could not read');
    return () => {
      live.current = false;
      seq.current += 1;
    };
  }, [run]);
  return { ...state, run };
}

/** The owner's edit of a saved value; a new saved value (a load, a save) replaces it. */
function useDraft<T>(saved: T): [T, (next: T) => void] {
  const [draft, setDraft] = useState(saved);
  const [shown, setShown] = useState(saved);
  if (shown !== saved) {
    setShown(saved);
    setDraft(saved);
  }
  return [draft, setDraft];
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

/** Whether two recipes say the same, field by field (key order aside). */
function sameRecipe(a: Recipe, b: Recipe): boolean {
  if (a.kind === 'command' && b.kind === 'command') return a.command === b.command;
  if (a.kind === 'registry' && b.kind === 'registry') return a.registry === b.registry && a.image === b.image && (a.dockerfile ?? '') === (b.dockerfile ?? '') && (a.context ?? '') === (b.context ?? '');
  return a.kind === b.kind;
}

/** A recipe whose kind's required fields are filled; the optional Dockerfile and build context are dropped when blank. */
function ready(recipe: Recipe): Recipe | null {
  if (recipe.kind === 'command') return filled(recipe.command) ? { kind: 'command', command: recipe.command.trim() } : null;
  if (recipe.kind !== 'registry') return recipe;
  if (!filled(recipe.registry) || !filled(recipe.image)) return null;
  const dockerfile = recipe.dockerfile?.trim() ?? '';
  const context = recipe.context?.trim() ?? '';
  return { kind: 'registry', registry: recipe.registry.trim(), image: recipe.image.trim(), ...(dockerfile === '' ? {} : { dockerfile }), ...(context === '' ? {} : { context }) };
}

/** Whether the recipe shown is what the repository suggests (and says something) rather than the owner's saved one. */
const isSuggestion = (recipe: Recipes | null): boolean => recipe?.source === 'detected' && recipe.recipe.kind !== 'none';
/** Whether Save is on: the owner edited the recipe, or it is a suggestion with nothing wrong to accept as it stands. */
const savable = (recipe: Recipes | null, edited: boolean): boolean => edited || (isSuggestion(recipe) && (recipe?.problem ?? null) === null);

/** Why the recipe cannot ship as it stands, and, until the owner edits it, why Save stays off. */
function RecipeProblem({ problem, edited }: { readonly problem: string | null; readonly edited: boolean }) {
  return (
    <>
      <Failure text={problem} />
      {problem !== null && !edited && <p className="px-3.5 pb-3 text-xs text-muted-foreground sm:px-5">Save is off until the recipe is edited to fix this.</p>}
    </>
  );
}

function Releases({ projectId }: { readonly projectId: string }) {
  const socket = useTransport();
  const recipe = useRemote(() => socket.call('release.recipe', { op: 'get' }, projectId));
  const [draft, setDraft] = useDraft<Recipe>(recipe.value?.recipe ?? BLANK.none);
  const next = ready(draft);
  const dirty = recipe.value !== null && next !== null && !sameRecipe(next, recipe.value.recipe);
  // A suggested recipe is accepted by saving it as it stands; one with a problem waits for an edit that fixes it.
  const save = () => next !== null && void recipe.run(() => socket.call('release.recipe', { op: 'save', recipe: next }, projectId));
  return (
    <Panel title="Releases" aside={<>{isSuggestion(recipe.value) && <Badge variant="secondary">Auto-detected</Badge>}<Saving dirty={savable(recipe.value, dirty) && next !== null} busy={recipe.busy} onSave={save} /></>}>
      <SettingRow label="Releases by">
        {recipe.value === null ? waiting(recipe) : <ButtonGroup label="Releases by" options={KINDS} value={draft.kind} onChange={(kind) => setDraft(kind === recipe.value?.recipe.kind ? recipe.value.recipe : BLANK[kind])} />}
      </SettingRow>
      <RecipeFields recipe={draft} onChange={setDraft} />
      <RecipeProblem problem={recipe.value?.problem ?? null} edited={dirty} />
      <Failure text={recipe.error} />
      <ReleaseSwitches projectId={projectId} />
    </Panel>
  );
}

/** Releasing by itself once a milestone finishes, and merging through pull requests; each saves at once. */
function ReleaseSwitches({ projectId }: { readonly projectId: string }) {
  const socket = useTransport();
  const settings = useRemote(() => socket.call('release.settings', { op: 'get' }, projectId));
  const pulls = useRemote(() => socket.call('release.pullRequests', {}, projectId));
  const set = (changes: Settings) => void settings.run(() => socket.call('release.settings', { op: 'set', changes }, projectId));
  return (
    <>
      <SettingRow label="Release when a milestone finishes">
        {settings.value === null ? waiting(settings) : <Switch aria-label="Release when a milestone finishes" disabled={settings.busy} checked={settings.value.settings.byItself ?? false} onCheckedChange={(byItself) => set({ byItself })} />}
      </SettingRow>
      <PullRequestsRow on={settings.value === null ? null : (settings.value.settings.pullRequests ?? false)} reason={pulls.value === null || pulls.value.canOpen ? null : (pulls.value.reason ?? 'Pull requests cannot be opened')} loading={settings.busy} busy={settings.busy || pulls.value === null} onChange={(pullRequests) => set({ pullRequests })} />
      <Failure text={settings.error ?? pulls.error} />
    </>
  );
}

/** The fields the chosen kind needs: a command, or a registry, image, optional Dockerfile and optional build context (`.` when blank). */
function RecipeFields({ recipe, onChange }: { readonly recipe: Recipe; readonly onChange: (recipe: Recipe) => void }) {
  if (recipe.kind === 'command') {
    return (
      <div className="border-t px-3.5 py-3 sm:px-5">
        <Input aria-label="Release command" placeholder="npm publish" className="font-mono" value={recipe.command} onChange={(event) => onChange({ ...recipe, command: event.currentTarget.value })} />
      </div>
    );
  }
  if (recipe.kind !== 'registry') return null;
  const field = (key: 'registry' | 'image' | 'dockerfile' | 'context', label: string, placeholder: string) => (
    <Input key={key} aria-label={label} placeholder={placeholder} className="font-mono" value={recipe[key] ?? ''} onChange={(event) => onChange({ ...recipe, [key]: event.currentTarget.value })} />
  );
  return <div className="grid gap-2 border-t px-3.5 py-3 sm:grid-cols-4 sm:px-5">{[field('registry', 'Registry', 'ghcr.io'), field('image', 'Image', 'owner/app'), field('dockerfile', 'Dockerfile', 'Dockerfile'), field('context', 'Build context', '.')]}</div>;
}

/** Merging through pull requests; off and explained while the project cannot open them, locked until that is known. */
function PullRequestsRow({ on, reason, loading, busy, onChange }: { readonly on: boolean | null; readonly reason: string | null; readonly loading: boolean; readonly busy: boolean; readonly onChange: (on: boolean) => void }) {
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t px-3.5 py-3 sm:px-5">
      <div className="min-w-[200px] flex-1">
        <div className="text-sm font-medium">Merge through pull requests</div>
        {reason !== null && <p id="pull-requests-reason" className="text-xs text-warning">{reason}</p>}
      </div>
      {on === null ? waiting({ busy: loading }) : (
        <Switch aria-label="Merge through pull requests" aria-describedby={reason === null ? undefined : 'pull-requests-reason'} disabled={busy || reason !== null} checked={on} onCheckedChange={onChange} />
      )}
    </div>
  );
}

/** The preview's run recipe. The contract has no read of the saved one, so the field starts empty and keeps what was last saved here. */
function PreviewRecipe({ projectId }: { readonly projectId: string }) {
  const socket = useTransport();
  const url = useLastReady(useView({ name: 'preview', projectId }))?.url ?? null;
  const saved = useRemote(async () => '');
  const [recipe, setRecipe] = useDraft(saved.value ?? '');
  const [startNew, setStartNew] = useState(false);
  const save = () => void saved.run(() => socket.call('preview.saveRecipe', { recipe: recipe.trim(), startNew }, projectId).then(() => recipe.trim()));
  return (
    <Panel title="Preview" aside={url !== null && <a href={url} target="_blank" rel="noreferrer" className="max-w-48 truncate font-mono text-xs text-primary underline-offset-4 hover:underline">{url}</a>}>
      <div className="flex flex-wrap items-center gap-2 border-t px-3.5 py-3 sm:px-5">
        <Input aria-label="Run recipe" placeholder="docker compose up" className="min-w-0 flex-1 font-mono" value={recipe} onChange={(event) => setRecipe(event.currentTarget.value)} />
        <Saving dirty={filled(recipe) && recipe.trim() !== (saved.value ?? '')} busy={saved.busy} onSave={save} />
      </div>
      <SettingRow label="Restart preview on save">
        <Switch aria-label="Restart preview on save" checked={startNew} onCheckedChange={setStartNew} />
      </SettingRow>
      <Failure text={saved.error} />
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
