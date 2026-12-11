// Project settings → Integrations: one panel per Area (Deployment, Preview, Work, Events), each naming the integration
// that serves it. Every choice is drawn from `INTEGRATION_CATALOG` and the host's connections, so a new integration or
// connection shows up here with no change to this screen.
import { INTEGRATION_AREAS, INTEGRATION_CATALOG, integrationByKey, integrationsForArea, type IntegrationConnection, type RpcInput, type RpcOutput } from '@relay-v3/contract';
import { Ban, RotateCw, TriangleAlert } from 'lucide-react';
import { useMemo, useState } from 'react';
import { navigate, settingsHref } from '../layouts/nav';
import { useLastReady, useTransport, useView } from '../transport/react';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectSeparator, SelectTrigger, SelectValue } from '../ui/select';
import { Switch } from '../ui/switch';
import { IntegrationLogo } from './IntegrationLogo';
import { Failure, filled, Panel, Saving, useDraft, useRemote, waiting, type Remote } from './SettingsPanel';
import { SettingRow } from './ThemeControls';
import { messageOf } from '../transport/error';

type Bindings = RpcOutput<'integrations.bindings'>;
type Target = Bindings['deployment']['target'];
type Binding = Extract<RpcInput<'integrations.bindings'>, { op: 'save' }>['binding'];
type Area = (typeof INTEGRATION_AREAS)[number];
type Logo = (typeof INTEGRATION_CATALOG)[number]['logo'];
type Settings = RpcOutput<'release.settings'>['settings'];

const AREAS: Readonly<Record<Area, { readonly title: string; readonly purpose: string }>> = {
  deployment: { title: 'Deployment', purpose: 'How a finished milestone is built and shipped.' },
  preview: { title: 'Preview', purpose: 'Runs the app so you can try a build.' },
  events: { title: 'Events', purpose: 'Where pipeline and release events are sent.' },
};

/** The modes an integration with Relay's own deployment strategy offers besides None, which is listed first on its own. */
const RELAY_MODES = [{ mode: 'tag', label: 'Git Tag' }, { mode: 'command', label: 'Shell Command' }] as const;
const NONE = 'none';
/** The Select's last entry, which opens System → Integrations rather than choosing anything. */
const MANAGE = 'manage';
/** Where Local Docker pushes when the host names no registry of its own. */
const DEFAULT_LOCAL_REGISTRY = '10.99.0.1:5000';

/** One entry of Deploy with: how it reads, and the part of the binding it decides. */
interface Choice {
  readonly value: string;
  readonly label: string;
  readonly logo?: Logo;
  /** A connection's registry host, shown beside its name. */
  readonly host?: string;
  /** A connection that cannot sign in as it stands. */
  readonly failing?: boolean;
  readonly base: Pick<Binding, 'integrationKey'> & { readonly mode?: 'none' | 'tag' | 'command'; readonly connectionId?: string; readonly registry?: string };
  /** What the owner fills in for it: nothing, a shell command, or an image (and, without a connection, the registry). */
  readonly needs: 'nothing' | 'command' | 'image' | 'registry';
}

interface Choices {
  readonly none: Choice | undefined;
  readonly builtIn: readonly Choice[];
  readonly connected: readonly Choice[];
}

const modeValue = (key: string, mode: string): string => `${key}:${mode}`;
const connectionValue = (id: string): string => `connection:${id}`;

/** Every way the deployment Area can be served: each catalog integration's modes, and one entry per stored connection. */
function choicesOf(connections: readonly IntegrationConnection[]): Choices {
  let none: Choice | undefined;
  const builtIn: Choice[] = [];
  const connected: Choice[] = [];
  for (const { key, name, logo, builtIn: isBuiltIn, areas: { deployment } } of integrationsForArea('deployment')) {
    if (deployment === undefined) continue;
    const into = isBuiltIn ? builtIn : connected;
    if (deployment.strategy === 'relay') {
      none ??= { value: NONE, label: 'None', base: { integrationKey: key, mode: 'none' }, needs: 'nothing' };
      for (const { mode, label } of RELAY_MODES) into.push({ value: modeValue(key, mode), label: `${name} · ${label}`, logo, base: { integrationKey: key, mode }, needs: mode === 'command' ? 'command' : 'nothing' });
    } else if (!deployment.authenticated) {
      into.push({ value: key, label: `${name} · ${deployment.label}`, logo, base: { integrationKey: key }, needs: 'registry' });
    } else {
      for (const connection of connections.filter((each) => each.integrationKey === key)) {
        const registry = connection.config['registry'] ?? '';
        connected.push({
          value: connectionValue(connection.id), label: connection.label, logo, host: registry, failing: connection.status === 'error' || connection.status === 'needs_secret',
          base: { integrationKey: key, connectionId: connection.id, registry }, needs: 'image',
        });
      }
    }
  }
  return { none, builtIn, connected };
}

/** The Select value naming `target`. */
function valueOf(target: Target): string {
  if (target.mode !== undefined) return target.mode === 'none' ? NONE : modeValue(target.integrationKey, target.mode);
  return target.connectionId === undefined ? target.integrationKey : connectionValue(target.connectionId);
}

/** The owner's edit: the choice, and every field any choice takes, so switching keeps what was typed. */
interface Draft {
  readonly choice: string;
  readonly command: string;
  readonly registry: string;
  readonly image: string;
  readonly dockerfile: string;
  readonly context: string;
}

/**
 * A connection's registry (`docker.io`) belongs to that connection, so it never seeds the Local Docker field: a target
 * bound to one, or with no registry yet, starts from the host's Local Docker registry; a saved Local Docker one is kept.
 */
const draftOf = (target: Target, removed: boolean, localRegistry: string): Draft => ({
  choice: removed ? '' : valueOf(target), command: target.command ?? '',
  registry: target.connectionId !== undefined || !filled(target.registry ?? '') ? localRegistry : (target.registry ?? ''), image: target.image ?? '', dockerfile: target.dockerfile ?? '', context: target.context ?? '',
});

const trimmed = (key: 'dockerfile' | 'context', text: string) => (filled(text) ? { [key]: text.trim() } : {});

/** The binding the draft saves as; null while what its choice needs is not filled in. Optional build paths are dropped when blank. */
function bindingOf(choice: Choice | undefined, draft: Draft): Binding | null {
  if (choice === undefined) return null;
  const binding: Binding = { area: 'deployment', ...choice.base };
  if (choice.needs === 'nothing') return binding;
  if (choice.needs === 'command') return filled(draft.command) ? { ...binding, command: draft.command.trim() } : null;
  const registry = choice.needs === 'registry' ? draft.registry.trim() : choice.base.registry ?? '';
  if (registry === '' || !filled(draft.image)) return null;
  return { ...binding, registry, image: draft.image.trim(), ...trimmed('dockerfile', draft.dockerfile), ...trimmed('context', draft.context) };
}

const FIELDS = ['integrationKey', 'mode', 'command', 'connectionId', 'registry', 'image', 'dockerfile', 'context'] as const;
/** Whether a binding says the same as the saved target, field by field. */
const sameTarget = (binding: Binding, target: Target): boolean => FIELDS.every((field) => (binding[field] ?? '') === (target[field] ?? ''));

/** Whether `target` is bound to a connection the host no longer has; unknown (false) until the connections are read. */
const connectionGone = (target: Target, connections: readonly IntegrationConnection[] | null): boolean =>
  target.connectionId !== undefined && connections !== null && !connections.some((connection) => connection.id === target.connectionId);

/** The owner's deployment edit, seeded from the saved target and the host's Local Docker registry. */
function useDeploymentDraft(target: Target, removed: boolean): [Draft, (draft: Draft) => void] {
  const localRegistry = useLastReady(useView({ name: 'host' }))?.localRegistry ?? DEFAULT_LOCAL_REGISTRY;
  return useDraft(useMemo(() => draftOf(target, removed, localRegistry), [target, removed, localRegistry]));
}

/** The project's four Areas; each reads the bindings once and every save answers them all afresh. */
export function ProjectIntegrationsPanel({ projectId }: { readonly projectId: string }) {
  const socket = useTransport();
  const read = () => socket.call('integrations.bindings', { op: 'get' }, projectId);
  const bindings = useRemote(read);
  const value = bindings.value;
  if (value === null) {
    if (bindings.busy) return <Loading />;
    return (
      <Panel title="Integrations">
        <div className="flex flex-col items-start gap-3 border-t px-3.5 py-3 sm:px-5">
          <p role="alert" className="text-sm break-words text-destructive">{bindings.error ?? 'Couldn’t read this project’s integrations.'}</p>
          <Button size="sm" variant="outline" onClick={() => void bindings.run(read, 'Could not read')}><RotateCw /> Try again</Button>
        </div>
      </Panel>
    );
  }
  return (
    <>
      <Deployment projectId={projectId} bindings={bindings} deployment={value.deployment} />
      <PreviewArea projectId={projectId} integrationKey={value.preview.integrationKey} />
      <AreaPanel area="events" integrationKey={value.events.integrationKey} />
    </>
  );
}

function Loading() {
  return (
    <div aria-busy="true" className="flex flex-col gap-4">
      {(['deployment', 'preview', 'events'] as const).map((area) => (
        <Panel key={area} title={AREAS[area].title}>
          <div className="border-t px-3.5 py-3 sm:px-5"><div className="h-10 w-full animate-pulse rounded bg-muted" /></div>
        </Panel>
      ))}
    </div>
  );
}

function Deployment({ projectId, bindings, deployment }: { readonly projectId: string; readonly bindings: Remote<Bindings>; readonly deployment: Bindings['deployment'] }) {
  const socket = useTransport();
  const connections = useLastReady(useView({ name: 'integrations' }))?.connections ?? null;
  const { target, source, problem } = deployment;
  // a bound connection since removed stays named as such, so the owner sees why releases cannot push
  const removed = connectionGone(target, connections);
  const [draft, setDraft] = useDeploymentDraft(target, removed);
  const choices = useMemo(() => choicesOf(connections ?? []), [connections]);
  const choice = [choices.none, ...choices.builtIn, ...choices.connected].find((each) => each?.value === draft.choice);
  const next = bindingOf(choice, draft);
  const dirty = next !== null && !sameTarget(next, target);
  const suggested = source === 'detected' && target.mode !== 'none';
  // A suggested target is accepted by saving it as it stands; one with a problem waits for an edit that fixes it.
  const savable = next !== null && (dirty || (suggested && problem === null));
  const save = () => next !== null && void bindings.run(() => socket.call('integrations.bindings', { op: 'save', binding: next }, projectId));
  const reset = () => void bindings.run(() => socket.call('integrations.bindings', { op: 'reset', area: 'deployment' }, projectId));
  const choose = (value: string) => {
    if (value === MANAGE) navigate(settingsHref('integrations', projectId));
    else setDraft({ ...draft, choice: value });
  };
  return (
    <Panel title={AREAS.deployment.title} description={AREAS.deployment.purpose} aside={<DeploymentBadge removed={removed} suggested={suggested} />}>
      <div className="flex flex-col gap-3 border-t px-3.5 py-3 sm:px-5">
        {removed && <RemovedConnection projectId={projectId} />}
        <DeployWith choices={choices} value={draft.choice} invalid={connections !== null && choice === undefined} onChange={choose} />
        {choice !== undefined && <ChoiceFields needs={choice.needs} registry={choice.base.registry} draft={draft} onChange={setDraft} />}
        <div className="flex flex-wrap justify-end gap-2">
          {source === 'saved' && <Button size="sm" variant="ghost" disabled={bindings.busy} onClick={reset}>Reset to detected</Button>}
          <Saving dirty={savable} busy={bindings.busy} onSave={save} />
        </div>
      </div>
      <TargetProblem problem={problem} edited={dirty} />
      <Failure text={bindings.error} />
      <ReleaseSwitches projectId={projectId} />
    </Panel>
  );
}

/** Whether the deployment's bound connection is gone, or the target is only the repository's suggestion. */
function DeploymentBadge({ removed, suggested }: { readonly removed: boolean; readonly suggested: boolean }) {
  if (removed) return <Badge variant="warning" size="xs"><TriangleAlert /> Connection removed</Badge>;
  return suggested ? <Badge variant="info" size="xs">Auto-detected</Badge> : null;
}

function RemovedConnection({ projectId }: { readonly projectId: string }) {
  return (
    <p role="alert" className="flex items-start gap-2 rounded-md border border-warning/35 bg-warning/8 px-3 py-2 text-sm">
      <TriangleAlert className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden />
      <span>The connection this project deployed through was removed, so releases can’t push. Pick another provider or <a className="text-primary underline-offset-4 hover:underline" href={settingsHref('integrations', projectId)}>manage connections</a>.</span>
    </p>
  );
}

/** Why the target cannot ship as it stands, and, until the owner edits it, why Save stays off. */
function TargetProblem({ problem, edited }: { readonly problem: string | null; readonly edited: boolean }) {
  return (
    <>
      <Failure text={problem} />
      {problem !== null && !edited && <p className="px-3.5 pb-3 text-xs text-muted-foreground sm:px-5">Save is off until the deployment is edited to fix this.</p>}
    </>
  );
}

/** One entry's look, in the menu and in the trigger alike: its logo (or None's mark), name, a connection's host and a failing one's badge. */
function ChoiceLabel({ choice }: { readonly choice: Choice }) {
  return (
    <>
      {choice.logo === undefined ? <Ban className="size-4 text-muted-foreground" aria-hidden /> : <IntegrationLogo logo={choice.logo} className="size-4" />}
      <span className="truncate">{choice.label}</span>
      {choice.host !== undefined && <small className="font-mono text-xs text-muted-foreground">{choice.host}</small>}
      {choice.failing === true && <Badge variant="destructive" size="xs">Error</Badge>}
    </>
  );
}

/** The one Select for the Area: None, then Built-in, then Connected, then the way to manage connections. */
function DeployWith({ choices, value, invalid, onChange }: { readonly choices: Choices; readonly value: string; readonly invalid: boolean; readonly onChange: (value: string) => void }) {
  const group = (label: string, list: readonly Choice[]) => list.length > 0 && (
    <>
      <SelectSeparator />
      <SelectGroup>
        <SelectLabel>{label}</SelectLabel>
        {list.map((choice) => <SelectItem key={choice.value} value={choice.value}><ChoiceLabel choice={choice} /></SelectItem>)}
      </SelectGroup>
    </>
  );
  return (
    <div className="flex flex-col gap-1.5">
      <span id="deploy-with" className="text-xs text-muted-foreground">Deploy with</span>
      <Select value={value} onValueChange={onChange}>
        <SelectTrigger aria-labelledby="deploy-with" aria-invalid={invalid} className="w-full max-w-full min-w-0 aria-invalid:border-destructive">
          <SelectValue placeholder="Choose a provider…" />
        </SelectTrigger>
        <SelectContent>
          {choices.none !== undefined && <SelectItem value={choices.none.value}><ChoiceLabel choice={choices.none} /></SelectItem>}
          {group('Built-in', choices.builtIn)}
          {group('Connected', choices.connected)}
          <SelectSeparator />
          <SelectItem value={MANAGE} className="text-primary">Manage connections →</SelectItem>
        </SelectContent>
      </Select>
    </div>
  );
}

/** What the chosen entry needs filled in, and where a registry push lands. */
function ChoiceFields({ needs, registry, draft, onChange }: { readonly needs: Choice['needs']; readonly registry: string | undefined; readonly draft: Draft; readonly onChange: (draft: Draft) => void }) {
  const field = (key: 'command' | 'registry' | 'image' | 'dockerfile' | 'context', label: string, placeholder: string) => (
    <label key={key} className="flex min-w-0 flex-col gap-1 text-xs text-muted-foreground">
      {label}
      <Input aria-label={label} placeholder={placeholder} className="font-mono" value={draft[key]} onChange={(event) => onChange({ ...draft, [key]: event.currentTarget.value })} />
    </label>
  );
  if (needs === 'nothing') return null;
  if (needs === 'command') return field('command', 'Release command', 'npm run release');
  const host = needs === 'registry' ? draft.registry.trim() : registry ?? '';
  return (
    <>
      <div className={needs === 'registry' ? 'grid gap-2 sm:grid-cols-4' : 'grid gap-2 sm:grid-cols-3'}>
        {needs === 'registry' && field('registry', 'Registry', DEFAULT_LOCAL_REGISTRY)}
        {[field('image', 'Image', 'owner/app'), field('dockerfile', 'Dockerfile', 'Dockerfile'), field('context', 'Build context', '.')]}
      </div>
      {filled(host) && filled(draft.image) && (
        <p className="text-xs [overflow-wrap:anywhere] text-muted-foreground">
          Pushes <span className="font-mono text-foreground">{host}/{draft.image.trim()}:&lt;version&gt;</span> and <span className="font-mono">:latest</span>.
        </p>
      )}
    </>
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

/** The integration serving an Area, read-only while it is the only one that can: its logo, the Area's label and an honest Built-in badge. */
function Provider({ area, integrationKey }: { readonly area: Area; readonly integrationKey: string }) {
  const definition = integrationByKey(integrationKey);
  const label = definition?.areas[area]?.label ?? integrationKey;
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-t px-3.5 py-3 sm:px-5">
      <span className="text-xs text-muted-foreground">Provider</span>
      <div aria-label={`${AREAS[area].title} provider: ${label}${definition?.builtIn === true ? ', built-in' : ''}`} className="flex min-w-0 flex-1 items-center gap-2 rounded-md border border-dashed px-3 py-2 text-sm">
        {definition !== undefined && <IntegrationLogo logo={definition.logo} className="size-4" />}
        <span className="min-w-0 flex-1 truncate">{label}</span>
        {definition?.builtIn === true && <Badge variant="secondary" size="xs">Built-in</Badge>}
      </div>
    </div>
  );
}

function AreaPanel({ area, integrationKey }: { readonly area: Area; readonly integrationKey: string }) {
  return (
    <Panel title={AREAS[area].title} description={AREAS[area].purpose}>
      <Provider area={area} integrationKey={integrationKey} />
    </Panel>
  );
}

/** The preview's provider, where it runs, and its run recipe as last saved (from the live `preview` view). */
function PreviewArea({ projectId, integrationKey }: { readonly projectId: string; readonly integrationKey: string }) {
  const socket = useTransport();
  const view = useView({ name: 'preview', projectId });
  const preview = useLastReady(view);
  // what this screen saved, until the view's recipe moves on from the one it was saved over
  const [kept, setKept] = useState<{ readonly base: string | null | undefined; readonly value: string } | null>(null);
  const live = preview?.recipe;
  const saved = kept !== null && kept.base === live ? kept.value : (live ?? '');
  const [recipe, setRecipe] = useDraft(saved);
  const [startNew, setStartNew] = useState(false);
  const [state, setState] = useState<{ readonly busy: boolean; readonly error: string | null }>({ busy: false, error: null });
  const save = () => {
    const next = recipe.trim();
    setState({ busy: true, error: null });
    socket.call('preview.saveRecipe', { recipe: next, startNew }, projectId).then(
      () => (setKept({ base: live, value: next }), setState({ busy: false, error: null })),
      (failure: unknown) => setState({ busy: false, error: `Not saved: ${messageOf(failure)}` }),
    );
  };
  const url = preview?.url ?? null;
  return (
    <Panel title={AREAS.preview.title} description={AREAS.preview.purpose}>
      <Provider area="preview" integrationKey={integrationKey} />
      {url !== null && (
        <div className="flex min-w-0 items-center gap-2 border-t px-3.5 py-3 text-xs sm:px-5">
          <span className="text-muted-foreground">Running at</span>
          <a href={url} target="_blank" rel="noreferrer" className="min-w-0 truncate font-mono text-primary underline-offset-4 hover:underline">{url}</a>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2 border-t px-3.5 py-3 sm:px-5">
        {preview === null && view.status !== 'error' ? waiting({ busy: true }) : (
          <>
            <Input aria-label="Run recipe" placeholder="docker compose up" className="min-w-0 flex-1 font-mono" value={recipe} onChange={(event) => setRecipe(event.currentTarget.value)} />
            <Saving dirty={filled(recipe) && recipe.trim() !== saved} busy={state.busy} onSave={save} />
          </>
        )}
      </div>
      <SettingRow label="Restart preview on save">
        <Switch aria-label="Restart preview on save" checked={startNew} onCheckedChange={setStartNew} />
      </SettingRow>
      <Failure text={state.error} />
    </Panel>
  );
}
