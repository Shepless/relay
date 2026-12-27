// A worker's AI tools: whether each is signed in there, and the sheet that signs one in with the same steps a
// subscription on this computer uses. The sign-in runs on the worker, which keeps its own credential.
import { providerAuthSpec, WORKER_AI_TOOLS, type RpcInput, type RpcOutput, type WorkerAiTool } from '@relay-v3/contract';
import { useState } from 'react';
import { messageOf } from '../transport/error';
import { useTransport } from '../transport/react';
import { Button, IconButton } from './relay/Button';
import { Callout } from './relay/Extras';
import { Column } from './relay/Layout';
import { StatusIcon } from './relay/Status';
import { Sheet } from './relay/Templates';
import { ActiveInteractionStep, buildInteractionFooter, FlowSpinnerBox, isActiveAuthFlow, MethodPicker } from './SubscriptionAuthSheet';

type State = RpcOutput<'global.workers'>;
type Worker = State['workers'][number];
type SignInInput = Extract<RpcInput<'global.workers'>, { op: 'signIn' | 'signInCode' | 'signInCancel' }>;

const LABELS: Readonly<Record<WorkerAiTool, string>> = { claude: 'Claude', codex: 'Codex', agy: 'Gemini' };

/** One row per AI tool this worker can be signed in to, each opening its sign-in sheet. */
export function WorkerAiTools({ worker, onState }: { readonly worker: Worker; readonly onState: (state: State) => void }) {
  const [open, setOpen] = useState<WorkerAiTool | null>(null);
  // a tool that is not installed, or a worker too old to report a sign-in, has nothing to offer here
  const tools = WORKER_AI_TOOLS.flatMap((tool) => {
    const probed = worker.capabilities?.tools.find((each) => each.name === tool);
    return probed?.ready && probed.signedIn !== undefined ? [{ tool, signedIn: probed.signedIn }] : [];
  });
  if (tools.length === 0) return null;
  return (
    <div className="flex min-w-0 flex-col border-t border-hairline pt-1">
      {tools.map(({ tool, signedIn }) => (
        <div key={tool} className="flex min-h-11 min-w-0 items-center gap-3 md:min-h-8">
          <span className="small min-w-0 flex-1 truncate">{LABELS[tool]}</span>
          <span className="small inline-flex items-center gap-1.5 whitespace-nowrap text-muted-foreground">
            <StatusIcon tone={signedIn ? 'completed' : 'planned'} size={14} />
            {signedIn ? 'Signed in' : 'Signed out'}
          </span>
          {signedIn ? (
            <IconButton size="sm" icon="rotate-ccw" label={`Sign in to ${LABELS[tool]} on ${worker.name} again`} disabled={worker.status !== 'online'} onClick={() => setOpen(tool)} />
          ) : (
            <Button size="sm" disabled={worker.status !== 'online'} aria-label={`Sign in to ${LABELS[tool]} on ${worker.name}`} onClick={() => setOpen(tool)}>Sign in</Button>
          )}
        </div>
      ))}
      {open !== null && <WorkerSignInSheet worker={worker} tool={open} onState={onState} onClose={() => setOpen(null)} />}
    </div>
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
  const subject = { label: `${LABELS[tool]} on ${worker.name}`, providerKey: tool };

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
