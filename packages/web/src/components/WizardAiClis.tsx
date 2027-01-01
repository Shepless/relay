import { type RenderedSurface, problem, isValidRunnerId, type RegistryAgent, type RpcOutput, type Subscription } from '@relay-v3/contract';
import { useEffect, useState, type ReactNode } from 'react';
import { describeSurface } from '../transport/error';
import { useLastReady, useTransport, useView } from '../transport/react';
import { cn } from '../ui/cn';
import { BrandIcon } from './relay/BrandIcon';
import { brandOfProvider } from './relay/brands';
import { OwnerSurface } from './relay/OwnerSurface';
import { Button } from './relay/Button';
import { Select } from './relay/Form';
import { Column, Text } from './relay/Layout';
import { FlatGroup, FlatList, FlatListRow } from './relay/Panel';
import { StatusIcon, type StatusTone } from './relay/Status';
import { SubscriptionAuthSheet } from './SubscriptionAuthSheet';
import { ExitPresence } from '../ui/presence';

type Capabilities = RpcOutput<'global.host.environment'>['capabilities'];
export type Tool = Capabilities['claude'];

const SUBSCRIPTIONS_VIEW = { name: 'subscriptions' } as const;
const ACP = 'acp';
const TONE: Record<Tool['state'], { readonly tone: StatusTone; readonly word: string }> = {
  ready: { tone: 'completed', word: 'Ready' },
  needs_auth: { tone: 'needs_user', word: 'Needs sign-in' },
  not_running: { tone: 'held', word: 'Not running' },
  missing: { tone: 'planned', word: 'Not found' },
};
/** Every AI CLI Relay ships support for. `install` marks those Relay can fetch itself. */
const AI_CLIS = [
  { key: 'claude', label: 'Claude Code', install: true },
  { key: 'copilot', label: 'GitHub Copilot', install: true },
  { key: 'codex', label: 'Codex', install: true },
  { key: 'agy', label: 'Antigravity', install: true },
] as const;
type AiCliKey = (typeof AI_CLIS)[number]['key'];
const isBuiltIn = (value: string): value is AiCliKey => AI_CLIS.some((cli) => cli.key === value);

/** The built-in AI CLIs the host scan found, with their scan result. */
export const foundAiClis = (capabilities: Capabilities) =>
  AI_CLIS.flatMap((cli) => {
    const found = capabilities[cli.key];
    return found?.installed === true ? [{ ...cli, tool: found }] : [];
  });

/** Hairline inset past the 28px leading tile (`px-4 + size-7 + gap-3` mobile, `md:px-3 + size-7 + gap-3` desktop). */
export const WIZARD_TILE_DIVIDER = 'before:left-14 md:before:left-13';

/** Calm `StatusIcon` + sentence-case status word; phone keeps the glyph with `aria-label`. */
export function ToolStatus({ tone, word }: { readonly tone: StatusTone; readonly word: string }) {
  return (
    <span
      aria-label={word}
      className={cn(
        'inline-flex shrink-0 items-center gap-1.5 text-xs leading-[18px] whitespace-nowrap',
        tone === 'completed' ? 'text-foreground' : 'text-muted-foreground',
      )}
    >
      <StatusIcon tone={tone} size={14} />
      <span className="hidden md:inline">{word}</span>
    </span>
  );
}

interface ToolRowProps {
  readonly leading: ReactNode;
  readonly label: string;
  readonly optional: boolean;
  readonly hint: string;
  readonly tool: Tool;
  readonly onSignIn?: () => void;
  readonly signInBusy?: boolean;
}

function toolDetail(tool: Tool, hint: string): string {
  if (tool.state === 'ready') {
    if (tool.autoAdded === true) {
      return tool.version ? `${tool.version} · added as a subscription automatically` : 'Added as a subscription automatically';
    }
    return tool.version ?? tool.detail ?? 'Ready';
  }
  return tool.detail ?? hint;
}

export function ToolRow({ leading, label, optional, hint, tool, onSignIn, signInBusy }: ToolRowProps) {
  const { tone, word } = TONE[tool.state];
  return (
    <FlatListRow className={WIZARD_TILE_DIVIDER}>
      <div className="flex min-h-[52px] min-w-0 items-center gap-3 px-4 py-2 max-md:py-3 md:px-3">
        {leading}
        <div className="flex min-w-0 flex-1 flex-col">
          <span className="flex min-w-0 items-baseline gap-1.5">
            <span className="truncate text-[13px] leading-[18px] font-medium text-foreground">{label}</span>
            {optional && <span className="shrink-0 text-xs font-normal text-muted-foreground">Optional</span>}
          </span>
          {tool.state === 'not_running' && tool.detail
            ? <OwnerSurface variant="inline" failure={tool.detail} />
            : <span className="truncate text-xs leading-[18px] tabular-nums text-muted-foreground">{toolDetail(tool, hint)}</span>}
        </div>
        <div className="flex shrink-0 items-center gap-2.5">
          <ToolStatus tone={tone} word={word} />
          {tool.state === 'needs_auth' && onSignIn !== undefined && (
            <Button size="sm" loading={signInBusy === true} onClick={onSignIn}>Sign in</Button>
          )}
        </div>
      </div>
    </FlatListRow>
  );
}

/** A subscription added outside the scan (an ACP Registry agent, a custom command) read as a scan result. */
const toolOfSubscription = (subscription: Subscription): Tool => ({
  installed: true,
  state: subscription.status === 'auth_required' ? 'needs_auth' : subscription.status === 'error' ? 'not_running' : 'ready',
  version: subscription.version.current,
  detail: subscription.status === 'error' ? subscription.lastError : subscription.status === 'probing' ? 'Checking…' : null,
});

/** Subscriptions added outside the built-in scan (ACP Registry agents, custom commands). */
const addedOf = (subscriptions: readonly Subscription[] | null) => (subscriptions ?? []).filter((subscription) => !isBuiltIn(subscription.providerKey));

/** The added subscriptions' tool rows, so Step 1's summary counts every AI CLI row it shows. */
export function useAddedAiCliTools(): readonly Tool[] {
  return addedOf(useLastReady(useView(SUBSCRIPTIONS_VIEW))?.subscriptions ?? null).map(toolOfSubscription);
}

const needsSignIn = (subscription: Subscription) => subscription.status === 'auth_required' || (!subscription.auth.signedIn && subscription.status !== 'ready');

interface AuthTarget {
  /** A subscription id, or a built-in provider key whose subscription may not exist yet. */
  readonly match: string;
  /** What the sheet shows until the `subscriptions` view carries the subscription. */
  readonly snapshot?: Subscription;
}

/** The sheet's target: the live subscription from the view, falling back to the one just probed. */
function useAuth(recheck: () => void) {
  const socket = useTransport();
  const subscriptions = useLastReady(useView(SUBSCRIPTIONS_VIEW))?.subscriptions ?? null;
  const [auth, setAuth] = useState<AuthTarget | null>(null);
  const [error, setError] = useState<RenderedSurface | null>(null);
  // An exact id wins over a provider key: a Registry agent without a valid runner id is stored under id `acp`, which other ACP subscriptions share as provider key.
  const live = (match: string) => subscriptions?.find((subscription) => subscription.id === match) ?? subscriptions?.find((subscription) => subscription.providerKey === match);
  const target = auth === null ? undefined : (live(auth.match) ?? auth.snapshot);
  /** The match whose subscription is still being created; a second click must not add it again. */
  const pending = auth !== null && target === undefined ? auth.match : null;
  const open = (target: AuthTarget) => {
    setError(null);
    setAuth(target);
  };
  /** A built-in AI CLI that never signed in has no subscription yet: it is created first, and the sheet opens once the view carries it. */
  const openBuiltIn = (key: AiCliKey, label: string) => {
    if (pending === key) return;
    open({ match: key });
    if (live(key) !== undefined) return;
    socket.call('global.subscriptions.change', { op: 'add', label, providerKey: key }).catch((failure: unknown) => {
      setAuth(null);
      setError(describeSurface(failure));
    });
  };
  const close = () => {
    setAuth(null);
    recheck();
  };
  return { error, open, openBuiltIn, close, target, pending, subscriptions };
}

type Catalog = readonly RegistryAgent[] | null;

/** The ACP Registry's agents, read once; `null` while loading, empty when it cannot be reached. */
function useRegistry(): Catalog {
  const socket = useTransport();
  const [agents, setAgents] = useState<Catalog>(null);
  useEffect(() => {
    let current = true;
    socket.call('global.subscriptions.registry', {}).then(
      ({ registry }) => current && setAgents(registry),
      () => current && setAgents([]),
    );
    return () => {
      current = false;
    };
  }, [socket]);
  return agents;
}

const builtInValue = (key: string) => `builtin:${key}`;
const agentValue = (id: string) => `${ACP}:${id}`;

interface Props {
  readonly capabilities: Capabilities;
  readonly onResult: (capabilities: Capabilities) => void;
  readonly recheck: () => void;
}

/** The dropdown's choices: built-ins not yet installed, then runnable Registry agents not yet added. */
function useChoices(capabilities: Capabilities, subscriptions: readonly Subscription[] | null) {
  const registry = useRegistry();
  const taken = new Set((subscriptions ?? []).flatMap((subscription) => [subscription.id, subscription.label]));
  const agents = (registry ?? []).filter((agent) => agent.launch !== null && !taken.has(agent.id) && !taken.has(agent.name));
  const builtIns = AI_CLIS.filter((cli) => capabilities[cli.key]?.installed !== true);
  const options = [
    ...builtIns.map((cli) => ({ value: builtInValue(cli.key), label: cli.label })),
    ...agents.map((agent) => ({ value: agentValue(agent.id), label: agent.name })),
  ];
  return { loading: registry === null, builtIns, agents, options };
}

/** One-click install and connect for the picked choice; a CLI that still needs sign-in hands over to the auth sheet. */
function useConnect(onResult: Props['onResult'], signIn: ReturnType<typeof useAuth>) {
  const socket = useTransport();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<RenderedSurface | null>(null);
  const run = (work: () => Promise<void>, done: () => void) => {
    setBusy(true);
    setError(null);
    work().then(
      () => {
        setBusy(false);
        done();
      },
      (failure: unknown) => {
        setBusy(false);
        setError(describeSurface(failure));
      },
    );
  };
  const installBuiltIn = async (cli: InstallableCli) => {
    const environment = await socket.call('global.host.environment', { op: 'installCli', clis: [cli.key] });
    onResult(environment.capabilities);
    const failure = (environment.installResults ?? []).find((result) => !result.ok);
    if (failure !== undefined) throw problem('tool_install_failed', { tool: cli.label }, failure.error ?? '');
    if (environment.capabilities[cli.key]?.state === 'needs_auth') signIn.openBuiltIn(cli.key, cli.label);
  };
  const addAgent = async (picked: RegistryAgent) => {
    if (picked.launch === null) return;
    const id = isValidRunnerId(picked.id) ? { id: picked.id } : {};
    await socket.call('global.subscriptions.change', { op: 'add', ...id, label: picked.name, providerKey: ACP, launch: picked.launch });
    const probed = await socket.call('global.subscriptions.probe', id);
    const subscription = probed.subscriptions.find((each) => each.id === picked.id) ?? probed.subscriptions.find((each) => each.label === picked.name && each.providerKey === ACP);
    if (subscription !== undefined && needsSignIn(subscription)) signIn.open({ match: subscription.id, snapshot: subscription });
  };
  return { busy, error: error ?? signIn.error, installBuiltIn: (cli: InstallableCli, done: () => void) => run(() => installBuiltIn(cli), done), addAgent: (agent: RegistryAgent, done: () => void) => run(() => addAgent(agent), done) };
}

type InstallableCli = Extract<(typeof AI_CLIS)[number], { install: true }>;

/** The AI CLIs the scan found plus the subscriptions added outside it, each with live status and its own Sign in. */
function AiCliRows({ capabilities, subscriptions, signIn }: { readonly capabilities: Capabilities; readonly subscriptions: readonly Subscription[] | null; readonly signIn: ReturnType<typeof useAuth> }) {
  const found = foundAiClis(capabilities);
  const added = addedOf(subscriptions);
  const count = found.length + added.length;
  return (
    <FlatGroup label="AI CLIs" count={count > 0 ? count : undefined} className="max-md:-mx-4">
      {count > 0 && (
        <FlatList aria-label="AI CLIs">
          {found.map((cli) => (
            <ToolRow
              key={cli.key}
              leading={<BrandIcon name={brandOfProvider(cli.key)} size={16} tile className="size-7 rounded-md" />}
              label={cli.label}
              optional={false}
              hint=""
              tool={cli.tool}
              onSignIn={() => signIn.openBuiltIn(cli.key, cli.label)}
              signInBusy={signIn.pending === cli.key}
            />
          ))}
          {added.map((subscription) => (
            <ToolRow
              key={subscription.id}
              leading={<BrandIcon name={brandOfProvider(subscription.providerKey)} size={16} tile className="size-7 rounded-md" />}
              label={subscription.label}
              optional={false}
              hint=""
              tool={toolOfSubscription(subscription)}
              onSignIn={() => signIn.open({ match: subscription.id, snapshot: subscription })}
            />
          ))}
        </FlatList>
      )}
    </FlatGroup>
  );
}

/** First-run Step 1's AI CLIs: the ones found or added, with sign-in, and one dropdown to install and connect any other. */
export function WizardAiClis({ capabilities, onResult, recheck }: Props) {
  const signIn = useAuth(recheck);
  const { loading, builtIns, agents, options } = useChoices(capabilities, signIn.subscriptions);
  const connect = useConnect(onResult, signIn);
  const [choice, setChoice] = useState('');
  const builtIn = builtIns.find((cli) => builtInValue(cli.key) === choice);
  const agent = agents.find((each) => agentValue(each.id) === choice);
  const native = builtIn !== undefined && !builtIn.install;
  const reset = () => setChoice('');
  const install = () => {
    if (builtIn?.install === true) connect.installBuiltIn(builtIn, reset);
    else if (agent !== undefined) connect.addAgent(agent, reset);
  };

  return (
    <Column gap={2}>
      <AiCliRows capabilities={capabilities} subscriptions={signIn.subscriptions} signIn={signIn} />
      {options.length > 0 && (
        <div className="mt-1 flex flex-col gap-2 rounded-md border border-edge bg-card p-2.5 md:flex-row md:items-center md:px-3">
          <span className="hidden shrink-0 text-[13px] leading-[18px] text-muted-foreground md:inline">Add another AI CLI</span>
          <Select className="w-full min-w-0 md:flex-1" aria-label="AI CLI to install" value={choice} options={options} disabled={connect.busy} onValueChange={setChoice} />
          {native ? (
            <Button size="sm" variant="ghost" icon="rotate-cw" className="w-full md:w-auto" onClick={recheck}>Check again</Button>
          ) : (
            <Button size="sm" icon="plus" loading={connect.busy} disabled={builtIn === undefined && agent === undefined} className="w-full md:w-auto" onClick={install}>{connect.busy ? 'Installing…' : 'Install & connect'}</Button>
          )}
        </div>
      )}
      {loading && <Text variant="small" muted>Loading more AI CLIs…</Text>}
      {native && <Text variant="small" muted>{builtIn.label} is installed from its own site, then Check again.</Text>}
      {connect.error !== null && <OwnerSurface variant="inline" surface={connect.error} />}
      <ExitPresence value={signIn.target ?? null}>{(target) => <SubscriptionAuthSheet key={target.id} subscription={target} onClose={signIn.close} />}</ExitPresence>
    </Column>
  );
}
