import { mcpCardStatus, type IntegrationConnection, type McpServer, type RpcOutput } from '@relay-v3/contract';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { homeHref, navigate, projectHref } from '../layouts/nav';
import { messageOf } from '../transport/error';
import { useLastReady, useTransport, useView } from '../transport/react';
import { RelayLogo } from '../ui/relay-logo';
import { folderOf } from './AddProjectModal';
import { FolderPicker } from './FolderPicker';
import { IntegrationModal } from './IntegrationModal';
import { McpServerSheet } from './McpServerSheet';
import { MCP_PRESETS, presetServers, type McpPreset } from './mcp-presets';
import { Badge, Monogram } from './relay/Badge';
import { BrandIcon } from './relay/BrandIcon';
import { Button } from './relay/Button';
import { Callout } from './relay/Extras';
import { Checkbox, Field, Input } from './relay/Form';
import { Icon } from './relay/Icon';
import { Column, Row, Text } from './relay/Layout';
import { SegmentedControl } from './relay/SegmentedControl';
import { StatusBadge, type StatusTone } from './relay/Status';
import { SubscriptionAuthSheet } from './SubscriptionAuthSheet';

type Environment = RpcOutput<'global.host.environment'>;
type Capabilities = Environment['capabilities'];
type Tool = Capabilities['claude'];
type Step = 1 | 2 | 3;
type Source = 'folder' | 'clone';

const INSPECT_DELAY_MS = 300;
const STEPS = ['This machine', 'First project', 'Connections'] as const;
const SOURCES = [{ value: 'folder', label: 'Local folder' }, { value: 'clone', label: 'Clone URL' }] as const;
const TONE: Record<Tool['state'], { readonly tone: StatusTone; readonly word: string }> = {
  ready: { tone: 'completed', word: 'Ready' },
  needs_auth: { tone: 'needs_user', word: 'Needs sign-in' },
  not_running: { tone: 'held', word: 'Not running' },
  missing: { tone: 'planned', word: 'Not found' },
};
/** Every AI CLI Relay can drive; only the detected ones are listed. `install` marks those the in-wizard installer can fetch. */
const AI_CLIS = [
  { key: 'claude', label: 'Claude Code', install: true },
  { key: 'copilot', label: 'GitHub Copilot', install: true },
  { key: 'codex', label: 'Codex', install: true },
  { key: 'agy', label: 'Antigravity', install: false },
] as const;
type AiCliKey = (typeof AI_CLIS)[number]['key'];
const INSTALLABLE = AI_CLIS.filter((cli) => cli.install);
const GROUPS = [
  {
    title: 'Git & pull requests',
    tools: [
      { key: 'git', label: 'git', optional: false, hint: 'Install git to work with repositories.' },
      { key: 'gh', label: 'GitHub CLI (gh)', optional: true, hint: 'Needed for pull-request delivery. Run gh auth login in a terminal.' },
    ],
  },
  { title: 'Container runtime', tools: [{ key: 'docker', label: 'Docker', optional: true, hint: 'Only needed for Docker Compose previews and image builds. Install Docker Desktop or OrbStack.' }] },
] as const;
const REGISTRY_KEY = 'docker-registry';
const SUBSCRIPTIONS_VIEW = { name: 'subscriptions' } as const;
const INTEGRATIONS_VIEW = { name: 'integrations' } as const;
/** `target` is an `MCP_PRESETS` id, or the Docker registry connection. */
const TEASERS = [
  { name: 'Jira', target: 'jira', text: 'Turn issues into milestones and slices.' },
  { name: 'GitHub', target: 'github', brand: 'github', text: 'Pull requests and issues through gh.' },
  { name: 'Cloudflare', target: 'cloudflare', text: 'Deploy Workers and pages from releases.' },
  { name: 'Docker Registry', target: REGISTRY_KEY, brand: 'docker', text: 'Push release images. Needs Docker.' },
] as const;

interface WizardProps {
  /** `host.onboarding.initialPath`: pre-fills the local folder. */
  readonly initialPath: string | null;
  /** The host's projects folder, where a clone lands. */
  readonly projectsDir: string | undefined;
  /** Whether Docker is on this host: the Docker Registry connection needs it. */
  readonly dockerInstalled: boolean;
  /** Called once the dismissal is saved, so the app can drop the wizard. */
  readonly onClose: () => void;
}

/** The skippable first-run setup, shown only on a truly fresh install: machine scan, first project, optional connections. */
export function FirstRunWizard({ initialPath, projectsDir, dockerInstalled, onClose }: WizardProps) {
  const socket = useTransport();
  const [step, setStep] = useState<Step>(1);
  const [addedProjectId, setAddedProjectId] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  // A ref, not state: a double-click lands before any re-render, so only a ref sees the first call in flight.
  const dismissing = useRef(false);
  // Dismissal is persisted before leaving, so a reload never brings the wizard back.
  const finish = (to?: string) => {
    if (dismissing.current) return;
    dismissing.current = true;
    setFailure(null);
    socket.call('global.host.environment', { op: 'dismissOnboarding' }).then(
      () => {
        onClose();
        if (to !== undefined) navigate(to);
      },
      (error: unknown) => {
        dismissing.current = false;
        setFailure(messageOf(error));
      },
    );
  };
  const openRelay = () => finish(addedProjectId === null ? homeHref() : projectHref(addedProjectId, 'work'));
  const toLead = () => finish(addedProjectId === null ? homeHref() : projectHref(addedProjectId, 'lead'));
  return (
    <div className="fixed inset-0 z-40 overflow-y-auto bg-background p-4 md:p-6">
      <div role="region" aria-label="First-run setup" className="mx-auto flex w-full flex-col gap-4 rounded-lg border border-border bg-card p-4 md:w-sheet-lg md:p-6">
        <Row gap={3}>
          <RelayLogo className="size-8" />
          <Column gap={0}>
            <Text as="h1" variant="title">Welcome to Relay</Text>
            <Text variant="small" muted>Three quick steps. Everything can be changed later in Settings.</Text>
          </Column>
          <span className="flex-1" />
          <Button variant="ghost" size="sm" onClick={() => finish()}>Skip setup</Button>
        </Row>
        <Stepper step={step} />
        {failure !== null && <Callout tone="attention" icon="triangle-alert" title="Relay could not save your choice" description={failure} />}
        {step === 1 && <MachineStep onNext={() => setStep(2)} />}
        {step === 2 && (
          <ProjectStep
            initialPath={initialPath}
            projectsDir={projectsDir}
            onBack={() => setStep(1)}
            onSkip={() => setStep(3)}
            onAdded={(projectId) => {
              setAddedProjectId(projectId);
              setStep(3);
            }}
          />
        )}
        {step === 3 && <ConnectionsStep dockerInstalled={dockerInstalled} onBack={() => setStep(2)} onLead={toLead} onOpen={openRelay} />}
      </div>
    </div>
  );
}

function Stepper({ step }: { readonly step: Step }) {
  return (
    <ol className="flex gap-2" aria-label="Setup progress">
      {STEPS.map((label, index) => (
        <li key={label} aria-current={step === index + 1 ? 'step' : undefined} className="flex min-w-0 flex-1 flex-col gap-1.5">
          <span className={step >= index + 1 ? 'h-0.5 bg-primary' : 'h-0.5 bg-border'} />
          <Text variant="small" muted={step !== index + 1} truncate>
            {index + 1}. {label}
          </Text>
        </li>
      ))}
    </ol>
  );
}

function Footer({ children }: { readonly children: ReactNode }) {
  return <Row gap={2} wrap className="border-t border-border pt-4">{children}</Row>;
}

type Probe = { readonly capabilities: Capabilities } | { readonly error: string } | null;

/** The host scan. The first round reuses the scan the server warmed at boot; a later round forces a fresh one. Every round adds the AI CLIs it finds as subscriptions. */
function useProbe() {
  const socket = useTransport();
  const [probe, setProbe] = useState<Probe>(null);
  const [round, setRound] = useState(0);
  useEffect(() => {
    let current = true;
    setProbe(null);
    socket.call('global.host.environment', { op: 'probe', refresh: round > 0, autoAdd: true }).then(
      ({ capabilities }) => current && setProbe({ capabilities }),
      (error: unknown) => current && setProbe({ error: messageOf(error) }),
    );
    return () => {
      current = false;
    };
  }, [socket, round]);
  return { probe, setProbe, recheck: () => setRound((count) => count + 1) };
}

/** Inline sign-in: the built-in subscription of an AI CLI that never signed in is not auto-added, so it is created first; the sheet opens once the `subscriptions` view carries it. */
function useInlineSignIn(recheck: () => void) {
  const socket = useTransport();
  const [signingIn, setSigningIn] = useState<AiCliKey | null>(null);
  const [error, setError] = useState<string | null>(null);
  const subscriptions = useLastReady(useView(SUBSCRIPTIONS_VIEW))?.subscriptions ?? null;
  const subscriptionOf = (key: AiCliKey) => subscriptions?.find((subscription) => subscription.providerKey === key);
  const start = (key: AiCliKey, label: string) => {
    setError(null);
    setSigningIn(key);
    if (subscriptionOf(key) !== undefined) return;
    socket.call('global.subscriptions.change', { op: 'add', label, providerKey: key }).catch((failure: unknown) => {
      setSigningIn(null);
      setError(messageOf(failure));
    });
  };
  const close = () => {
    setSigningIn(null);
    recheck();
  };
  return { signingIn, error, start, close, target: signingIn === null ? undefined : subscriptionOf(signingIn) };
}

function Summary({ tools, onRecheck }: { readonly tools: readonly Tool[]; readonly onRecheck: () => void }) {
  const needsAuth = tools.filter((tool) => tool.state === 'needs_auth').length;
  return (
    <>
      <StatusBadge tone="completed">{tools.filter((tool) => tool.state === 'ready').length} of {tools.length} ready</StatusBadge>
      {needsAuth > 0 && <StatusBadge tone="needs_user">{needsAuth} needs sign-in</StatusBadge>}
      <span className="flex-1" />
      <Button size="sm" variant="ghost" icon="rotate-cw" onClick={onRecheck}>Check again</Button>
    </>
  );
}

interface AiCliSectionProps {
  readonly capabilities: Capabilities;
  readonly found: readonly { readonly key: AiCliKey; readonly label: string; readonly tool: Tool }[];
  readonly signIn: ReturnType<typeof useInlineSignIn>;
  readonly onResult: (capabilities: Capabilities) => void;
}

/** Only the AI CLIs Relay detected, each with its own sign-in, plus the installer for the rest. */
function AiCliSection({ capabilities, found, signIn, onResult }: AiCliSectionProps) {
  return (
    <Column gap={2}>
      <Text variant="overline">AI CLIs</Text>
      {found.length > 0 && (
        <div className="flex flex-col divide-y divide-border rounded-md border border-border">
          {found.map((cli) => (
            <ToolRow key={cli.key} label={cli.label} optional={false} hint="" tool={cli.tool} onSignIn={() => signIn.start(cli.key, cli.label)} signInBusy={signIn.signingIn === cli.key} />
          ))}
        </div>
      )}
      <CliInstaller capabilities={capabilities} foundCount={found.length} onResult={onResult} />
    </Column>
  );
}

function MachineStep({ onNext }: { readonly onNext: () => void }) {
  const { probe, setProbe, recheck } = useProbe();
  const signIn = useInlineSignIn(recheck);
  const capabilities = probe !== null && 'capabilities' in probe ? probe.capabilities : null;
  const foundClis = capabilities === null ? [] : AI_CLIS.flatMap((cli) => {
    const found = capabilities[cli.key];
    return found?.installed === true ? [{ ...cli, tool: found }] : [];
  });
  const tools = capabilities === null ? [] : [...foundClis.map((cli) => cli.tool), capabilities.git, capabilities.gh, capabilities.docker];
  return (
    <Column gap={4}>
      <Column gap={1}>
        <Text as="h2" variant="heading">This machine</Text>
        <Text variant="small" muted>Relay looked for the tools it works with. Anything missing is optional — you can add it later.</Text>
      </Column>
      <Row gap={2} wrap>
        {probe === null && <Text variant="small" muted><Icon name="loader-circle" size={14} className="mr-1 inline motion-safe:animate-spin" />Checking this machine…</Text>}
        {capabilities !== null && <Summary tools={tools} onRecheck={recheck} />}
      </Row>
      {probe !== null && 'error' in probe && <Callout tone="attention" icon="triangle-alert" title="Relay could not check this machine" description={probe.error} actions={<Button size="sm" onClick={() => recheck()}>Check again</Button>} />}
      {signIn.error !== null && <Callout tone="attention" icon="triangle-alert" title="Could not start sign-in" description={signIn.error} />}
      {capabilities !== null && (
        <>
          <AiCliSection capabilities={capabilities} found={foundClis} signIn={signIn} onResult={(next) => setProbe({ capabilities: next })} />
          {GROUPS.map((group) => (
            <Column key={group.title} gap={2}>
              <Text variant="overline">{group.title}</Text>
              <div className="flex flex-col divide-y divide-border rounded-md border border-border">
                {group.tools.map((entry) => {
                  const tool = capabilities[entry.key];
                  return tool === undefined ? null : <ToolRow key={entry.key} label={entry.label} optional={entry.optional} hint={entry.hint} tool={tool} />;
                })}
              </div>
            </Column>
          ))}
        </>
      )}
      {signIn.target !== undefined && <SubscriptionAuthSheet key={signIn.target.id} subscription={signIn.target} onClose={signIn.close} />}
      <Footer>
        <span className="flex-1" />
        <Button variant="primary" iconRight="arrow-right" onClick={onNext}>Continue</Button>
      </Footer>
    </Column>
  );
}

interface CliInstallerProps {
  readonly capabilities: Capabilities;
  readonly foundCount: number;
  readonly onResult: (capabilities: Capabilities) => void;
}

/** Multi-select installer for the AI CLIs Relay can fetch itself: open when none was found, behind a toggle otherwise. */
function CliInstaller({ capabilities, foundCount, onResult }: CliInstallerProps) {
  const socket = useTransport();
  const [open, setOpen] = useState(false);
  const [chosen, setChosen] = useState<readonly AiCliKey[]>([]);
  const [installing, setInstalling] = useState(false);
  const [errors, setErrors] = useState<readonly string[]>([]);
  const missing = INSTALLABLE.filter((cli) => capabilities[cli.key]?.installed !== true);
  if (missing.length === 0) return null;
  const install = () => {
    const clis = missing.filter((cli) => chosen.includes(cli.key)).map((cli) => cli.key);
    if (clis.length === 0) return;
    setInstalling(true);
    setErrors([]);
    socket.call('global.host.environment', { op: 'installCli', clis }).then(
      (environment) => {
        setInstalling(false);
        setChosen([]);
        setErrors((environment.installResults ?? []).filter((result) => !result.ok).map((result) => `${INSTALLABLE.find((cli) => cli.key === result.cli)?.label ?? result.cli}: ${result.error ?? 'install failed'}`));
        onResult(environment.capabilities);
      },
      (error: unknown) => {
        setInstalling(false);
        setErrors([messageOf(error)]);
      },
    );
  };
  const panel = (
    <Column gap={2} className="rounded-md border border-border p-3">
      <Text variant="label">Install an AI CLI</Text>
      <Text variant="small" muted>Relay installs these into its own tools folder.</Text>
      {missing.map((cli) => (
        <Checkbox key={cli.key} checked={chosen.includes(cli.key)} disabled={installing} onCheckedChange={(on) => setChosen((now) => (on ? [...now, cli.key] : now.filter((key) => key !== cli.key)))}>
          {cli.label}
        </Checkbox>
      ))}
      <Text variant="small" muted>Antigravity is installed from its own site, then Check again.</Text>
      {errors.map((error) => <Text key={error} variant="small" className="text-destructive">{error}</Text>)}
      <Row gap={2}>
        <Button variant="primary" size="sm" icon="plus" loading={installing} disabled={chosen.length === 0} onClick={install}>{installing ? 'Installing…' : 'Install selected'}</Button>
      </Row>
    </Column>
  );
  // One tree for both layouts, so the install outcome survives the list gaining its first AI CLI.
  return (
    <Column gap={2}>
      {foundCount > 0 && (
        <Row>
          <Button size="sm" variant="ghost" icon={open ? 'chevron-up' : 'plus'} aria-expanded={open} onClick={() => setOpen((now) => !now)}>Install another AI CLI</Button>
        </Row>
      )}
      {(foundCount === 0 || open || errors.length > 0) && panel}
    </Column>
  );
}

interface ToolRowProps {
  readonly label: string;
  readonly optional: boolean;
  readonly hint: string;
  readonly tool: Tool;
  readonly onSignIn?: () => void;
  readonly signInBusy?: boolean;
}

function ToolRow({ label, optional, hint, tool, onSignIn, signInBusy }: ToolRowProps) {
  const { tone, word } = TONE[tool.state];
  const added = tool.autoAdded === true;
  return (
    <div className="flex items-start gap-3 px-3 py-2.5">
      <Column gap={0} className="min-w-0 flex-1">
        <Row gap={2}>
          <Text variant="label">{label}</Text>
          {optional && <Badge variant="outline">Optional</Badge>}
        </Row>
        <Text variant="small" muted>{tool.state === 'ready' ? (added ? 'Added as a subscription automatically' : (tool.version ?? tool.detail ?? 'Ready')) : (tool.detail ?? hint)}</Text>
      </Column>
      {tool.state === 'needs_auth' && onSignIn !== undefined && <Button size="sm" loading={signInBusy === true} onClick={onSignIn}>Sign in</Button>}
      <StatusBadge tone={tone}>{added ? 'Connected · auto-added' : word}</StatusBadge>
    </div>
  );
}

// `path` is the server's resolved absolute path (`~` expanded): `global.projects.add` accepts only absolute paths.
type Inspection = { readonly status: 'idle' } | { readonly status: 'checking' } | { readonly status: 'found'; readonly path: string; readonly name: string; readonly branch: string | null; readonly checkCommand: string | null } | { readonly status: 'error'; readonly message: string };

/** What `global.projects.browse` finds at `path`, asked 300 ms after the owner stops typing. */
function useInspection(path: string, active: boolean): Inspection {
  const socket = useTransport();
  const [result, setResult] = useState<Inspection>({ status: 'idle' });
  useEffect(() => {
    const trimmed = path.trim();
    if (!active || trimmed === '') return setResult({ status: 'idle' });
    let current = true;
    setResult({ status: 'checking' });
    const timer = setTimeout(() => {
      socket.call('global.projects.browse', { op: 'inspect', path: trimmed }).then(
        ({ inspection }) => {
          if (!current) return;
          setResult(inspection === undefined ? { status: 'error', message: `No git repository at ${trimmed}.` } : { status: 'found', path: inspection.path, name: inspection.name, branch: inspection.branch, checkCommand: inspection.checkCommand });
        },
        (error: unknown) => current && setResult({ status: 'error', message: messageOf(error) }),
      );
    }, INSPECT_DELAY_MS);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [socket, path, active]);
  return result;
}

function FolderFields({ folder, projectsDir, inspection, onFolder }: { readonly folder: string; readonly projectsDir: string | undefined; readonly inspection: Inspection; readonly onFolder: (folder: string) => void }) {
  const [browsing, setBrowsing] = useState(false);
  const typed = folder.trim();
  if (browsing) {
    return (
      <FolderPicker
        start={typed.startsWith('/') ? typed : (projectsDir ?? '~')}
        projectsDir={projectsDir}
        onPick={(path) => {
          onFolder(path);
          setBrowsing(false);
        }}
        onCancel={() => setBrowsing(false)}
      />
    );
  }
  return (
    <Column gap={3}>
      {/* The hint/error sits outside Field so Browse… aligns with the input, not the note under it. */}
      <div className="flex min-w-0 flex-col gap-1.5">
        <div className="flex items-end gap-2">
          <div className="min-w-0 flex-1">
            <Field label="Folder">
              <Input code placeholder={projectsDir ? `${projectsDir}/my-app` : '~/Development/my-app'} value={folder} invalid={inspection.status === 'error'} onChange={(event) => onFolder(event.target.value)} />
            </Field>
          </div>
          <Button onClick={() => setBrowsing(true)}>Browse…</Button>
        </div>
        {inspection.status === 'error' ? (
          <Text variant="small" className="text-destructive">{inspection.message}</Text>
        ) : (
          <Text variant="small" muted>Pick an existing git repository on this machine.</Text>
        )}
      </div>
      {inspection.status === 'found' && (
        <Callout tone="neutral" icon="circle-check" title={`Found ${inspection.name}`} description={`Branch ${inspection.branch ?? 'unknown'} · check command ${inspection.checkCommand ?? 'none detected'}`} />
      )}
    </Column>
  );
}

function CloneFields({ url, cloneFolder, projectsDir, onUrl }: { readonly url: string; readonly cloneFolder: string; readonly projectsDir: string | undefined; readonly onUrl: (url: string) => void }) {
  return (
    <Column gap={3}>
      <Field label="Repository URL">
        <Input code placeholder="https://github.com/you/my-app.git" value={url} onChange={(event) => onUrl(event.target.value)} />
      </Field>
      <Field label="Clone into" hint={projectsDir === undefined ? 'This host has no projects folder: set RELAY_PROJECTS_DIR.' : 'Relay clones the repository, then detects its check command.'}>
        <Input code readOnly value={projectsDir === undefined ? '' : `${projectsDir}/${cloneFolder}`} />
      </Field>
    </Column>
  );
}

interface ProjectStepProps {
  readonly initialPath: string | null;
  readonly projectsDir: string | undefined;
  readonly onBack: () => void;
  readonly onSkip: () => void;
  readonly onAdded: (projectId: string) => void;
}

function ProjectStep({ initialPath, projectsDir, onBack, onSkip, onAdded }: ProjectStepProps) {
  const socket = useTransport();
  const [source, setSource] = useState<Source>('folder');
  const [folder, setFolder] = useState(initialPath ?? '');
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const inspection = useInspection(folder, source === 'folder');
  const cloneFolder = folderOf(url);
  const found = inspection.status === 'found' ? inspection.path : null;
  const ready = source === 'folder' ? found !== null : projectsDir !== undefined && cloneFolder !== '';
  const add = () => {
    if (source === 'folder' && found === null) return;
    setBusy(true);
    setFailure(null);
    const request = source === 'folder' && found !== null ? ({ op: 'folder', path: found } as const) : ({ op: 'clone', url: url.trim(), folder: cloneFolder } as const);
    socket.call('global.projects.add', request).then(
      ({ projectId, said }) => {
        if (projectId !== null) return onAdded(projectId);
        setFailure(said ?? 'Relay could not add this project');
        setBusy(false);
      },
      (error: unknown) => {
        setFailure(messageOf(error));
        setBusy(false);
      },
    );
  };
  return (
    <Column gap={4}>
      <Column gap={1}>
        <Text as="h2" variant="heading">Your first project</Text>
        <Text variant="small" muted>Point Relay at a repository. It reads the project to suggest how to check it.</Text>
      </Column>
      <SegmentedControl aria-label="Project source" items={SOURCES} value={source} onValueChange={(value) => setSource(value as Source)} />
      {source === 'folder' ? (
        <FolderFields folder={folder} projectsDir={projectsDir} inspection={inspection} onFolder={setFolder} />
      ) : (
        <CloneFields url={url} cloneFolder={cloneFolder} projectsDir={projectsDir} onUrl={setUrl} />
      )}
      {failure !== null && <Callout tone="attention" icon="triangle-alert" title="Relay could not add this project" description={failure} />}
      <Footer>
        <Button variant="ghost" onClick={onBack}>Back</Button>
        <span className="flex-1" />
        <Button onClick={onSkip}>Skip this step</Button>
        <Button variant="primary" iconRight="arrow-right" disabled={!ready} loading={busy} onClick={add}>Add &amp; continue</Button>
      </Footer>
    </Column>
  );
}

interface ConnectionsProps {
  readonly onBack: () => void;
  readonly onLead: () => void;
  readonly onOpen: () => void;
  readonly dockerInstalled: boolean;
}

type Listing = NonNullable<ReturnType<typeof useConnections>>;
/** What a card click opened over the wizard: the preset's MCP sheet or the registry modal, each on the saved record when one exists. */
type Opened =
  | { readonly kind: 'registry'; readonly connection: IntegrationConnection | null }
  | { readonly kind: 'mcp'; readonly preset: McpPreset; readonly server: McpServer | null };

const useConnections = () => useLastReady(useView(INTEGRATIONS_VIEW));
const presetOf = (target: string) => MCP_PRESETS.find((preset) => preset.id === target);

/** What a card's button opens: its saved server or registry when one exists, so a retry edits it instead of adding a duplicate. */
function openedOf(target: string, listing: Listing | null): Opened {
  const preset = presetOf(target);
  if (preset === undefined) return { kind: 'registry', connection: listing?.connections.find((connection) => connection.integrationKey === REGISTRY_KEY) ?? null };
  return { kind: 'mcp', preset, server: (listing === null ? undefined : presetServers(preset, listing.mcpServers)[0]) ?? null };
}

const isAdded = (opened: Opened) => (opened.kind === 'registry' ? opened.connection : opened.server) !== null;

/** A card's live state: the best of its saved servers (or registries); null while nothing is added or the view has not arrived. */
function statusOf(target: string, listing: Listing | null): { readonly tone: StatusTone; readonly word: string } | null {
  if (listing === null) return null;
  if (target === REGISTRY_KEY) {
    const registries = listing.connections.filter((connection) => connection.integrationKey === REGISTRY_KEY);
    if (registries.length === 0) return null;
    return registries.some((connection) => connection.status === 'connected') ? { tone: 'completed', word: 'Connected' } : { tone: 'planned', word: 'Added' };
  }
  const preset = presetOf(target);
  const states = preset === undefined ? [] : presetServers(preset, listing.mcpServers).map(mcpCardStatus);
  if (states.length === 0) return null;
  if (states.includes('connected')) return { tone: 'completed', word: 'Connected' };
  if (states.includes('auth_required')) return { tone: 'needs_user', word: 'Needs sign-in' };
  return { tone: 'planned', word: 'Added' };
}

function ConnectionsStep({ onBack, onLead, onOpen, dockerInstalled }: ConnectionsProps) {
  const listing = useConnections();
  const [opened, setOpened] = useState<Opened | null>(null);
  const close = () => setOpened(null);
  return (
    <Column gap={4}>
      <Column gap={1}>
        <Row gap={2}>
          <Text as="h2" variant="heading">Connections</Text>
          <Badge variant="outline">Optional</Badge>
        </Row>
        <Text variant="small" muted>Link the services your projects use. You can do this any time from Settings → Connections.</Text>
      </Column>
      <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
        {TEASERS.map((teaser) => {
          const status = statusOf(teaser.target, listing);
          const next = openedOf(teaser.target, listing);
          return (
            <div key={teaser.name} className="flex items-start gap-3 rounded-md border border-border p-3">
              {'brand' in teaser ? <BrandIcon name={teaser.brand} size={20} tile /> : <Monogram name={teaser.name} />}
              <Column gap={1} className="min-w-0 flex-1">
                <Row gap={2} wrap>
                  <Text variant="label">{teaser.name}</Text>
                  {status !== null && <StatusBadge tone={status.tone}>{status.word}</StatusBadge>}
                </Row>
                <Text variant="small" muted>{teaser.text}</Text>
                <div><Button size="sm" disabled={teaser.target === REGISTRY_KEY && !dockerInstalled} onClick={() => setOpened(next)}>{isAdded(next) ? 'Configure' : 'Connect'}</Button></div>
              </Column>
            </div>
          );
        })}
      </div>
      <Footer>
        <Button variant="ghost" onClick={onBack}>Back</Button>
        <span className="flex-1" />
        <Button onClick={onLead}>Go to Lead Chat</Button>
        <Button variant="primary" iconRight="arrow-right" onClick={onOpen}>Open Relay</Button>
      </Footer>
      {opened?.kind === 'registry' && <IntegrationModal connection={opened.connection} onClose={close} />}
      {opened?.kind === 'mcp' && <McpServerSheet server={opened.server} preset={opened.preset} onClose={close} />}
    </Column>
  );
}
