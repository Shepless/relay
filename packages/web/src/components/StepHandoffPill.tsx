import type { DispatchHandoffKind, DispatchId, RpcOutput } from '@relay-v3/contract';
import { useRef, useState } from 'react';
import { messageOf } from '../transport/error';
import { useTransport } from '../transport/react';
import { cn } from '../ui/cn';
import { Button } from './relay/Button';
import { Icon } from './relay/Icon';
import { CopyButton } from './CodeBlock';
import { compactTokens } from './efficiency/format';

export interface StepHandoff {
  readonly kind: DispatchHandoffKind;
  readonly tokens: number;
  readonly preview: string;
  readonly fromStep?: string | null | undefined;
}

const KIND_LABEL: Readonly<Record<DispatchHandoffKind, string>> = {
  plan: 'plan', build_to_review: 'diff + commit', review_to_repair: 'diff + findings', gate_note: 'gate note', step_output: 'step output',
};

type Full = { readonly status: 'idle' } | { readonly status: 'loading' } | { readonly status: 'error'; readonly message: string } | { readonly status: 'ready'; readonly text: string };

/** What a step was handed from the one before it, folded to a pill; its full text is read once, on the first open, never on render. */
export function StepHandoffPill({ projectId, dispatchId, handoff }: { readonly projectId: string; readonly dispatchId: DispatchId; readonly handoff: StepHandoff }) {
  const socket = useTransport();
  const [open, setOpen] = useState(false);
  const [full, setFull] = useState<Full>({ status: 'idle' });
  const inFlight = useRef(false);
  const load = () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setFull({ status: 'loading' });
    socket.call('pipeline.dispatchHandoff', { dispatchId }, projectId).then(
      (out: RpcOutput<'pipeline.dispatchHandoff'>) => setFull({ status: 'ready', text: out.text }),
      (error: unknown) => {
        inFlight.current = false; // a failed read may be tried again
        setFull({ status: 'error', message: messageOf(error) });
      },
    );
  };
  const toggle = () => {
    const next = !open;
    setOpen(next);
    if (next && full.status === 'idle') load();
  };
  const label = `Handoff${handoff.fromStep == null ? '' : ` from ${handoff.fromStep}`}: ${compactTokens(handoff.tokens)} tokens, ${KIND_LABEL[handoff.kind]}`;
  return (
    <div data-handoff={dispatchId} className="min-w-0">
      <button
        type="button"
        aria-expanded={open}
        aria-label={`${label}. Toggle details`}
        onClick={toggle}
        className={cn('inline-flex min-h-6 max-w-full flex-wrap items-center gap-x-1.5 rounded-full px-2.5 py-0.5 text-xs text-muted-foreground tabular-nums ring-1 ring-border hover:text-foreground max-md:min-h-11', open && 'text-foreground ring-primary')}
      >
        <Icon name="arrow-right-left" size={14} />
        Handoff · <b className="font-medium text-foreground">{compactTokens(handoff.tokens)} tokens</b> · {KIND_LABEL[handoff.kind]}
        <Icon name="chevron-down" size={14} className={cn(open && 'rotate-180')} />
      </button>
      {open && (
        <div role="region" aria-label="Handoff text" className="mt-2 flex flex-col gap-2 rounded-lg border bg-background p-3">
          {full.status === 'ready' ? (
            <>
              <pre className="font-mono text-xs break-words whitespace-pre-wrap">{full.text === '' ? handoff.preview : full.text}</pre>
              <div><CopyButton text={full.text === '' ? handoff.preview : full.text} label="Copy handoff" /></div>
            </>
          ) : full.status === 'error' ? (
            <div className="flex flex-wrap items-center gap-2 text-xs text-destructive" role="alert">
              <span>{full.message}</span>
              <Button size="sm" onClick={load}>Retry</Button>
            </div>
          ) : (
            <>
              <pre className="font-mono text-xs break-words whitespace-pre-wrap text-muted-foreground">{handoff.preview}</pre>
              <p className="text-xs text-muted-foreground">Loading the full handoff…</p>
            </>
          )}
        </div>
      )}
    </div>
  );
}
