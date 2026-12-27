import { mcpCardStatus, type IntegrationConnection, type McpServer, type RpcOutput } from '@relay-v3/contract';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { homeHref, navigate, projectHref } from '../layouts/nav';
import { messageOf } from '../transport/error';
import { useLastReady, useTransport, useView } from '../transport/react';
import { cn } from '../ui/cn';
import { RelayLogo } from '../ui/relay-logo';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';
import { folderOf } from './AddProjectModal';
import { FolderInspectionCallout, useFolderInspection, type FolderInspection } from './FolderInspectionCallout';
import { FolderPicker } from './FolderPicker';
import { IntegrationModal } from './IntegrationModal';
import { McpServerSheet } from './McpServerSheet';
import { MCP_PRESETS, presetServers, type McpPreset } from './mcp-presets';
import { BrandIcon } from './relay/BrandIcon';
import { Button, IconButton } from './relay/Button';
import { Callout, Skeleton } from './relay/Extras';
import { Field, Input } from './relay/Form';
import { Column, Row, Text } from './relay/Layout';
import { FlatGroup, FlatList, FlatListRow, IconTile } from './relay/Panel';
import { SegmentedControl } from './relay/SegmentedControl';
import { StatusIcon, type StatusTone } from './relay/Status';
import { foundAiClis, ToolRow, ToolStatus, useAddedAiCliTools, WIZARD_TILE_DIVIDER, WizardAiClis, type Tool } from './WizardAiClis';
import { ExitPresence } from '../ui/presence';

type Environment = RpcOutput<'global.host.environment'>;
type Capabilities = Environment['capabilities'];
type Step = 1 | 2 | 3;
type Source = 'folder' | 'clone';

const STEPS = [
  { full: 'This machine', short: 'Machine' },
  { full: 'First project', short: 'Project' },
  { full: 'Connections', short: 'Connections' },
] as const;
const SOURCES = [{ value: 'folder', label: 'Local folder' }, { value: 'clone', label: 'Clone URL' }] as const;
const GROUPS = [
  {
    title: 'Git & pull requests',
    tools: [
      { key: 'git', label: 'git', optional: false, icon: 'git-branch', hint: 'Install git to work with repositories.' },
      { key: 'gh', label: 'GitHub CLI (gh)', optional: true, brand: 'github', hint: 'Needed for pull-request delivery. Run gh auth login in a terminal.' },
    ],
  },
  {
    title: 'Container runtime',
    tools: [
      { key: 'docker', label: 'Docker', optional: true, brand: 'docker', hint: 'Only needed for Docker Compose previews and image builds. Install Docker Desktop or OrbStack.' },
    ],
  },
] as const;
const REGISTRY_KEY = 'docker-registry';
const INTEGRATIONS_VIEW = { name: 'integrations' } as const;
/** `target` is an `MCP_PRESETS` id, or the Docker registry connection. */
const TEASERS = [
  { name: 'Jira', target: 'jira', icon: 'square-kanban', text: 'Turn issues into milestones and slices.' },
  { name: 'GitHub', target: 'github', brand: 'github', text: 'Pull requests and issues through gh.' },
  { name: 'Cloudflare', target: 'cloudflare', icon: 'globe', text: 'Deploy Workers and pages from releases.' },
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
  const phone = useMediaQuery(BELOW_MD);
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
    <div className="fixed inset-0 z-40 flex flex-col overflow-y-auto bg-background md:bg-frame md:p-6">
      <div
        role="region"
        aria-label="First-run setup"
        data-state={phone ? undefined : 'open'}
        className="motion-modal flex min-h-full w-full flex-col bg-background md:m-auto md:min-h-0 md:w-sheet-lg md:max-w-sheet-lg md:overflow-hidden md:rounded-lg md:border md:border-raised-edge md:shadow-window"
      >
        <div className="sticky top-0 z-10 flex flex-col gap-3 border-b border-hairline bg-background px-4 py-3 md:static md:gap-4 md:border-b-0 md:px-6 md:pt-5 md:pb-0">
          <Row gap={3}>
            <RelayLogo className="size-7 shrink-0" />
            <Text as="h1" variant="heading" className="min-w-0 flex-1 truncate">Welcome to Relay</Text>
            <Button variant="ghost" size="sm" onClick={() => finish()}>Skip setup</Button>
          </Row>
          <Stepper step={step} />
        </div>
        {failure !== null && (
          <div className="px-4 pt-4 md:px-6">
            <Callout tone="attention" icon="triangle-alert" title="Relay could not save your choice" description={failure} />
          </div>
        )}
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
    <ol className="grid grid-cols-3 gap-1.5" aria-label={`Setup progress, step ${step} of ${STEPS.length}`}>
      {STEPS.map((entry, index) => {
        const number = index + 1;
        const active = step === number;
        return (
          <li key={entry.full} aria-current={active ? 'step' : undefined} className="flex min-w-0 flex-col gap-1.5">
            <span className={cn('h-[3px] rounded-full', step >= number ? 'bg-primary' : 'bg-selected')} />
            <span className={cn('truncate text-[11px] leading-4 font-medium tabular-nums md:text-xs md:leading-[18px]', active ? 'text-foreground' : 'text-muted-foreground')}>
              {number} · <span className="hidden md:inline">{entry.full}</span><span className="md:hidden">{entry.short}</span>
            </span>
          </li>
        );
      })}
    </ol>
  );
}

function StepBody({ children }: { readonly children: ReactNode }) {
  return <div className="flex min-w-0 flex-1 flex-col gap-5 px-4 pt-4 pb-1 md:px-6 md:pt-5">{children}</div>;
}

function Footer({ children }: { readonly children: ReactNode }) {
  return (
    <footer className="sticky bottom-0 z-10 mt-4 flex flex-nowrap items-center gap-2 border-t border-hairline bg-background px-4 pt-2.5 pb-[max(0.625rem,env(safe-area-inset-bottom))] md:static md:px-6 md:py-3.5">
      {children}
    </footer>
  );
}

function BackButton({ onBack }: { readonly onBack: () => void }) {
  return (
    <>
      <IconButton icon="arrow-left" label="Back" variant="ghost" className="shrink-0 md:hidden" onClick={onBack} />
      <Button variant="ghost" icon="arrow-left" className="hidden md:inline-flex" onClick={onBack}>Back</Button>
    </>
  );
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

function Summary({ tools, onRecheck }: { readonly tools: readonly Tool[]; readonly onRecheck: () => void }) {
  const readyCount = tools.filter((tool) => tool.state === 'ready').length;
  const needsAuth = tools.filter((tool) => tool.state === 'needs_auth').length;
  const tone: StatusTone = needsAuth > 0 ? 'needs_user' : readyCount === tools.length ? 'completed' : 'planned';
  return (
    <div role="status" className="flex items-center gap-2.5 rounded-md border border-edge bg-card px-3 py-2.5">
      <StatusIcon tone={tone} size={16} />
      <span className="min-w-0 flex-1 text-[13px] leading-[18px] tabular-nums">
        <span className="font-medium text-foreground">{readyCount} of {tools.length} ready</span>
        {needsAuth > 0 && <span className="text-muted-foreground"> · {needsAuth} needs sign-in</span>}
      </span>
      <Button size="sm" variant="ghost" icon="rotate-cw" onClick={onRecheck}>Check again</Button>
    </div>
  );
}

function MachineShimmer() {
  return (
    <>
      <div role="status" aria-busy="true" className="flex items-center gap-2.5 rounded-md border border-edge bg-card px-3 py-2.5">
        <StatusIcon tone="building" size={16} className="text-muted-foreground" />
        <span className="min-w-0 flex-1 text-[13px] leading-[18px] text-muted-foreground">Checking this machine…</span>
        <Button size="sm" variant="ghost" icon="rotate-cw" disabled>Check again</Button>
      </div>
      <FlatList aria-label="Checking this machine" className="max-md:-mx-4">
        {[['w-2/5', 'w-3/5'], ['w-1/3', 'w-1/2'], ['w-2/5', 'w-2/5']].map(([titleW, subW], index) => (
          <FlatListRow key={index} className={cn(WIZARD_TILE_DIVIDER, 'hover:bg-transparent focus-within:bg-transparent')}>
            <div className="flex min-h-[52px] items-center gap-3 px-4 py-2 max-md:py-3 md:px-3">
              <Skeleton className="size-7 rounded-md" />
              <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                <Skeleton className={cn('h-2.5', titleW)} />
                <Skeleton className={cn('h-2', subW)} />
              </div>
              <Skeleton className="h-2.5 w-14" />
            </div>
          </FlatListRow>
        ))}
      </FlatList>
    </>
  );
}

function MachineStep({ onNext }: { readonly onNext: () => void }) {
  const { probe, setProbe, recheck } = useProbe();
  const capabilities = probe !== null && 'capabilities' in probe ? probe.capabilities : null;
  const addedClis = useAddedAiCliTools();
  const foundClis = capabilities === null ? [] : foundAiClis(capabilities);
  const tools = capabilities === null ? [] : [...foundClis.map((cli) => cli.tool), ...addedClis, capabilities.git, capabilities.gh, capabilities.docker];
  return (
    <>
      <StepBody>
        <Column gap={1}>
          <Text as="h2" variant="heading">This machine</Text>
          <Text variant="small" muted>Relay checked what’s installed. Sign in to anything flagged, or carry on — you can fix it later in Settings.</Text>
        </Column>
        {probe === null && <MachineShimmer />}
        {capabilities !== null && <Summary tools={tools} onRecheck={recheck} />}
        {probe !== null && 'error' in probe && (
          <Callout
            tone="destructive"
            icon="circle-alert"
            title="Relay could not check this machine"
            description={probe.error}
            actions={<Button size="sm" onClick={() => recheck()}>Check again</Button>}
          />
        )}
        {capabilities !== null && (
          <>
            <WizardAiClis capabilities={capabilities} recheck={recheck} onResult={(next) => setProbe({ capabilities: next })} />
            {GROUPS.map((group) => (
              <FlatGroup key={group.title} label={group.title} className="max-md:-mx-4">
                <FlatList aria-label={group.title}>
                  {group.tools.map((entry) => {
                    const tool = capabilities[entry.key];
                    if (tool === undefined) return null;
                    const leading = 'brand' in entry
                      ? <BrandIcon name={entry.brand} size={16} tile className="size-7 rounded-md" />
                      : <IconTile icon={entry.icon} />;
                    return <ToolRow key={entry.key} leading={leading} label={entry.label} optional={entry.optional} hint={entry.hint} tool={tool} />;
                  })}
                </FlatList>
              </FlatGroup>
            ))}
          </>
        )}
      </StepBody>
      <Footer>
        <span className="hidden flex-1 md:block" />
        <Button variant="primary" iconRight="arrow-right" className="max-md:flex-1" onClick={onNext}>Continue</Button>
      </Footer>
    </>
  );
}

function FolderFields({ folder, projectsDir, inspection, onFolder }: { readonly folder: string; readonly projectsDir: string | undefined; readonly inspection: FolderInspection; readonly onFolder: (folder: string) => void }) {
  const [browsing, setBrowsing] = useState(false);
  const typed = folder.trim();
  if (browsing) {
    return (
      <div className="overflow-hidden rounded-md border border-edge bg-card">
        <FolderPicker
          start={typed.startsWith('/') ? typed : (projectsDir ?? '~')}
          projectsDir={projectsDir}
          onPick={(path) => {
            onFolder(path);
            setBrowsing(false);
          }}
          onCancel={() => setBrowsing(false)}
        />
      </div>
    );
  }
  return (
    <Column gap={3}>
      {/* The hint/error sits outside Field so Browse… aligns with the input, not the note under it. */}
      <div className="flex min-w-0 flex-col gap-1.5">
        <div className="flex flex-col items-stretch gap-2 sm:flex-row sm:items-end">
          <div className="min-w-0 flex-1">
            <Field label="Folder">
              <Input code placeholder={projectsDir ? `${projectsDir}/my-app` : '~/Development/my-app'} value={folder} invalid={inspection.status === 'error'} onChange={(event) => onFolder(event.target.value)} />
            </Field>
          </div>
          <Button className="w-full sm:w-auto" onClick={() => setBrowsing(true)}>Browse…</Button>
        </div>
        {inspection.status !== 'error' && <Text variant="small" muted>Pick an existing git repository on this machine.</Text>}
      </div>
      <FolderInspectionCallout inspection={inspection} />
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
  const phone = useMediaQuery(BELOW_MD);
  const [source, setSource] = useState<Source>('folder');
  const [folder, setFolder] = useState(initialPath ?? '');
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const inspection = useFolderInspection(folder, source === 'folder');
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
    <>
      <StepBody>
        <Column gap={1}>
          <Text as="h2" variant="heading">Your first project</Text>
          <Text variant="small" muted>Point Relay at a repository on this machine, or clone one.</Text>
        </Column>
        <SegmentedControl aria-label="Project source" items={SOURCES} value={source} onValueChange={(value) => setSource(value as Source)} />
        {source === 'folder' ? (
          <FolderFields folder={folder} projectsDir={projectsDir} inspection={inspection} onFolder={setFolder} />
        ) : (
          <CloneFields url={url} cloneFolder={cloneFolder} projectsDir={projectsDir} onUrl={setUrl} />
        )}
        {failure !== null && <Callout tone="attention" icon="triangle-alert" title="Relay could not add this project" description={failure} />}
      </StepBody>
      <Footer>
        <BackButton onBack={onBack} />
        <span className="hidden flex-1 md:block" />
        <Button variant="ghost" className="shrink-0" onClick={onSkip}>{phone ? 'Skip' : 'Skip this step'}</Button>
        <Button variant="primary" iconRight="arrow-right" className="min-w-0 max-md:flex-1" disabled={!ready} loading={busy} onClick={add}>Add &amp; continue</Button>
      </Footer>
    </>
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
  const phone = useMediaQuery(BELOW_MD);
  const [opened, setOpened] = useState<Opened | null>(null);
  const close = () => setOpened(null);
  return (
    <>
      <StepBody>
        <Column gap={1}>
          <h2 className="m-0 flex items-baseline gap-1.5 heading">
            <span>Connections</span>
            <span className="text-[13px] leading-[18px] font-normal text-muted-foreground">Optional</span>
          </h2>
          <Text variant="small" muted>Link the services your projects use. You can do this any time from Settings → Accounts &amp; Connections.</Text>
        </Column>
        <FlatList aria-label="Connections" className="max-md:-mx-4">
          {TEASERS.map((teaser) => {
            const status = statusOf(teaser.target, listing);
            const next = openedOf(teaser.target, listing);
            const needsDocker = teaser.target === REGISTRY_KEY && !dockerInstalled;
            const subId = needsDocker ? 'wizard-docker-hint' : undefined;
            return (
              <FlatListRow key={teaser.name} className={WIZARD_TILE_DIVIDER}>
                <div className="flex min-h-[52px] min-w-0 items-center gap-3 px-4 py-2 max-md:py-3 md:px-3">
                  {'brand' in teaser
                    ? <BrandIcon name={teaser.brand} size={16} tile className="size-7 rounded-md" />
                    : <IconTile icon={teaser.icon} />}
                  <div className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate text-[13px] leading-[18px] font-medium text-foreground">{teaser.name}</span>
                    <span id={subId} className="truncate text-xs leading-[18px] text-muted-foreground">{teaser.text}</span>
                  </div>
                  <div className="flex shrink-0 items-center gap-2.5">
                    {status !== null && <ToolStatus tone={status.tone} word={status.word} />}
                    <Button size="sm" disabled={needsDocker} aria-describedby={subId} onClick={() => setOpened(next)}>
                      {isAdded(next) ? 'Configure' : 'Connect'}
                    </Button>
                  </div>
                </div>
              </FlatListRow>
            );
          })}
        </FlatList>
      </StepBody>
      <Footer>
        <BackButton onBack={onBack} />
        <span className="hidden flex-1 md:block" />
        <Button icon="message-square" className="shrink-0" onClick={onLead}>{phone ? 'Lead Chat' : 'Go to Lead Chat'}</Button>
        <Button variant="primary" iconRight="arrow-right" className="min-w-0 max-md:flex-1" onClick={onOpen}>Open Relay</Button>
      </Footer>
      <ExitPresence value={opened?.kind === 'registry' ? opened : null}>{(registry) => <IntegrationModal connection={registry.connection} onClose={close} />}</ExitPresence>
      <ExitPresence value={opened?.kind === 'mcp' ? opened : null}>{(mcp) => <McpServerSheet server={mcp.server} preset={mcp.preset} onClose={close} />}</ExitPresence>
    </>
  );
}
