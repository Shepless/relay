import { isValidRunnerId, type RegistryAgent, type RpcOutput, type Subscription } from '@relay-v3/contract';
import { useEffect, useState } from 'react';
import { messageOf } from '../transport/error';
import { useLastReady, useTransport, useView } from '../transport/react';
import { Badge } from './relay/Badge';
import { Button } from './relay/Button';
import { Select } from './relay/Form';
import { Column, Row, Text } from './relay/Layout';
import { StatusBadge, type StatusTone } from './relay/Status';
import { SubscriptionAuthSheet } from './SubscriptionAuthSheet';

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
/** Every AI CLI Relay ships support for. `install` marks those Relay can fetch itself; Antigravity comes from its own site. */
const AI_CLIS = [
  { key: 'claude', label: 'Claude Code', install: true },
  { key: 'copilot', label: 'GitHub Copilot', install: true },
  { key: 'codex', label: 'Codex', install: true },
  { key: 'agy', label: 'Antigravity', install: false },
] as const;
type AiCliKey = (typeof AI_CLIS)[number]['key'];
const isBuiltIn = (value: string): value is AiCliKey => AI_CLIS.some((cli) => cli.key === value);

/** The built-in AI CLIs the host scan found, with their scan result. */
export const foundAiClis = (capabilities: Capabilities) =>
  AI_CLIS.flatMap((cli) => {
    const found = capabilities[cli.key];
    return found?.installed === true ? [{ ...cli, tool: found }] : [];
  });

interface ToolRowProps {
  readonly label: string;
  readonly optional: boolean;
  readonly hint: string;
  readonly tool: Tool;
  readonly onSignIn?: () => void;
  readonly signInBusy?: boolean;
}

export function ToolRow({ label, optional, hint, tool, onSignIn, signInBusy }: ToolRowProps) {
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
  const [error, setError] = useState<string | null>(null);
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
      setError(messageOf(failure));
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
  const [error, setError] = useState<string | null>(null);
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
        setError(messageOf(failure));
      },
    );
  };
  const installBuiltIn = async (cli: InstallableCli) => {
    const environment = await socket.call('global.host.environment', { op: 'installCli', clis: [cli.key] });
    onResult(environment.capabilities);
    const failure = (environment.installResults ?? []).find((result) => !result.ok);
    if (failure !== undefined) throw new Error(`${cli.label}: ${failure.error ?? 'install failed'}`);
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
  if (found.length === 0 && added.length === 0) return null;
  return (
    <div className="flex flex-col divide-y divide-border rounded-md border border-border">
      {found.map((cli) => (
        <ToolRow key={cli.key} label={cli.label} optional={false} hint="" tool={cli.tool} onSignIn={() => signIn.openBuiltIn(cli.key, cli.label)} signInBusy={signIn.pending === cli.key} />
      ))}
      {added.map((subscription) => (
        <ToolRow key={subscription.id} label={subscription.label} optional={false} hint="" tool={toolOfSubscription(subscription)} onSignIn={() => signIn.open({ match: subscription.id, snapshot: subscription })} />
      ))}
    </div>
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
      <Text variant="overline">AI CLIs</Text>
      <AiCliRows capabilities={capabilities} subscriptions={signIn.subscriptions} signIn={signIn} />
      {options.length > 0 && (
        <Row gap={2} wrap>
          <Select className="min-w-48 flex-1" aria-label="AI CLI to install" value={choice} options={options} disabled={connect.busy} onValueChange={setChoice} />
          {native ? (
            <Button size="sm" variant="ghost" icon="rotate-cw" onClick={recheck}>Check again</Button>
          ) : (
            <Button variant="primary" size="sm" icon="plus" loading={connect.busy} disabled={builtIn === undefined && agent === undefined} onClick={install}>{connect.busy ? 'Installing…' : 'Install & connect'}</Button>
          )}
        </Row>
      )}
      {loading && <Text variant="small" muted>Loading more AI CLIs…</Text>}
      {native && <Text variant="small" muted>{builtIn.label} is installed from its own site, then Check again.</Text>}
      {connect.error !== null && <Text variant="small" className="text-destructive">{connect.error}</Text>}
      {signIn.target !== undefined && <SubscriptionAuthSheet key={signIn.target.id} subscription={signIn.target} onClose={signIn.close} />}
    </Column>
  );
}
