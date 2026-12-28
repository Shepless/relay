// Pipeline stage 2, Builds & Releases: how a release is published (the project's `deployment` binding, saved with one
// Save) and when Relay cuts one (the `release.settings` policy, saved at once).
import { messageOf } from '../transport/error';
import { validateCompanionImages, type CompanionImage, type DetectedCompanion, type IntegrationConnection, type RpcInput, type RpcOutput } from '@relay-v3/contract';
import { useMemo, useRef, useState, type ReactNode } from 'react';
import { openSettings } from '../layouts/nav';
import { useLastReady, useTransport, useView } from '../transport/react';
import { Select, SelectContent, SelectItem, SelectSeparator, SelectTrigger, SelectValue } from '../ui/select';
import { ConnectionStatus } from './McpCard';
import { PipelineCompanionsEditor } from './PipelineCompanionsEditor';
import { PipelineStage, StageRow, StageSettingRow } from './PipelineStage';
import { Badge } from './relay/Badge';
import { Button } from './relay/Button';
import { ChoiceCards } from './relay/ChoiceCards';
import { Skeleton } from './relay/Extras';
import { Field, Input, Switch } from './relay/Form';
import { Icon } from './relay/Icon';
import { EmptyState } from './relay/Panel';
import { dockerHint, ghHint, useHostTools } from './host-tools';
import { filled, useDraft, useRemote, type Remote } from './SettingsPanel';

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

/** The Docker registry card's lock, badge and hint while Docker is unusable; a saved Docker publisher stays selectable so the owner can still see and edit it. */
function dockerCardOf(saved: Target, docker: Parameters<typeof dockerHint>[0]) {
  const hint = saved.integrationKey === 'relay' ? dockerHint(docker, 'Handled externally or Git tag') : undefined;
  if (hint === undefined) return {};
  const badge = <ConnectionStatus tone="planned" label={docker?.installed === false ? 'Docker not installed' : 'Docker not running'} />;
  return { disabled: true, hint, badge };
}

interface Props {
  readonly projectId: string;
  readonly target: string;
  readonly policy: Policy;
  /** Whether `release.settings` has been read, so the policy shown is real. */
  readonly ready: boolean;
  readonly busy: boolean;
  readonly set: (changes: { readonly releasePolicy: Policy }) => void;
}

export function PipelinePublishStage({ projectId, target, policy, ready, busy, set }: Props) {
  const socket = useTransport();
  const read = () => socket.call('integrations.bindings', { op: 'get' }, projectId);
  const bindings = useRemote(read);
  const value = bindings.value;
  const header = { step: 2, title: 'Builds & Releases', sub: `What happens after code lands on ${target}.` } as const;
  if (value === null) {
    return (
      <PipelineStage {...header}>
        {bindings.error === null ? <StageRow><Skeleton className="h-24 w-full" /></StageRow> : (
          <EmptyState
            size="panel"
            tone="error"
            icon="circle-alert"
            description={bindings.error}
            action={<Button size="sm" icon="rotate-cw" onClick={() => void bindings.run(read, 'Could not read')}>Try again</Button>}
          />
        )}
      </PipelineStage>
    );
  }
  return <Publisher header={header} projectId={projectId} deployment={value.deployment} bindings={bindings} target={target} policy={policy} ready={ready} busy={busy} set={set} />;
}

/** The owner's edit seeded from the saved target and the host's Local registry, the connections it may push through and the binding it saves as. */
function useDeploymentDraft(saved: Target) {
  const hostRegistry = useLastReady(useView({ name: 'host' }))?.localRegistry ?? DEFAULT_LOCAL_REGISTRY;
  const all = useLastReady(useView({ name: 'integrations' }))?.connections ?? null;
  const connections: Connections = useMemo(() => connectionsOf(all ?? []), [all]);
  const registries = useMemo(() => new Map(connections.map((each) => [each.id, each.registry])), [connections]);
  const [draft, setDraft] = useDraft(useMemo(() => draftOf(saved, hostRegistry), [saved, hostRegistry]));
  // a chosen connection no longer on the host stays flagged until the owner picks another registry
  const missing = draft.registry !== LOCAL && all !== null && !registries.has(draft.registry);
  return { draft, setDraft, connections, missing, next: bindingOf(draft, registries) };
}

/** Whether the draft differs from what is saved, whether that is only a suggestion, and whether Save may be pressed. */
function saveStateOf(next: Binding | null, { target, source, problem, unreadable }: Bindings['deployment']) {
  // An unreadable saved target matches no draft, so even the publisher shown in its place can be saved.
  const dirty = next !== null && (unreadable === true || !sameTarget(next, target));
  const suggested = source === 'detected' && target.mode !== 'none';
  // A suggested target is accepted by saving it as it stands; one with a problem waits for an edit that fixes it.
  return { dirty, suggested, savable: next !== null && (dirty || (suggested && problem === null)) };
}

function Publisher({ header, projectId, deployment, bindings, target, policy, ready, busy, set }: Props & {
  readonly header: { readonly step: number; readonly title: string; readonly sub: string };
  readonly deployment: Bindings['deployment'];
  readonly bindings: Remote<Bindings>;
}) {
  const socket = useTransport();
  const { docker } = useHostTools();
  const { target: saved, source, problem } = deployment;
  const { draft, setDraft, connections, missing, next } = useDeploymentDraft(saved);
  const { dirty, suggested, savable } = saveStateOf(next, deployment);
  const run = (call: () => Promise<Bindings>) => void bindings.run(call);
  const save = () => next !== null && run(() => socket.call('integrations.bindings', { op: 'save', binding: next }, projectId));
  const reset = () => run(() => socket.call('integrations.bindings', { op: 'reset', area: 'deployment' }, projectId));
  return (
    <PipelineStage {...header} actions={suggested ? <Badge>Auto-detected</Badge> : null}>
      <div className="-mx-4">
        <ChoiceCards<Kind>
          label="Publisher"
          layout="grid"
          value={draft.kind}
          onChoose={(kind) => setDraft({ ...draft, kind })}
          options={[
            { value: 'external', label: 'Handled externally', icon: 'send', description: 'TeamCity, GitHub Actions… Relay stops after code lands.' },
            { value: 'tag', label: 'Git tag', icon: 'tag', description: `Relay tags each release vX.Y.Z on ${target} and pushes it.` },
            { value: 'docker', label: 'Docker registry', icon: 'package', description: `Relay builds an image, pushes it to a registry, and tags vX.Y.Z on ${target} in git.`, ...dockerCardOf(saved, docker) },
            { value: 'command', label: 'Shell command', icon: 'terminal', description: 'Relay runs your release script in a clean worktree.' },
          ]}
        />
      </div>
      <PublisherFields draft={draft} onChange={setDraft} connections={connections} missing={missing} target={target} />
      <GitHubReleaseRow draft={draft} onChange={setDraft} />
      {draft.kind === 'docker' && <CompanionStage draft={draft} onChange={setDraft} suggested={deployment.suggestedCompanions ?? NONE} connected={draft.registry !== LOCAL && !missing} />}
      <PolicyRow external={draft.kind === 'external'} policy={policy} target={target} disabled={busy || !ready} set={set} />
      <StageRow className="justify-end">
        {source === 'saved' && <Button size="sm" variant="ghost" disabled={bindings.busy} onClick={reset}>Reset to detected</Button>}
        <Button size="sm" variant="primary" loading={bindings.busy} disabled={!savable} onClick={save}>Save</Button>
      </StageRow>
      <Problems problem={problem} edited={dirty} error={bindings.error} />
    </PipelineStage>
  );
}

/** Whether each release also gets a GitHub Release; switching it on needs a working `gh`, switching it off never does. Only publishers that push a git tag offer it. */
function GitHubReleaseRow({ draft, onChange }: { readonly draft: Draft; readonly onChange: (draft: Draft) => void }) {
  const hint = ghHint(useHostTools().gh, 'create GitHub Releases');
  if (draft.kind !== 'tag' && draft.kind !== 'docker') return null;
  return (
    <StageSettingRow
      label="Create GitHub Release"
      description={hint ?? 'Publishes the release notes on GitHub for each tag.'}
      control={<Switch aria-label="Create GitHub Release" disabled={hint !== undefined && !draft.githubRelease} checked={draft.githubRelease} onCheckedChange={(githubRelease) => onChange({ ...draft, githubRelease })} />}
    />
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

/** Why the target cannot ship as it stands, and, until the owner edits it, why Save stays off; then a refused save. */
function Problems({ problem, edited, error }: { readonly problem: string | null; readonly edited: boolean; readonly error: string | null }) {
  return (
    <>
      {problem !== null && <StageRow><p role="alert" className="small text-destructive">{problem}</p></StageRow>}
      {problem !== null && !edited && <StageRow><p className="text-xs text-muted-foreground">Save is off until the publisher is edited to fix this.</p></StageRow>}
      {error !== null && <StageRow><p role="alert" className="small text-destructive">{error}</p></StageRow>}
    </>
  );
}

function PublisherFields({ draft, onChange, connections, missing, target }: {
  readonly draft: Draft; readonly onChange: (draft: Draft) => void; readonly connections: Connections; readonly missing: boolean; readonly target: string;
}) {
  if (draft.kind === 'external') return <Note>Relay’s job ends once code is on <span className="font-mono text-foreground">{target}</span>. Your CI builds and ships from there, so Relay cuts no releases.</Note>;
  if (draft.kind === 'tag') return <Note>Nothing to set up — the tag is pushed to <span className="font-mono">origin</span> with the release notes.</Note>;
  const text = (key: 'command' | 'localRegistry' | 'image' | 'dockerfile' | 'context', label: string, placeholder: string) => (
    <Field key={key} label={label}>
      <Input code aria-label={label} placeholder={placeholder} value={draft[key]} onChange={(event) => onChange({ ...draft, [key]: event.currentTarget.value })} />
    </Field>
  );
  if (draft.kind === 'command') return <StageRow top><div className="min-w-0 flex-1">{text('command', 'Release command', 'npm run release')}</div></StageRow>;
  const host = draft.registry === LOCAL ? draft.localRegistry.trim() : connections.find((each) => each.id === draft.registry)?.registry ?? '';
  return (
    <StageRow top>
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        {missing && (
          <p role="alert" className="flex items-start gap-2 text-sm">
            <Icon name="triangle-alert" className="mt-0.5 shrink-0 text-warning" />
            <span>The connection this project published through was removed, so releases can’t push. Pick another registry.</span>
          </p>
        )}
        <Field label="Registry"><RegistrySelect draft={draft} onChange={onChange} connections={connections} invalid={missing} /></Field>
        {draft.registry === LOCAL && text('localRegistry', 'Local registry', DEFAULT_LOCAL_REGISTRY)}
        <div className="grid gap-2 md:grid-cols-3">{[text('image', 'Image', 'owner/app'), text('dockerfile', 'Dockerfile', 'Dockerfile'), text('context', 'Build context', '.')]}</div>
        {filled(host) && filled(draft.image) && (
          <p className="text-xs [overflow-wrap:anywhere] text-muted-foreground">Tags <span className="font-mono">vX.Y.Z</span> on <span className="font-mono">{target}</span> and pushes the tag, then pushes <span className="font-mono text-foreground">{host}/{draft.image.trim()}:&lt;version&gt;</span> and <span className="font-mono">:latest</span>.</p>
        )}
      </div>
    </StageRow>
  );
}

function RegistrySelect({ draft, onChange, connections, invalid }: { readonly draft: Draft; readonly onChange: (draft: Draft) => void; readonly connections: Connections; readonly invalid: boolean }) {
  const choose = (registry: string) => (registry === MANAGE ? openSettings('subscriptions', 'registries') : onChange({ ...draft, registry }));
  return (
    <Select value={invalid ? '' : draft.registry} onValueChange={choose}>
      <SelectTrigger aria-label="Registry connection" aria-invalid={invalid} className="w-full max-w-full min-w-0 aria-invalid:border-destructive">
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

function Note({ children }: { readonly children: ReactNode }) {
  return (
    <StageRow top>
      <Icon name="circle-alert" className="mt-0.5 shrink-0 text-muted-foreground" />
      <p className="small grow text-muted-foreground">{children}</p>
    </StageRow>
  );
}

function PolicyRow({ external, policy, target, disabled, set }: { readonly external: boolean; readonly policy: Policy; readonly target: string; readonly disabled: boolean; readonly set: Props['set'] }) {
  if (external) return <StageSettingRow label="Release policy" description="Not used — your CI decides when to ship." control={null} />;
  return (
    <div className="-mx-4">
      <ChoiceCards<Policy>
        label="Release policy"
        layout="grid"
        value={policy}
        disabled={disabled}
        onChoose={(releasePolicy) => set({ releasePolicy })}
        options={[
          { value: 'manual', label: 'Manual train', badge: <Badge variant="outline">Default</Badge>, description: `You decide when what is on ${target} ships.` },
          { value: 'auto_on_milestone', label: 'Auto on milestone', description: 'Relay cuts and verifies when a milestone finishes; publishing still waits for you.' },
        ]}
      />
    </div>
  );
}

