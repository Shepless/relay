// Delivery → Releases: how a release is published (the project's `deployment` binding, typed fields saved through the tab's
// Save bar) and when Relay cuts one (the `release.settings` policy, saved at once).
import { messageOf } from '../transport/error';
import { validateCompanionImages, type CompanionImage, type DetectedCompanion, type IntegrationConnection, type RpcInput, type RpcOutput } from '@relay-v3/contract';
import { useMemo, useRef, useState } from 'react';
import { openSettings } from '../layouts/nav';
import { useLastReady, useTransport, useView } from '../transport/react';
import { Select, SelectContent, SelectItem, SelectSeparator, SelectTrigger, SelectValue } from '../ui/select';
import { ConnectionStatus } from './McpCard';
import { PipelineCompanionsEditor } from './PipelineCompanionsEditor';
import { StageRow } from './PipelineStage';
import { Badge } from './relay/Badge';
import { Button } from './relay/Button';
import { Skeleton } from './relay/Extras';
import { Input, Switch } from './relay/Form';
import { Icon } from './relay/Icon';
import { EmptyState } from './relay/Panel';
import { dockerHint, ghHint, useHostTools } from './host-tools';
import { SegmentedControl } from './relay/SegmentedControl';
import { filled, useDraft, useRemote, type Remote } from './SettingsPanel';
import { SettingGroup } from './settings/SettingGroup';
import { SettingRow } from './settings/SettingRow';
import { useReportSection, type ReportSection } from './settings/useSaveSections';

type Bindings = RpcOutput<'integrations.bindings'>;
type Target = Bindings['deployment']['target'];
type Binding = Extract<RpcInput<'integrations.bindings'>, { op: 'save' }>['binding'];
type Policy = NonNullable<RpcOutput<'release.settings'>['settings']['releasePolicy']>;
type Kind = 'external' | 'tag' | 'docker' | 'command';
type Connections = ReturnType<typeof connectionsOf>;

const NONE: readonly DetectedCompanion[] = [];
const LOCAL = 'local';
const MANAGE = 'manage';
const DEFAULT_LOCAL_REGISTRY = 'localhost:5000';

/** The owner's edit: the publisher, and every field any publisher takes, so switching keeps what was typed. */
interface Draft {
  readonly kind: Kind;
  readonly command: string;
  /** `LOCAL` or a connection's id. */
  readonly registry: string;
  readonly localRegistry: string;
  readonly image: string;
  readonly dockerfile: string;
  readonly context: string;
  readonly companions: readonly CompanionImage[];
  readonly githubRelease: boolean;
}

function kindOf(target: Target): Kind {
  if (target.integrationKey !== 'relay') return 'docker';
  return target.mode === 'tag' ? 'tag' : target.mode === 'command' ? 'command' : 'external';
}

/** A connection's registry belongs to that connection, so it never seeds the Local registry field. */
const draftOf = (target: Target, localRegistry: string): Draft => ({
  kind: kindOf(target), command: target.command ?? '',
  registry: target.connectionId ?? LOCAL,
  localRegistry: target.connectionId === undefined && filled(target.registry ?? '') ? (target.registry ?? '') : localRegistry,
  image: target.image ?? '', dockerfile: target.dockerfile ?? '', context: target.context ?? '', companions: target.companions ?? [], githubRelease: target.githubRelease ?? false,
});

const optional = (key: 'dockerfile' | 'context', text: string) => (filled(text) ? { [key]: text.trim() } : {});

const githubReleaseOf = (draft: Draft) => (draft.githubRelease ? { githubRelease: true } : {});

const TRIMMED_TEXT = ['dockerfile', 'context', 'target', 'fixedTag', 'verifyCommand'] as const;

/** A companion with its optional text fields trimmed, as `PublisherFields` trims the primary's: the boxes keep what was typed, the save does not. */
const trimmedCompanion = (companion: CompanionImage): CompanionImage =>
  TRIMMED_TEXT.reduce((each, key) => (each[key] === undefined ? each : { ...each, [key]: each[key].trim() }), companion);

/** The companion list as it would save (text trimmed, images normalized), or why it cannot; judged against the primary image so no two push one tag. */
const checkCompanions = (draft: Draft) => validateCompanionImages(draft.companions.map(trimmedCompanion), draft.image.trim() === '' ? undefined : draft.image.trim());

function dockerBindingOf(draft: Draft, registries: ReadonlyMap<string, string>): Binding | null {
  const local = draft.registry === LOCAL;
  const registry = local ? draft.localRegistry.trim() : registries.get(draft.registry);
  const companions = checkCompanions(draft);
  if (registry === undefined || registry === '' || !filled(draft.image) || !companions.ok) return null;
  const image = {
    registry, image: draft.image.trim(), ...optional('dockerfile', draft.dockerfile), ...optional('context', draft.context),
    ...(companions.companions.length > 0 ? { companions: companions.companions } : {}),
    ...githubReleaseOf(draft),
  };
  return local ? { area: 'deployment', integrationKey: 'local-docker', ...image } : { area: 'deployment', integrationKey: 'docker-registry', connectionId: draft.registry, ...image };
}

/** The binding the draft saves as; null while what its publisher needs is not filled in. */
function bindingOf(draft: Draft, registries: ReadonlyMap<string, string>): Binding | null {
  if (draft.kind === 'external') return { area: 'deployment', integrationKey: 'relay', mode: 'none' };
  if (draft.kind === 'tag') return { area: 'deployment', integrationKey: 'relay', mode: 'tag', ...githubReleaseOf(draft) };
  if (draft.kind === 'command') return filled(draft.command) ? { area: 'deployment', integrationKey: 'relay', mode: 'command', command: draft.command.trim() } : null;
  return dockerBindingOf(draft, registries);
}

const FIELDS = ['integrationKey', 'mode', 'command', 'connectionId', 'registry', 'image', 'dockerfile', 'context', 'githubRelease'] as const;
/** A companion list in one comparable form: key order and unset fields do not matter. */
const canonical = (companions: readonly CompanionImage[] = []) =>
  JSON.stringify(companions.map((each) => Object.entries(each).filter(([, value]) => value !== undefined).sort(([a], [b]) => a.localeCompare(b))));
const sameTarget = (binding: Binding, target: Target): boolean =>
  FIELDS.every((field) => (binding[field] ?? '') === (target[field] ?? '')) && canonical(binding.companions) === canonical(target.companions);

/** The docker-registry connections the project may push through, with the registry host each names. */
function connectionsOf(all: readonly IntegrationConnection[]) {
  return all.filter((each) => each.integrationKey === 'docker-registry').map((each) => ({
    id: each.id, label: each.label, registry: each.config['registry'] ?? '', failing: each.status === 'error' || each.status === 'needs_secret',
  }));
}

/** Docker's unusable reading locks the Docker publisher with a reason; a saved Docker publisher stays selectable so the owner can still see and edit it. */
function dockerCardOf(saved: Target, docker: Parameters<typeof dockerHint>[0]) {
  const hint = saved.integrationKey === 'relay' ? dockerHint(docker, 'Handled externally or Git tag') : undefined;
  return hint === undefined ? {} : { disabled: true, hint };
}

interface Props {
  readonly projectId: string;
  readonly target: string;
  readonly policy: Policy;
  /** Whether `release.settings` has been read, so the policy shown is real. */
  readonly ready: boolean;
  readonly busy: boolean;
  readonly set: (changes: { readonly releasePolicy: Policy }) => Promise<boolean>;
  readonly report: ReportSection;
}

const KIND_LABEL: Readonly<Record<Kind, string>> = { external: 'Handled externally', tag: 'Git tag', docker: 'Docker registry', command: 'Shell command' };
const kindHint = (kind: Kind, target: string): string => ({
  external: 'Your CI builds and ships; Relay stops after code lands',
  tag: `Tags vX.Y.Z on ${target} and pushes it`,
  docker: `Pushes an image to a registry and tags vX.Y.Z on ${target}`,
  command: 'Runs your release script in a clean worktree',
})[kind];

export function PipelinePublishStage({ projectId, target, policy, ready, busy, set, report }: Props) {
  const socket = useTransport();
  const read = () => socket.call('integrations.bindings', { op: 'get' }, projectId);
  const bindings = useRemote(read);
  const value = bindings.value;
  if (value === null) {
    return (
      <SettingGroup title="Releases">
        {bindings.error === null ? <Skeleton className="my-2.5 h-24 w-full" /> : (
          <EmptyState
            size="panel"
            tone="error"
            icon="circle-alert"
            description={bindings.error}
            action={<Button size="sm" icon="rotate-cw" onClick={() => void bindings.run(read, 'Could not read')}>Try again</Button>}
          />
        )}
      </SettingGroup>
    );
  }
  return <Publisher projectId={projectId} deployment={value.deployment} bindings={bindings} target={target} policy={policy} ready={ready} busy={busy} set={set} report={report} />;
}

/** The owner's edit seeded from the saved target and the host's Local registry, the connections it may push through and the binding it saves as. */
function useDeploymentDraft(saved: Target) {
  const hostRegistry = useLastReady(useView({ name: 'host' }))?.localRegistry ?? DEFAULT_LOCAL_REGISTRY;
  const all = useLastReady(useView({ name: 'integrations' }))?.connections ?? null;
  const connections: Connections = useMemo(() => connectionsOf(all ?? []), [all]);
  const registries = useMemo(() => new Map(connections.map((each) => [each.id, each.registry])), [connections]);
  const seed = useMemo(() => draftOf(saved, hostRegistry), [saved, hostRegistry]);
  const [draft, setDraft] = useDraft(seed);
  // a chosen connection no longer on the host stays flagged until the owner picks another registry
  const missing = draft.registry !== LOCAL && all !== null && !registries.has(draft.registry);
  return {
    draft, setDraft, connections, missing, next: bindingOf(draft, registries), bindingFor: (each: Draft) => bindingOf(each, registries),
    // the draft's typed state against the saved one, whether or not it already forms a valid binding
    changed: JSON.stringify(draft) !== JSON.stringify(seed), discard: () => setDraft(seed),
  };
}

/** Whether the draft differs from what is saved, and whether the saved target is only a suggestion the owner may accept as it stands. */
function saveStateOf(next: Binding | null, { target, source, problem, unreadable }: Bindings['deployment']) {
  // An unreadable saved target matches no draft, so even the publisher shown in its place can be saved.
  const dirty = next !== null && (unreadable === true || !sameTarget(next, target));
  const suggested = source === 'detected' && target.mode !== 'none';
  return { dirty, suggested, acceptable: suggested && problem === null };
}

function Publisher({ projectId, deployment, bindings, target, policy, ready, busy, set, report }: Props & {
  readonly deployment: Bindings['deployment'];
  readonly bindings: Remote<Bindings>;
}) {
  const socket = useTransport();
  const { docker } = useHostTools();
  const { target: saved, source, problem } = deployment;
  const { draft, setDraft, connections, missing, next, bindingFor, changed, discard } = useDeploymentDraft(saved);
  const { dirty, suggested, acceptable } = saveStateOf(next, deployment);
  const run = (call: () => Promise<Bindings>) => bindings.run(call);
  const saveBinding = (binding: Binding) => run(() => socket.call('integrations.bindings', { op: 'save', binding }, projectId));
  const reset = () => void run(() => socket.call('integrations.bindings', { op: 'reset', area: 'deployment' }, projectId));
  // A detected suggestion is not an edit: it stays out of the Save bar and is accepted with its own action.
  const edited = changed || dirty;
  useReportSection(report, 'Releases', edited, next === null,
    async () => (next !== null && (await saveBinding(next)) ? null : 'The publisher was not saved.'), discard);
  // With nothing typed pending, the switch saves at once and the draft follows the answer (a refusal leaves it as saved);
  // otherwise it joins the pending edits, so it never commits typed fields the owner has not saved.
  const toggleRelease = (githubRelease: boolean) => {
    const toggled = { ...draft, githubRelease };
    const binding = edited ? null : bindingFor(toggled);
    if (binding === null) setDraft(toggled);
    else void saveBinding(binding);
  };
  const dockerCard = dockerCardOf(saved, docker);
  const accept = acceptable && !edited && next !== null ? () => void saveBinding(next) : undefined;
  const actions = <>{suggested && <Badge>Auto-detected</Badge>}<SuggestionActions source={source} busy={bindings.busy} onAccept={accept} onReset={reset} /></>;
  return (
    <SettingGroup title="Releases" dirty={edited} actions={actions}>
      <SettingRow label="Publisher" hint={publisherHint(draft.kind, dockerCard.hint, target)}>
        <PublisherSelect kind={draft.kind} dockerDisabled={dockerCard.disabled === true} onChange={(kind) => setDraft({ ...draft, kind })} />
      </SettingRow>
      <PublisherFields draft={draft} onChange={setDraft} connections={connections} missing={missing} target={target} />
      <GitHubReleaseRow draft={draft} busy={bindings.busy} onToggle={toggleRelease} />
      {draft.kind === 'docker' && <CompanionStage draft={draft} onChange={setDraft} suggested={deployment.suggestedCompanions ?? NONE} connected={draft.registry !== LOCAL && !missing} />}
      {draft.kind !== 'external' && <PolicyRow policy={policy} target={target} disabled={busy || !ready} set={set} />}
      <Problems problem={problem} edited={dirty} error={bindings.error} />
    </SettingGroup>
  );
}

/** Why Docker is unavailable outranks what the current publisher does, unless Docker is the one chosen. */
const publisherHint = (kind: Kind, dockerNote: string | undefined, target: string): string => (kind !== 'docker' && dockerNote !== undefined ? dockerNote : kindHint(kind, target));

/** Accepting a detected publisher as it stands, or going back to detection from a saved one. */
function SuggestionActions({ source, busy, onAccept, onReset }: {
  readonly source: Bindings['deployment']['source']; readonly busy: boolean; readonly onAccept: (() => void) | undefined; readonly onReset: () => void;
}) {
  if (source === 'saved') return <Button size="sm" variant="ghost" disabled={busy} onClick={onReset}>Reset to detected</Button>;
  return onAccept === undefined ? null : <Button size="sm" variant="ghost" disabled={busy} onClick={onAccept}>Use detected</Button>;
}

function PublisherSelect({ kind, dockerDisabled, onChange }: { readonly kind: Kind; readonly dockerDisabled: boolean; readonly onChange: (kind: Kind) => void }) {
  return (
    <Select value={kind} onValueChange={(next) => onChange(next as Kind)}>
      <SelectTrigger aria-label="Publisher" className="w-full md:w-56"><SelectValue /></SelectTrigger>
      <SelectContent>
        {(Object.keys(KIND_LABEL) as Kind[]).map((each) => <SelectItem key={each} value={each} disabled={each === 'docker' && dockerDisabled}>{KIND_LABEL[each]}</SelectItem>)}
      </SelectContent>
    </Select>
  );
}

/** Whether each release also gets a GitHub Release; switching it on needs a working `gh`, switching it off never does. Only publishers that push a git tag offer it. */
function GitHubReleaseRow({ draft, busy, onToggle }: { readonly draft: Draft; readonly busy: boolean; readonly onToggle: (on: boolean) => void }) {
  const hint = ghHint(useHostTools().gh, 'create GitHub Releases');
  if (draft.kind !== 'tag' && draft.kind !== 'docker') return null;
  return (
    <SettingRow label="GitHub Release" hint={hint ?? 'Posts release notes for each tag'}>
      <Switch aria-label="Create GitHub Release" disabled={busy || (hint !== undefined && !draft.githubRelease)} checked={draft.githubRelease} onCheckedChange={onToggle} />
    </SettingRow>
  );
}

/** The companion images and, for a saved connection, the test that its token can push every repository. */
function CompanionStage({ draft, onChange, suggested, connected }: {
  readonly draft: Draft; readonly onChange: (draft: Draft) => void; readonly suggested: readonly DetectedCompanion[]; readonly connected: boolean;
}) {
  const checked = checkCompanions(draft);
  return (
    <>
      <PipelineCompanionsEditor companions={draft.companions} suggested={suggested} problem={checked.ok ? null : checked.reason} onChange={(companions) => onChange({ ...draft, companions })} />
      {connected && <RegistryAccessTest registry={draft.registry} image={draft.image.trim()} companions={checked.ok ? checked.companions.map((each) => each.image) : null} />}
    </>
  );
}

type Test = RpcOutput<'integrations.connections'>['testResult'];
type Outcome = { readonly kind: 'testing' } | { readonly kind: 'done'; readonly result: NonNullable<Test> } | { readonly kind: 'failed'; readonly message: string };

/** Checks the saved connection can push every repository this project's releases would, each answered on its own line. `companions` are the images as Save would store them, or null while the list cannot be saved. */
function RegistryAccessTest({ registry, image, companions }: { readonly registry: string; readonly image: string; readonly companions: readonly string[] | null }) {
  const socket = useTransport();
  const [run, setRun] = useState<{ readonly key: string; readonly outcome: Outcome } | null>(null);
  /** Bumped by every test: only the latest request's answer is shown, whatever images the owner has edited to and back since. */
  const seq = useRef(0);
  const key = [registry, image, ...(companions ?? [])].join('\n');
  const test = () => {
    const id = ++seq.current;
    const settle = (outcome: Outcome) => id === seq.current && setRun({ key, outcome });
    setRun({ key, outcome: { kind: 'testing' } });
    socket.call('integrations.connections', { op: 'test', id: registry, image, ...(companions !== null && companions.length > 0 ? { images: companions } : {}) }).then(
      ({ testResult }) => settle(testResult === undefined ? { kind: 'failed', message: 'The registry sent no answer.' } : { kind: 'done', result: testResult }),
      (failure: unknown) => settle({ kind: 'failed', message: messageOf(failure) }),
    );
  };
  // an answer belongs to the images it was asked about: once they change it is no longer shown
  const outcome = run?.key === key ? run.outcome : null;
  return (
    <StageRow top>
      <div className="flex min-w-0 flex-1 flex-col items-start gap-2">
        <Button size="sm" icon="shield" loading={outcome?.kind === 'testing'} disabled={!filled(image) || companions === null} onClick={test}>Test registry access</Button>
        <TestOutcome outcome={outcome} />
      </div>
    </StageRow>
  );
}

function TestOutcome({ outcome }: { readonly outcome: Outcome | null }) {
  if (outcome === null || outcome.kind === 'testing') return null;
  if (outcome.kind === 'failed') return <p role="alert" className="small break-words text-destructive">{outcome.message}</p>;
  const { result } = outcome;
  const repositories = result.repositories ?? [];
  return (
    <ul aria-label="Registry access" className="flex w-full min-w-0 flex-col gap-1.5">
      {repositories.length === 0 && <li className="small text-muted-foreground">{result.message}</li>}
      {repositories.map((each) => (
        <li key={each.image} className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <ConnectionStatus tone={each.ok ? 'completed' : 'failed'} label={each.ok ? 'Can push' : 'Cannot push'} />
          <span className="font-mono text-xs [overflow-wrap:anywhere]">{each.image}</span>
          {!each.ok && <span className="small min-w-0 [overflow-wrap:anywhere] text-muted-foreground">{each.message}</span>}
        </li>
      ))}
    </ul>
  );
}

/** Why the target cannot ship as it stands, and, until the owner edits it, why it cannot be saved; then a refused save. */
function Problems({ problem, edited, error }: { readonly problem: string | null; readonly edited: boolean; readonly error: string | null }) {
  return (
    <>
      {problem !== null && <p role="alert" className="small border-t border-edge py-2.5 text-destructive">{problem}</p>}
      {problem !== null && !edited && <p className="border-t border-edge py-2.5 text-xs text-muted-foreground">Edit the publisher to fix this before saving.</p>}
      {error !== null && <p role="alert" className="small border-t border-edge py-2.5 text-destructive">{error}</p>}
    </>
  );
}

function PublisherFields({ draft, onChange, connections, missing, target }: {
  readonly draft: Draft; readonly onChange: (draft: Draft) => void; readonly connections: Connections; readonly missing: boolean; readonly target: string;
}) {
  const text = (key: 'command' | 'localRegistry' | 'image' | 'dockerfile' | 'context', label: string, placeholder: string) => (
    <SettingRow key={key} label={label}>
      <Input code aria-label={label} placeholder={placeholder} className="w-full md:w-72" value={draft[key]} onChange={(event) => onChange({ ...draft, [key]: event.currentTarget.value })} />
    </SettingRow>
  );
  if (draft.kind === 'command') return text('command', 'Release command', 'npm run release');
  if (draft.kind !== 'docker') return null;
  const host = draft.registry === LOCAL ? draft.localRegistry.trim() : connections.find((each) => each.id === draft.registry)?.registry ?? '';
  return (
    <>
      {missing && (
        <p role="alert" className="flex items-start gap-2 border-t border-edge py-2.5 text-sm">
          <Icon name="triangle-alert" className="mt-0.5 shrink-0 text-warning" />
          <span>The connection this project published through was removed, so releases can’t push. Pick another registry.</span>
        </p>
      )}
      <SettingRow label="Registry"><RegistrySelect draft={draft} onChange={onChange} connections={connections} invalid={missing} /></SettingRow>
      {draft.registry === LOCAL && text('localRegistry', 'Local registry', DEFAULT_LOCAL_REGISTRY)}
      {text('image', 'Image', 'owner/app')}
      {text('dockerfile', 'Dockerfile', 'Dockerfile')}
      {text('context', 'Build context', '.')}
      {filled(host) && filled(draft.image) && (
        <p className="border-t border-edge py-2.5 text-xs [overflow-wrap:anywhere] text-muted-foreground">Pushes <span className="font-mono text-foreground">{host}/{draft.image.trim()}:&lt;version&gt;</span> and <span className="font-mono">:latest</span>, and tags <span className="font-mono">vX.Y.Z</span> on <span className="font-mono">{target}</span>.</p>
      )}
    </>
  );
}

function RegistrySelect({ draft, onChange, connections, invalid }: { readonly draft: Draft; readonly onChange: (draft: Draft) => void; readonly connections: Connections; readonly invalid: boolean }) {
  const choose = (registry: string) => (registry === MANAGE ? openSettings('subscriptions', 'registries') : onChange({ ...draft, registry }));
  return (
    <Select value={invalid ? '' : draft.registry} onValueChange={choose}>
      <SelectTrigger aria-label="Registry connection" aria-invalid={invalid} className="w-full max-w-full min-w-0 aria-invalid:border-destructive md:w-72">
        <SelectValue placeholder="Choose a registry…" />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value={LOCAL}>Local registry</SelectItem>
        {connections.map((each) => (
          <SelectItem key={each.id} value={each.id}>
            <span className="truncate">{each.label}</span>
            <small className="caption text-muted-foreground">{each.registry}</small>
            {each.failing && <ConnectionStatus tone="failed" label="Error" />}
          </SelectItem>
        ))}
        <SelectSeparator />
        <SelectItem value={MANAGE} className="text-primary">Manage connections →</SelectItem>
      </SelectContent>
    </Select>
  );
}

function PolicyRow({ policy, target, disabled, set }: { readonly policy: Policy; readonly target: string; readonly disabled: boolean; readonly set: Props['set'] }) {
  return (
    <SettingRow label="When to release" hint={policy === 'manual' ? `You decide when ${target} ships` : 'Cut and verified when a milestone finishes; you publish'}>
      <SegmentedControl size="sm" aria-label="When to release" value={policy} items={[{ value: 'manual', label: 'Manual', disabled }, { value: 'auto_on_milestone', label: 'Each milestone', disabled }]}
        onValueChange={(next) => (next === 'manual' || next === 'auto_on_milestone') && void set({ releasePolicy: next })} />
    </SettingRow>
  );
}
