import type { DispatchHandoffKind, DispatchId, RpcOutput } from '@relay-v3/contract';
import { useEffect, useRef, useState } from 'react';
import { messageOf } from '../transport/error';
import { useTransport } from '../transport/react';
import { cn } from '../ui/cn';
import { Button } from './relay/Button';
import { Icon } from './relay/Icon';
import { CopyButton } from './CodeBlock';
import { compactTokens } from './efficiency/format';

interface StepHandoff {
  readonly kind: DispatchHandoffKind;
  readonly tokens: number;
  readonly preview: string;
  readonly fromStep?: string | null | undefined;
}

const KIND_LABEL: Readonly<Record<DispatchHandoffKind, string>> = {
  plan: 'plan', build_to_review: 'diff + commit', review_to_repair: 'diff + findings', gate_note: 'gate note', step_output: 'step output',
};

type Full = { readonly status: 'idle' } | { readonly status: 'loading' } | { readonly status: 'error'; readonly message: string } | { readonly status: 'ready'; readonly text: string };
interface PillState { readonly key: string; readonly open: boolean; readonly full: Full }

/**
 * What a step was handed from the one before it, folded to a pill; its full text is read once, on the first open,
 * never on render. State belongs to one `projectId:dispatchId`: a new dispatch starts folded and unread, and an
 * answer arriving after the pill moved on (or unmounted) is dropped.
 */
export function StepHandoffPill({ projectId, dispatchId, handoff }: { readonly projectId: string; readonly dispatchId: DispatchId; readonly handoff: StepHandoff }) {
  const socket = useTransport();
  const key = `${projectId}:${dispatchId}`;
  const fresh: PillState = { key, open: false, full: { status: 'idle' } };
  const [stored, setStored] = useState<PillState>(fresh);
  const { open, full } = stored.key === key ? stored : fresh;
  const live = useRef<string | null>(key);
  const inFlight = useRef<string | null>(null);
  useEffect(() => {
    live.current = key;
    return () => { live.current = null; };
  }, [key]);
  const update = (forKey: string, change: Partial<PillState>) =>
    setStored((previous) => ({ ...(previous.key === forKey ? previous : { key: forKey, open: false, full: { status: 'idle' } }), ...change }));
  const load = () => {
    if (inFlight.current === key) return;
    const requestKey = key;
    inFlight.current = requestKey;
    update(requestKey, { full: { status: 'loading' } });
    socket.call('pipeline.dispatchHandoff', { dispatchId }, projectId).then(
      (out: RpcOutput<'pipeline.dispatchHandoff'>) => {
        if (live.current === requestKey) update(requestKey, { full: { status: 'ready', text: out.text } });
      },
      (error: unknown) => {
        if (inFlight.current === requestKey) inFlight.current = null; // a failed read may be tried again
        if (live.current === requestKey) update(requestKey, { full: { status: 'error', message: messageOf(error) } });
      },
    );
  };
  const toggle = () => {
    update(key, { open: !open });
    if (!open && full.status === 'idle') load();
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
              <pre className="max-h-64 overflow-y-auto font-mono text-xs break-words whitespace-pre-wrap">{full.text === '' ? handoff.preview : full.text}</pre>
              <div><CopyButton text={full.text === '' ? handoff.preview : full.text} label="Copy handoff" /></div>
            </>
          ) : full.status === 'error' ? (
            <div className="flex flex-wrap items-center gap-2 text-xs text-destructive" role="alert">
              <span>{full.message}</span>
              <Button size="sm" onClick={load}>Retry</Button>
            </div>
          ) : (
            <>
              <pre className="max-h-64 overflow-y-auto font-mono text-xs break-words whitespace-pre-wrap text-muted-foreground">{handoff.preview}</pre>
              <p className="text-xs text-muted-foreground">Loading the full handoff…</p>
            </>
          )}
        </div>
      )}
    </div>
  );
}
