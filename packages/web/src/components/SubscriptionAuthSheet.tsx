import {
  isAllowedAuthUrl,
  providerAuthSpec,
  subscriptionSecretKeyProblems,
  type RpcInput,
  type RpcOutput,
  type Subscription,
  type SubscriptionAuthFlow,
  type SubscriptionAuthInteraction,
  type SubscriptionSecretHint,
} from '@relay-v3/contract';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { messageOf } from '../transport/error';
import { useTransport } from '../transport/react';
import { Badge } from './relay/Badge';
import { Button } from './relay/Button';
import { Callout } from './relay/Extras';
import { Field, Input, Select } from './relay/Form';
import { Icon } from './relay/Icon';
import { Column, Divider, Row, Text } from './relay/Layout';
import { SegmentedControl } from './relay/SegmentedControl';
import { StatusBadge, type StatusTone } from './relay/Status';
import { Sheet } from './relay/Templates';

export type AuthSheetTab = 'interactive' | 'secret';

type SignInInput = RpcInput<'global.subscriptions.signIn'>;
type SignInOutput = RpcOutput<'global.subscriptions.signIn'>;

const CODE_FORM = 'subscription-auth-code-form';
const SECRET_FORM = 'subscription-auth-secret-form';
const COPY_RESET_MS = 2_000;

const MODE_ITEMS: readonly { readonly value: AuthSheetTab; readonly label: string }[] = [
  { value: 'interactive', label: 'Interactive sign-in' },
  { value: 'secret', label: 'Token / API key' },
];

/** Whether an interactive auth flow is currently running or awaiting owner action. */
export function isActiveAuthFlow(flow: SubscriptionAuthFlow | null | undefined): boolean {
  return flow != null && (flow.phase === 'starting' || flow.phase === 'waiting' || flow.phase === 'verifying');
}

/** Transient copy-to-clipboard button state with automatic timer cleanup on unmount. */
function useCopy() {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (timer.current !== null) clearTimeout(timer.current);
    };
  }, []);
  const copy = (text: string) => {
    void navigator.clipboard
      ?.writeText(text)
      .then(() => {
        if (!mounted.current) return;
        setCopied(true);
        if (timer.current !== null) clearTimeout(timer.current);
        timer.current = setTimeout(() => setCopied(false), COPY_RESET_MS);
      })
      .catch(() => undefined);
  };
  return { copied, copy };
}

interface MethodChoice {
  readonly id: string;
  readonly label: string;
  readonly description: string;
}

function interactiveMethodsFor(subscription: Subscription): readonly MethodChoice[] {
  const spec = providerAuthSpec(subscription.providerKey);
  if (spec.methods.length > 0) return spec.methods;
  return subscription.auth.authMethods.map((method) => ({
    id: method.id,
    label: method.name,
    description: method.description ?? 'Authenticate via ACP.',
  }));
}

function hostOf(rawUrl: string): string | null {
  try {
    return new URL(rawUrl).hostname;
  } catch {
    return null;
  }
}

function isDeviceCodeDisabledError(providerKey: string, message: string | null): boolean {
  return providerKey === 'codex' && message !== null && /(?:403|404|device[\s_-]*code|device\s+auth)/i.test(message);
}

function FlowStatusBadge({ flow }: { readonly flow: SubscriptionAuthFlow | null }) {
  if (flow === null) return null;
  if (flow.phase === 'waiting' && flow.interaction?.kind === 'command') return <Badge>Manual</Badge>;
  const map: Readonly<Record<SubscriptionAuthFlow['phase'], { readonly tone: StatusTone; readonly label: string }>> = {
    starting: { tone: 'building', label: 'Starting' },
    waiting: flow.interaction?.kind === 'device_code' ? { tone: 'building', label: 'Polling' } : { tone: 'needs_user', label: 'Waiting for code' },
    verifying: { tone: 'building', label: 'Verifying' },
    succeeded: { tone: 'completed', label: 'Succeeded' },
    failed: { tone: 'failed', label: 'Failed' },
    cancelled: { tone: 'planned', label: 'Cancelled' },
  };
  const badge = map[flow.phase];
  return <StatusBadge tone={badge.tone}>{badge.label}</StatusBadge>;
}

/** Encapsulates `global.subscriptions.signIn` calls and live-view fallback flow state. */
function useAuthCalls(subscription: Subscription) {
  const socket = useTransport();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusNote, setStatusNote] = useState<string | null>(null);
  const [fallbackFlow, setFallbackFlow] = useState<SubscriptionAuthFlow | null>(null);
  const viewFlow = subscription.auth.authFlow ?? null;
  useEffect(() => {
    setFallbackFlow(null);
  }, [viewFlow]);

  const send = async (input: SignInInput): Promise<SignInOutput | null> => {
    setPending(true);
    setError(null);
    setStatusNote(null);
    try {
      const output = await socket.call('global.subscriptions.signIn', input);
      if (output.flow !== null) setFallbackFlow(output.flow);
      if (output.status === 'failed' && output.flow === null) {
        setError(output.message);
      } else if (input.op === 'setSecret' || input.op === 'clearSecret') {
        setStatusNote(output.message);
      }
      return output;
    } catch (failure: unknown) {
      setError(messageOf(failure));
      return null;
    } finally {
      setPending(false);
    }
  };

  const probe = async () => {
    setPending(true);
    setError(null);
    try {
      await socket.call('global.subscriptions.probe', { id: subscription.id, force: true });
    } catch (failure: unknown) {
      setError(messageOf(failure));
    } finally {
      setPending(false);
    }
  };

  return { flow: viewFlow ?? fallbackFlow, pending, error, statusNote, send, probe };
}

interface SubscriptionAuthSheetProps {
  readonly subscription: Subscription;
  readonly initialTab?: AuthSheetTab | undefined;
  readonly onClose: () => void;
}

/** Interactive sign-in, device-code polling, and SecretBox token/API-key management for one subscription. */
export function SubscriptionAuthSheet({ subscription, initialTab, onClose }: SubscriptionAuthSheetProps) {
  const methods = interactiveMethodsFor(subscription);
  const calls = useAuthCalls(subscription);
  const hasInteractive = methods.length > 0 || isActiveAuthFlow(calls.flow);
  const [tab, setTab] = useState<AuthSheetTab>(() => {
    if (!hasInteractive) return 'secret';
    return initialTab ?? 'interactive';
  });
  const [code, setCode] = useState('');
  const [secretCanSave, setSecretCanSave] = useState(false);

  const active = isActiveAuthFlow(calls.flow);
  const interaction = active ? calls.flow?.interaction ?? null : null;
  const title = tab === 'secret'
    ? `Manage token / API key`
    : subscription.auth.signedIn
      ? `Re-authenticate ${subscription.label}`
      : `Sign in to ${subscription.label}`;

  const submitCode = () => {
    const trimmed = code.trim();
    if (trimmed === '') return;
    setCode('');
    void calls.send({ op: 'submit', id: subscription.id, code: trimmed });
  };

  const footer = buildFooter({
    tab,
    flow: calls.flow,
    interaction,
    pending: calls.pending,
    codeReady: code.trim() !== '',
    secretCanSave,
    onCancelFlow: () => void calls.send({ op: 'cancel', id: subscription.id }),
    onProbe: () => void calls.probe(),
    onClose,
  });

  return (
    <Sheet
      open
      kind="form"
      title={title}
      breadcrumb={`Subscriptions · ${subscription.id}`}
      badges={tab === 'interactive' ? <FlowStatusBadge flow={calls.flow} /> : undefined}
      onOpenChange={(open) => !open && onClose()}
      footer={footer}
    >
      <Column gap={4} className="px-4 py-4 md:px-6">
        {hasInteractive && (
          <SegmentedControl
            aria-label="Authentication mode"
            items={MODE_ITEMS}
            value={tab}
            onValueChange={(next) => setTab(next as AuthSheetTab)}
          />
        )}
        {calls.error !== null && (
          <div role="alert">
            <Callout tone="destructive" icon="octagon-x" title="Request failed" description={calls.error} />
          </div>
        )}
        {tab === 'interactive' ? (
          <InteractiveBody
            subscription={subscription}
            methods={methods}
            flow={calls.flow}
            pending={calls.pending}
            code={code}
            onCodeChange={setCode}
            onStart={(methodId) => void calls.send({ op: 'start', id: subscription.id, methodId })}
            onSubmitCode={submitCode}
            onSwitchToSecret={() => setTab('secret')}
          />
        ) : (
          <SecretTabBody
            subscription={subscription}
            pending={calls.pending}
            statusNote={calls.statusNote}
            onCanSaveChange={setSecretCanSave}
            onSetSecret={(envKey, value) => void calls.send({ op: 'setSecret', id: subscription.id, envKey, value })}
            onClearSecret={(envKey) => void calls.send({ op: 'clearSecret', id: subscription.id, envKey })}
            onProbe={() => void calls.probe()}
          />
        )}
      </Column>
    </Sheet>
  );
}

interface FooterParams {
  readonly tab: AuthSheetTab;
  readonly flow: SubscriptionAuthFlow | null;
  readonly interaction: SubscriptionAuthInteraction | null;
  readonly pending: boolean;
  readonly codeReady: boolean;
  readonly secretCanSave: boolean;
  readonly onCancelFlow: () => void;
  readonly onProbe: () => void;
  readonly onClose: () => void;
}

function buildInteractionFooter(
  interaction: SubscriptionAuthInteraction,
  verifying: boolean,
  { pending, codeReady, onCancelFlow, onProbe, onClose }: Pick<FooterParams, 'pending' | 'codeReady' | 'onCancelFlow' | 'onProbe' | 'onClose'>,
): ReactNode {
  switch (interaction.kind) {
    case 'browser_code':
      return (
        <>
          <Button disabled={pending} onClick={onCancelFlow}>Cancel</Button>
          <Button variant="primary" type="submit" form={CODE_FORM} loading={verifying} disabled={pending || verifying || !codeReady}>
            {verifying ? 'Verifying…' : 'Complete sign-in'}
          </Button>
        </>
      );
    case 'device_code':
      return <Button disabled={pending} onClick={onCancelFlow}>Cancel</Button>;
    case 'command':
      return (
        <>
          <Button onClick={onClose}>Close</Button>
          <Button variant="primary" disabled={pending} onClick={onProbe}>Refresh now</Button>
        </>
      );
  }
}

function buildFooter(params: FooterParams): ReactNode {
  const { tab, flow, interaction, pending, secretCanSave, onCancelFlow, onClose } = params;
  if (tab === 'secret') {
    return (
      <>
        <Button onClick={onClose}>Close</Button>
        <Button variant="primary" type="submit" form={SECRET_FORM} disabled={pending || !secretCanSave}>Save &amp; verify</Button>
      </>
    );
  }
  const phase = flow?.phase;
  if (phase === 'starting') return <Button disabled={pending} onClick={onCancelFlow}>Cancel</Button>;
  if (interaction !== null) return buildInteractionFooter(interaction, phase === 'verifying', params);
  if (phase === 'verifying') return <Button disabled={pending} onClick={onCancelFlow}>Cancel</Button>;
  if (phase === 'succeeded') return <Button variant="primary" onClick={onClose}>Done</Button>;
  return <Button onClick={onClose}>Close</Button>;
}

interface InteractiveBodyProps {
  readonly subscription: Subscription;
  readonly methods: readonly MethodChoice[];
  readonly flow: SubscriptionAuthFlow | null;
  readonly pending: boolean;
  readonly code: string;
  readonly onCodeChange: (value: string) => void;
  readonly onStart: (methodId: string) => void;
  readonly onSubmitCode: () => void;
  readonly onSwitchToSecret: () => void;
}

interface ActiveInteractionStepProps {
  readonly providerKey: string;
  readonly interaction: SubscriptionAuthInteraction;
  readonly verifying: boolean;
  readonly pending: boolean;
  readonly code: string;
  readonly onCodeChange: (value: string) => void;
  readonly onSubmitCode: () => void;
}

function ActiveInteractionStep({ providerKey, interaction, verifying, pending, code, onCodeChange, onSubmitCode }: ActiveInteractionStepProps) {
  switch (interaction.kind) {
    case 'browser_code':
      return (
        <BrowserCodeStep
          providerKey={providerKey}
          interaction={interaction}
          verifying={verifying}
          pending={pending}
          code={code}
          onCodeChange={onCodeChange}
          onSubmit={onSubmitCode}
        />
      );
    case 'device_code':
      return <DeviceCodeStep providerKey={providerKey} interaction={interaction} verifying={verifying} />;
    case 'command':
      return <CommandFallbackBox command={interaction.command} prompt={interaction.prompt} />;
  }
}

function FlowSpinnerBox({ verifying }: { readonly verifying: boolean }) {
  return (
    <Row gap={3} className="rounded-md border border-border bg-background p-3">
      <Icon name="loader-circle" className="text-info motion-safe:animate-spin" />
      <Column gap={0} className="flex-1">
        <Text variant="label">
          <span role="status">{verifying ? 'Verifying sign-in…' : 'Starting sign-in…'}</span>
        </Text>
        <Text variant="small" muted>
          {verifying ? 'Checking credentials with the provider on this host.' : 'Launching the provider auth flow on this host.'}
        </Text>
      </Column>
    </Row>
  );
}

function InteractiveBody({ subscription, methods, flow, pending, code, onCodeChange, onStart, onSubmitCode, onSwitchToSecret }: InteractiveBodyProps) {
  if (flow !== null && isActiveAuthFlow(flow)) {
    if (flow.phase === 'starting') return <FlowSpinnerBox verifying={false} />;
    if (flow.interaction !== null) {
      return (
        <ActiveInteractionStep
          providerKey={subscription.providerKey}
          interaction={flow.interaction}
          verifying={flow.phase === 'verifying'}
          pending={pending}
          code={code}
          onCodeChange={onCodeChange}
          onSubmitCode={onSubmitCode}
        />
      );
    }
    if (flow.phase === 'verifying') return <FlowSpinnerBox verifying />;
  }
  return (
    <MethodPicker
      subscription={subscription}
      methods={methods}
      flow={flow}
      pending={pending}
      onStart={onStart}
      onSwitchToSecret={onSwitchToSecret}
    />
  );
}

function TerminalFlowCallout({ subscription, flow, onSwitchToSecret }: { readonly subscription: Subscription; readonly flow: SubscriptionAuthFlow | null; readonly onSwitchToSecret: () => void }) {
  if (flow === null || isActiveAuthFlow(flow)) return null;
  if (flow.phase === 'succeeded') {
    return (
      <div role="status">
        <Callout tone="neutral" icon="circle-check" title={`Signed in to ${subscription.label}`} description={flow.message ?? 'Credentials verified and ready for Relay.'} />
      </div>
    );
  }
  if (flow.phase === 'cancelled') {
    return (
      <div role="status">
        <Callout tone="attention" icon="triangle-alert" title="Sign-in cancelled" description={flow.message ?? 'The auth process was stopped and no credentials were changed.'} />
      </div>
    );
  }
  const deviceDisabled = isDeviceCodeDisabledError(subscription.providerKey, flow.message);
  return (
    <div role="alert">
      <Callout
        tone="destructive"
        icon="octagon-x"
        title={deviceDisabled ? 'Enable device code login in ChatGPT security settings' : 'Sign-in failed'}
        description={flow.message ?? 'Authentication did not complete.'}
        actions={deviceDisabled ? <Button variant="primary" size="sm" onClick={onSwitchToSecret}>Switch to OpenAI API Key</Button> : undefined}
      />
    </div>
  );
}

interface MethodPickerProps {
  readonly subscription: Subscription;
  readonly methods: readonly MethodChoice[];
  readonly flow: SubscriptionAuthFlow | null;
  readonly pending: boolean;
  readonly onStart: (methodId: string) => void;
  readonly onSwitchToSecret: () => void;
}

function MethodPicker({ subscription, methods, flow, pending, onStart, onSwitchToSecret }: MethodPickerProps) {
  return (
    <Column gap={3}>
      <TerminalFlowCallout subscription={subscription} flow={flow} onSwitchToSecret={onSwitchToSecret} />
      <Text variant="small" muted as="p">Choose how Relay authenticates with {subscription.label} on this host.</Text>
      <ul className="m-0 flex list-none flex-col gap-2 p-0" aria-label={`${subscription.label} sign-in methods`}>
        {methods.map((method, index) => (
          <li key={method.id}>
            <button
              type="button"
              disabled={pending}
              onClick={() => onStart(method.id)}
              className="flex w-full min-w-0 flex-col gap-1 rounded-md border border-border bg-background p-3 text-left transition-colors hover:bg-secondary focus-visible:outline-2 focus-visible:outline-primary disabled:opacity-50"
            >
              <Row gap={2} wrap>
                <Text variant="label">{method.label}</Text>
                {index === 0 && <Badge>Recommended</Badge>}
              </Row>
              <Text variant="small" muted className="break-words">{method.description}</Text>
            </button>
          </li>
        ))}
      </ul>
    </Column>
  );
}

interface BrowserCodeStepProps {
  readonly providerKey: string;
  readonly interaction: Extract<SubscriptionAuthInteraction, { readonly kind: 'browser_code' }>;
  readonly verifying: boolean;
  readonly pending: boolean;
  readonly code: string;
  readonly onCodeChange: (value: string) => void;
  readonly onSubmit: () => void;
}

function BrowserCodeStep({ providerKey, interaction, verifying, pending, code, onCodeChange, onSubmit }: BrowserCodeStepProps) {
  const allowed = isAllowedAuthUrl(providerKey, interaction.url);
  const host = allowed ? hostOf(interaction.url) : null;
  const linkCopy = useCopy();
  return (
    <Column gap={4}>
      {allowed ? (
        <Column gap={2} className="rounded-md border border-border bg-background p-3">
          <Row justify="between" gap={2} wrap>
            <Text variant="label">1. Open the sign-in page</Text>
            {host !== null && <Badge variant="outline">{host}</Badge>}
          </Row>
          <Text variant="small" muted className="break-words">{interaction.prompt}</Text>
          <code className="code break-all text-muted-foreground">{interaction.url}</code>
          <Row gap={2} wrap>
            <Button variant="primary" size="sm" icon="external-link" onClick={() => window.open(interaction.url, '_blank', 'noopener,noreferrer')}>
              Open sign-in page
            </Button>
            <Button size="sm" icon={linkCopy.copied ? 'check' : 'copy'} onClick={() => linkCopy.copy(interaction.url)}>
              {linkCopy.copied ? 'Copied' : 'Copy link'}
            </Button>
          </Row>
        </Column>
      ) : (
        <div role="alert">
          <Callout
            tone="destructive"
            icon="octagon-x"
            title="Blocked sign-in link"
            description="The sign-in URL returned by this provider is not on an allowed HTTPS host."
          />
        </div>
      )}
      <form
        id={CODE_FORM}
        className="flex min-w-0 flex-col gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (!verifying && !pending) onSubmit();
        }}
      >
        <Field label={interaction.inputLabel} hint="Sent directly to the CLI over stdin; never logged or stored in plaintext.">
          <Input
            code
            type={interaction.secretInput ? 'password' : 'text'}
            autoComplete="off"
            spellCheck={false}
            disabled={verifying || pending}
            value={code}
            placeholder="Paste one-time code or callback URL"
            onChange={(event) => onCodeChange(event.target.value)}
          />
        </Field>
      </form>
      {verifying && (
        <Row gap={2} className="rounded-md border border-border bg-background p-3">
          <Icon name="loader-circle" className="text-info motion-safe:animate-spin" />
          <Text variant="small" muted as="span"><span role="status">Verifying sign-in…</span></Text>
        </Row>
      )}
    </Column>
  );
}

interface DeviceCodeStepProps {
  readonly providerKey: string;
  readonly interaction: Extract<SubscriptionAuthInteraction, { readonly kind: 'device_code' }>;
  readonly verifying: boolean;
}

function DeviceCodeStep({ providerKey, interaction, verifying }: DeviceCodeStepProps) {
  const allowed = isAllowedAuthUrl(providerKey, interaction.url);
  const host = allowed ? hostOf(interaction.url) : null;
  const codeCopy = useCopy();
  const linkCopy = useCopy();
  return (
    <Column gap={4}>
      <Column gap={2}>
        <Text variant="label">1. Copy this one-time code</Text>
        <Row justify="between" gap={2} wrap className="rounded-md border border-border bg-background p-3">
          <code className="select-all font-mono text-lg font-semibold tracking-wider text-foreground">{interaction.code}</code>
          <Button size="sm" icon={codeCopy.copied ? 'check' : 'copy'} onClick={() => codeCopy.copy(interaction.code)}>
            {codeCopy.copied ? 'Copied' : 'Copy code'}
          </Button>
        </Row>
      </Column>
      {allowed ? (
        <Column gap={2} className="rounded-md border border-border bg-background p-3">
          <Row justify="between" gap={2} wrap>
            <Text variant="label">2. Open the verification page</Text>
            {host !== null && <Badge variant="outline">{host}</Badge>}
          </Row>
          <Text variant="small" muted className="break-words">{interaction.prompt}</Text>
          <code className="code break-all text-muted-foreground">{interaction.url}</code>
          <Row gap={2} wrap>
            <Button variant="primary" size="sm" icon="external-link" onClick={() => window.open(interaction.url, '_blank', 'noopener,noreferrer')}>
              Open verification page
            </Button>
            <Button size="sm" icon={linkCopy.copied ? 'check' : 'copy'} onClick={() => linkCopy.copy(interaction.url)}>
              {linkCopy.copied ? 'Copied' : 'Copy link'}
            </Button>
          </Row>
        </Column>
      ) : (
        <div role="alert">
          <Callout
            tone="destructive"
            icon="octagon-x"
            title="Blocked verification link"
            description="The verification URL returned by this provider is not on an allowed HTTPS host."
          />
        </div>
      )}
      <Row gap={2} className="rounded-md border border-border bg-background p-3">
        <Icon name="loader-circle" className="text-info motion-safe:animate-spin" />
        <Text variant="small" muted as="span">
          <span role="status">{verifying ? 'Verifying sign-in…' : 'Waiting for approval in your browser…'}</span>
        </Text>
      </Row>
    </Column>
  );
}

function CommandFallbackBox({ command, prompt }: { readonly command: string; readonly prompt: string }) {
  const cmdCopy = useCopy();
  return (
    <Column gap={2} className="rounded-md border border-border bg-background p-3">
      <Text variant="label">Terminal command</Text>
      <Text variant="small" muted className="break-words">{prompt}</Text>
      <Row justify="between" gap={2} wrap>
        <code className="code min-w-0 flex-1 break-all text-foreground">{command}</code>
        <Button size="sm" icon={cmdCopy.copied ? 'check' : 'copy'} onClick={() => cmdCopy.copy(command)}>
          {cmdCopy.copied ? 'Copied' : 'Copy'}
        </Button>
      </Row>
    </Column>
  );
}

interface SecretTabBodyProps {
  readonly subscription: Subscription;
  readonly pending: boolean;
  readonly statusNote: string | null;
  readonly onCanSaveChange: (canSave: boolean) => void;
  readonly onSetSecret: (envKey: string, value: string) => void;
  readonly onClearSecret: (envKey: string) => void;
  readonly onProbe: () => void;
}

type ProviderSpec = ReturnType<typeof providerAuthSpec>;

function secretFieldCopy(preset: ProviderSpec['secretKeys'][number] | null) {
  if (preset === null) {
    return {
      label: 'Secret value',
      hint: 'Encrypted at rest in SecretBox. Never exposed to Lead Chat.',
      placeholder: 'Paste token or API key',
    };
  }
  return {
    label: `${preset.label} (${preset.envKey})`,
    hint: preset.help ?? 'Encrypted at rest in SecretBox. Never exposed to Lead Chat.',
    placeholder: preset.placeholder ?? 'Paste token or API key',
  };
}

interface SecretKeyFieldProps {
  readonly spec: ProviderSpec;
  readonly selectedKey: string;
  readonly customKey: string;
  readonly keyError: string | undefined;
  readonly pending: boolean;
  readonly onSelectedKeyChange: (value: string) => void;
  readonly onCustomKeyChange: (value: string) => void;
}

function SecretKeyField({ spec, selectedKey, customKey, keyError, pending, onSelectedKeyChange, onCustomKeyChange }: SecretKeyFieldProps) {
  if (spec.allowCustomSecretKeys) {
    return (
      <Field
        label="Environment variable"
        {...(keyError === undefined ? {} : { error: keyError })}
        hint="Injected into the tool process at launch."
      >
        <Input
          code
          autoComplete="off"
          spellCheck={false}
          disabled={pending}
          invalid={keyError !== undefined}
          value={customKey}
          placeholder="OPENAI_API_KEY"
          onChange={(event) => onCustomKeyChange(event.target.value)}
        />
      </Field>
    );
  }
  if (spec.secretKeys.length <= 1) return null;
  return (
    <Field label="Credential type">
      <Select
        aria-label="Credential type"
        value={selectedKey}
        disabled={pending}
        options={spec.secretKeys.map((entry) => ({ value: entry.envKey, label: `${entry.label} (${entry.envKey})` }))}
        onValueChange={onSelectedKeyChange}
      />
    </Field>
  );
}

function ManualCommandSection({ subscription, pending, onProbe }: { readonly subscription: Subscription; readonly pending: boolean; readonly onProbe: () => void }) {
  const command = subscription.auth.signInCommand;
  if (command === null || interactiveMethodsFor(subscription).length > 0) return null;
  return (
    <>
      <Divider />
      <CommandFallbackBox
        command={command}
        prompt="Or run this command in a terminal on the Relay host, then refresh again."
      />
      <Button size="sm" icon="refresh-cw" disabled={pending} onClick={onProbe} className="self-start">Refresh now</Button>
    </>
  );
}

function SecretTabBody({ subscription, pending, statusNote, onCanSaveChange, onSetSecret, onClearSecret, onProbe }: SecretTabBodyProps) {
  const spec = providerAuthSpec(subscription.providerKey);
  const hints = subscription.auth.secretHints ?? [];
  const [selectedKey, setSelectedKey] = useState(spec.secretKeys[0]?.envKey ?? '');
  const [customKey, setCustomKey] = useState('');
  const [secretValue, setSecretValue] = useState('');

  const envKey = spec.allowCustomSecretKeys ? customKey.trim() : selectedKey;
  const keyError = envKey === '' ? undefined : subscriptionSecretKeyProblems(envKey)[0];
  const preset = spec.secretKeys.find((entry) => entry.envKey === selectedKey) ?? null;
  const copy = secretFieldCopy(preset);
  const canSave = envKey !== '' && keyError === undefined && secretValue.trim() !== '';

  useEffect(() => {
    onCanSaveChange(canSave);
  }, [canSave, onCanSaveChange]);

  const handleSubmit = () => {
    if (!canSave || pending) return;
    const valueToSend = secretValue.trim();
    // Clear local React state immediately so raw secrets never linger in memory.
    setSecretValue('');
    onSetSecret(envKey, valueToSend);
  };

  return (
    <Column gap={4}>
      {statusNote !== null && (
        <div role="status">
          <Callout tone="neutral" icon="circle-check" title="Credentials updated" description={statusNote} />
        </div>
      )}
      {hints.length > 0 && <SavedSecretsList hints={hints} pending={pending} onClear={onClearSecret} />}
      <form
        id={SECRET_FORM}
        className="flex min-w-0 flex-col gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          handleSubmit();
        }}
      >
        <SecretKeyField
          spec={spec}
          selectedKey={selectedKey}
          customKey={customKey}
          keyError={keyError}
          pending={pending}
          onSelectedKeyChange={setSelectedKey}
          onCustomKeyChange={setCustomKey}
        />
        <Field label={copy.label} hint={copy.hint}>
          <Input
            code
            type="password"
            autoComplete="off"
            spellCheck={false}
            disabled={pending}
            value={secretValue}
            placeholder={copy.placeholder}
            onChange={(event) => setSecretValue(event.target.value)}
          />
        </Field>
      </form>
      <ManualCommandSection subscription={subscription} pending={pending} onProbe={onProbe} />
    </Column>
  );
}

function SavedSecretsList({ hints, pending, onClear }: { readonly hints: readonly SubscriptionSecretHint[]; readonly pending: boolean; readonly onClear: (envKey: string) => void }) {
  return (
    <Column gap={2}>
      <Text variant="label">Saved credentials</Text>
      <ul className="m-0 flex list-none flex-col gap-2 p-0" aria-label="Saved credentials">
        {hints.map((item) => (
          <li key={item.envKey} className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-background p-3">
            <Column gap={1} className="min-w-0 flex-1">
              <Row gap={2} wrap>
                <Icon name="shield" size={14} className="text-muted-foreground" />
                <code className="code break-all text-foreground">{item.envKey}</code>
                <Badge variant="outline">{item.hint}</Badge>
              </Row>
              <Text variant="caption" muted>Saved {new Date(item.updatedAt).toLocaleDateString()} · Sealed in SecretBox</Text>
            </Column>
            <Button variant="danger" size="sm" disabled={pending} aria-label={`Clear ${item.envKey}`} onClick={() => onClear(item.envKey)}>
              Clear
            </Button>
          </li>
        ))}
      </ul>
    </Column>
  );
}
