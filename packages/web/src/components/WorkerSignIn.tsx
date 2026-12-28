// A worker's AI tools: installing a missing one, whether each is signed in there, and the sheet that signs one in with the same steps a
// subscription on this computer uses. The sign-in runs on the worker, which keeps its own credential.
import { AI_TOOL_LABELS, compareSemver, parseSemver, providerAuthSpec, WORKER_RUNNABLE_AI_TOOLS, WORKER_INSTALLABLE_AI_TOOLS, type RpcInput, type RpcOutput, type WorkerAiTool, type WorkerInstallableAiTool } from '@relay-v3/contract';
import { useState, type ReactNode } from 'react';
import { messageOf } from '../transport/error';
import { useTransport } from '../transport/react';
import { openSettings } from '../layouts/nav';
import { Button, IconButton } from './relay/Button';
import { Switch } from './relay/Form';
import { Callout } from './relay/Extras';
import { Column } from './relay/Layout';
import { StatusIcon, type StatusTone } from './relay/Status';
import { Sheet } from './relay/Templates';
import { ActiveInteractionStep, buildInteractionFooter, FlowSpinnerBox, isActiveAuthFlow, MethodPicker } from './SubscriptionAuthSheet';

type State = RpcOutput<'global.workers'>;
type Worker = State['workers'][number];
type IgnoredTools = NonNullable<Worker['ignoredTools']>;
type SignInInput = Extract<RpcInput<'global.workers'>, { op: 'signIn' | 'signInCode' | 'signInCancel' }>;

/** Whether the installed tool reports a version older than the newest known one (unreadable versions never offer an update). */
function isBehind(installed: string | undefined, available: State['availableVersions'], tool: WorkerAiTool): boolean {
  const latest = available?.find((each) => each.tool === tool)?.version;
  const have = installed === undefined ? null : parseSemver(installed);
  const want = latest === undefined ? null : parseSemver(latest);
  return have !== null && want !== null && compareSemver(have, want) < 0;
}

/** Gemini is installed only by a worker able to provision itself. */
const canInstall = (tool: WorkerAiTool, provisionable: boolean): boolean => isInstallable(tool) && (tool !== 'agy' || provisionable);

const isInstallable = (tool: WorkerAiTool): tool is WorkerInstallableAiTool => (WORKER_INSTALLABLE_AI_TOOLS as readonly WorkerAiTool[]).includes(tool);

/** Has the worker install a missing AI tool; one at a time, keeping why the last one failed. */
function useInstallTool(worker: Worker, onState: (state: State) => void) {
  const socket = useTransport();
  const [installing, setInstalling] = useState<WorkerInstallableAiTool | null>(null);
  const [installError, setInstallError] = useState<string | null>(null);
  const install = (tool: WorkerInstallableAiTool): void => {
    setInstalling(tool);
    setInstallError(null);
    const failed = (reason: string) => setInstallError(`Could not install ${AI_TOOL_LABELS[tool]}: ${reason}`);
    socket.call('global.workers', { op: 'installTool', workerId: worker.id, tool })
      .then((state) => {
        onState(state);
        if (state.installResult?.ok === false) failed(state.installResult.error ?? 'the worker gave no reason');
      }, (failure: unknown) => failed(messageOf(failure)))
      .finally(() => setInstalling(null));
  };
  return { installing, installError, install };
}

/** Signs a tool out on the worker; keeps why the last attempt failed. */
function useSignOut(worker: Worker, onState: (state: State) => void) {
  const socket = useTransport();
  const [signingOut, setSigningOut] = useState<WorkerAiTool | null>(null);
  const [signOutError, setSignOutError] = useState<string | null>(null);
  const signOut = (tool: WorkerAiTool): void => {
    setSigningOut(tool);
    setSignOutError(null);
    socket.call('global.workers', { op: 'signOut', workerId: worker.id, tool })
      .then(onState, (failure: unknown) => setSignOutError(`Could not sign out of ${AI_TOOL_LABELS[tool]}: ${messageOf(failure)}`))
      .finally(() => setSigningOut(null));
  };
  return { signingOut, signOutError, signOut };
}

/** One row per AI tool: install a missing one where Relay can, or open an installed one's sign-in sheet. */
export function WorkerAiTools({ worker, availableVersions, provisioning, onState, onIgnoredChange }: {
  readonly worker: Worker; readonly availableVersions: State['availableVersions']; readonly provisioning: boolean; readonly onState: (state: State) => void;
  readonly onIgnoredChange: (tools: IgnoredTools) => void;
}) {
  const [open, setOpen] = useState<WorkerAiTool | null>(null);
  const { installing, installError, install } = useInstallTool(worker, onState);
  const { signingOut, signOutError, signOut } = useSignOut(worker, onState);
  const { capabilities } = worker;
  if (capabilities === null) return null;
  const offline = worker.status !== 'online';
  const ignored = worker.ignoredTools ?? [];

  const controls = (tool: WorkerAiTool) => {
    const probed = capabilities.tools.find((each) => each.name === tool);
    if (!probed?.ready) {
      return (
        <>
          <ToolStatus tone="planned" label="Not installed" />
          {canInstall(tool, capabilities.provision === true) && (
            <Button size="sm" disabled={offline || provisioning || installing !== null} loading={installing === tool} aria-label={`Install ${AI_TOOL_LABELS[tool]} on ${worker.name}`} onClick={() => install(tool)}>Install</Button>
          )}
        </>
      );
    }
    // a worker too old to report a sign-in cannot be signed in from here
    const updateButton = <UpdateButton tool={tool} behind={isBehind(probed.version, availableVersions, tool)} disabled={offline || provisioning || installing !== null} loading={installing === tool} label={`Update ${AI_TOOL_LABELS[tool]} on ${worker.name}`} onInstall={install} />;
    if (probed.signedIn === undefined) return <><ToolStatus tone="completed" label="Installed" />{updateButton}</>;
    return (
      <>
        <ToolStatus tone={probed.signedIn ? 'completed' : 'planned'} label={signInLabel(probed.signedIn, isLeft(ignored, tool))} />
        {updateButton}
        {!probed.signedIn && <LeaveSignedOut tool={tool} machine={worker.name} ignored={ignored} onChange={onIgnoredChange} />}
        {probed.signedIn ? (
          <SignedInControls tool={tool} worker={worker} offline={offline} signingOut={signingOut} onSignIn={() => setOpen(tool)} onSignOut={signOut} />
        ) : (
          <Button size="sm" disabled={offline} aria-label={`Sign in to ${AI_TOOL_LABELS[tool]} on ${worker.name}`} onClick={() => setOpen(tool)}>Sign in</Button>
        )}
      </>
    );
  };

  return (
    <div className="flex min-w-0 flex-col">
      {WORKER_RUNNABLE_AI_TOOLS.map((tool) => (
        <div key={tool} className="flex min-h-11 min-w-0 flex-wrap items-center gap-x-3 gap-y-1 border-t border-edge py-1 first:border-t-0 md:min-h-10">
          <ToolName tool={tool} version={capabilities.tools.find((each) => each.name === tool && each.ready)?.version} />
          {controls(tool)}
        </div>
      ))}
      {installError !== null && <p role="alert" className="small wrap-anywhere text-destructive">{installError}</p>}
      {signOutError !== null && <p role="alert" className="small wrap-anywhere text-destructive">{signOutError}</p>}
      {open !== null && <WorkerSignInSheet worker={worker} tool={open} onState={onState} onClose={() => setOpen(null)} />}
    </div>
  );
}

type LeavableTool = IgnoredTools[number];
const isLeft = (ignored: IgnoredTools, tool: WorkerAiTool): boolean => (ignored as readonly string[]).includes(tool);
const isLeavable = (tool: WorkerAiTool): tool is LeavableTool => (WORKER_RUNNABLE_AI_TOOLS as readonly string[]).includes(tool);
const signInLabel = (signedIn: boolean, ignored: boolean): string => (signedIn ? 'Signed in' : ignored ? 'Left signed out' : 'Signed out');

/** Marks an AI account as signed out on purpose, so the machine is not reported as needing a sign-in because of it. */
function LeaveSignedOut({ tool, machine, ignored, onChange }: { readonly tool: WorkerAiTool; readonly machine: string; readonly ignored: IgnoredTools; readonly onChange: (tools: IgnoredTools) => void }) {
  if (!isLeavable(tool)) return null;
  const left = ignored.includes(tool);
  return (
    <label className="small flex shrink-0 items-center gap-2 text-muted-foreground">
      <span className="max-md:sr-only">Leave signed out</span>
      <Switch checked={left} aria-label={`Leave ${AI_TOOL_LABELS[tool]} signed out on ${machine}`} onCheckedChange={(next) => onChange(next ? [...ignored, tool] : ignored.filter((each) => each !== tool))} />
    </label>
  );
}

function SignedInControls({ tool, worker, offline, signingOut, onSignIn, onSignOut }: {
  readonly tool: WorkerAiTool; readonly worker: Worker; readonly offline: boolean; readonly signingOut: WorkerAiTool | null; readonly onSignIn: () => void; readonly onSignOut: (tool: WorkerAiTool) => void;
}) {
  const label = AI_TOOL_LABELS[tool];
  const busy = offline || signingOut !== null;
  return (
    <>
      <IconButton size="sm" icon="rotate-ccw" label={`Sign in to ${label} on ${worker.name} again`} disabled={busy} onClick={onSignIn} />
      {tool !== 'copilot' && <Button size="sm" disabled={busy} loading={signingOut === tool} aria-label={`Sign out of ${label} on ${worker.name}`} onClick={() => onSignOut(tool)}>Sign out</Button>}
    </>
  );
}

function UpdateButton({ tool, behind, disabled, loading, label, onInstall }: {
  readonly tool: WorkerAiTool; readonly behind: boolean; readonly disabled: boolean; readonly loading: boolean; readonly label: string; readonly onInstall: (tool: WorkerInstallableAiTool) => void;
}) {
  if (!behind || !isInstallable(tool)) return null;
  return <Button size="sm" icon="download" disabled={disabled} loading={loading} aria-label={label} onClick={() => onInstall(tool)}>Update</Button>;
}

function ToolStatus({ tone, label }: { readonly tone: StatusTone; readonly label: string }) {
  return (
    <span className="small inline-flex items-center gap-1.5 whitespace-nowrap text-muted-foreground">
      <StatusIcon tone={tone} size={14} />
      {label}
    </span>
  );
}

function WorkerSignInSheet({ worker, tool, onState, onClose }: {
  readonly worker: Worker; readonly tool: WorkerAiTool; readonly onState: (state: State) => void; readonly onClose: () => void;
}) {
  const socket = useTransport();
  // a start or a code is answered only once the worker has got somewhere, and can be cancelled until then
  const [unanswered, setUnanswered] = useState<readonly SignInInput['op'][]>([]);
  const [error, setError] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const flow = worker.signIns.find((each) => each.tool === tool)?.flow ?? null;
  const active = isActiveAuthFlow(flow);
  const interaction = active ? flow?.interaction ?? null : null;
  const pending = unanswered.length > 0;
  const cancelling = unanswered.includes('signInCancel');
  const starting = !active && unanswered.includes('signIn');
  const subject = { label: `${AI_TOOL_LABELS[tool]} on ${worker.name}`, providerKey: tool };

  const send = (input: SignInInput): void => {
    setUnanswered((ops) => [...ops, input.op]);
    setError(null);
    socket.call('global.workers', input).then(onState, (failure: unknown) => setError(messageOf(failure))).finally(() => setUnanswered((ops) => ops.filter((op) => op !== input.op)));
  };
  const cancel = () => send({ op: 'signInCancel', workerId: worker.id, tool });
  const submit = () => {
    const trimmed = code.trim();
    if (trimmed === '') return;
    setCode('');
    send({ op: 'signInCode', workerId: worker.id, tool, code: trimmed });
  };

  const body = () => {
    if (starting) return <FlowSpinnerBox verifying={false} where={worker.name} />;
    if (flow !== null && active) {
      if (interaction === null || flow.phase === 'starting') return <FlowSpinnerBox verifying={flow.phase === 'verifying'} where={worker.name} />;
      return (
        <ActiveInteractionStep
          providerKey={tool}
          interaction={interaction}
          verifying={flow.phase === 'verifying'}
          pending={pending}
          code={code}
          onCodeChange={setCode}
          onSubmitCode={submit}
        />
      );
    }
    return (
      <MethodPicker
        subscription={subject}
        methods={providerAuthSpec(tool).methods}
        flow={flow}
        pending={pending}
        where={worker.name}
        onStart={(methodId) => send({ op: 'signIn', workerId: worker.id, tool, methodId })}
      />
    );
  };

  const footer = () => {
    if (interaction !== null) {
      return buildInteractionFooter(interaction, flow?.phase === 'verifying', { pending, cancelDisabled: cancelling, codeReady: code.trim() !== '', onCancelFlow: cancel, onProbe: () => undefined, onClose });
    }
    if (active || starting) return <Button className="max-md:flex-1 md:ml-auto" disabled={cancelling} onClick={cancel}>Cancel</Button>;
    return <Button className="max-md:flex-1 md:ml-auto" onClick={onClose}>{flow?.phase === 'succeeded' ? 'Done' : 'Close'}</Button>;
  };

  return (
    <Sheet open kind="form" title={`Sign in to ${subject.label}`} breadcrumb={`Workers · ${worker.name}`} onOpenChange={(next) => !next && onClose()} footer={footer()}>
      <Column gap={4} className="px-4 py-4 md:px-6">
        {error !== null && (
          <div role="alert">
            <Callout tone="destructive" icon="octagon-x" title="Request failed" description={error} />
          </div>
        )}
        {body()}
      </Column>
    </Sheet>
  );
}

/** The main host's AI tools: each tool's sign-in as the host reports it, signing a signed-in one out of the matching local subscriptions. */
export function LocalAiTools({ capabilities, subscriptions, ignoredTools, machine, onState, onIgnoredChange }: {
  readonly capabilities: NonNullable<Worker['capabilities']>;
  readonly ignoredTools: IgnoredTools;
  readonly machine: string;
  readonly onIgnoredChange: (tools: IgnoredTools) => void;
  readonly subscriptions: readonly { readonly id: string; readonly providerKey: string }[];
  readonly onState: (state: State) => void;
}) {
  const socket = useTransport();
  const [pending, setPending] = useState<WorkerAiTool | null>(null);
  const [error, setError] = useState<string | null>(null);
  const signOut = (tool: WorkerAiTool): void => {
    setPending(tool);
    setError(null);
    Promise.all(subscriptions.filter((each) => each.providerKey === tool).map((each) => socket.call('global.subscriptions.signIn', { op: 'logout', id: each.id })))
      .then(() => socket.call('global.workers', { op: 'reprobeLocal' }))
      .then(onState, (failure: unknown) => setError(`Could not sign out of ${AI_TOOL_LABELS[tool]}: ${messageOf(failure)}`))
      .finally(() => setPending(null));
  };
  return (
    <div className="flex min-w-0 flex-col">
      {WORKER_RUNNABLE_AI_TOOLS.map((tool) => {
        const probed = capabilities.tools.find((each) => each.name === tool);
        if (probed?.ready !== true || probed.signedIn === undefined) return <LocalToolRow key={tool} tool={tool} version={probed?.ready === true ? probed.version : undefined}><ToolStatus tone="planned" label={probed?.ready === true ? 'Installed' : 'Not installed'} /></LocalToolRow>;
        return (
          <LocalToolRow key={tool} tool={tool} version={probed.version}>
            <ToolStatus tone={probed.signedIn ? 'completed' : 'planned'} label={signInLabel(probed.signedIn, isLeft(ignoredTools, tool))} />
            {!probed.signedIn && <LeaveSignedOut tool={tool} machine={machine} ignored={ignoredTools} onChange={onIgnoredChange} />}
            {probed.signedIn
              ? <Button size="sm" loading={pending === tool} disabled={pending !== null} aria-label={`Sign out of ${AI_TOOL_LABELS[tool]}`} onClick={() => signOut(tool)}>Sign out</Button>
              : <Button size="sm" aria-label={`Sign in to ${AI_TOOL_LABELS[tool]}`} onClick={() => openSettings('subscriptions')}>Sign in</Button>}
          </LocalToolRow>
        );
      })}
      {error !== null && <p role="alert" className="small wrap-anywhere text-destructive">{error}</p>}
    </div>
  );
}

/** An AI tool's name with, when installed, its version in quiet tabular text. */
function ToolName({ tool, version }: { readonly tool: WorkerAiTool; readonly version: string | undefined }) {
  return (
    <span className="small flex min-w-0 flex-1 basis-32 items-baseline gap-1.5">
      <span className="truncate">{AI_TOOL_LABELS[tool]}</span>
      {version !== undefined && <span className="text-xs text-muted-foreground tabular-nums">{version}</span>}
    </span>
  );
}

function LocalToolRow({ tool, version, children }: { readonly tool: WorkerAiTool; readonly version: string | undefined; readonly children: ReactNode }) {
  return (
    <div className="flex min-h-11 min-w-0 flex-wrap items-center gap-x-3 gap-y-1 border-t border-edge py-1 first:border-t-0 md:min-h-10">
      <ToolName tool={tool} version={version} />
      {children}
    </div>
  );
}
