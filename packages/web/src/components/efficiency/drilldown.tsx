import type { RpcInput, RpcOutput } from '@relay-v3/contract';
import { useEffect, useState, type ReactNode } from 'react';
import { useTransport } from '../../transport/react';
import { Button } from '../../ui/button';
import { cn } from '../../ui/cn';
import { messageOf } from '../../transport/error';

/** About 680px on the right; below 768px the shared bottom sheet, held at a fixed 92% of the screen so it never resizes while closing. */
export const DRILLDOWN_SHEET = 'gap-0 max-md:h-[92vh] md:w-[min(680px,92vw)] md:max-w-2xl';

type DrillName = 'efficiency.releaseSlices' | 'efficiency.sliceWaterfall';
interface Settled<T> {
  readonly key: string;
  readonly value: T | null;
  readonly error: string | null;
}

/**
 * One drill-down read, made again whenever its input changes or `retry` is called. Only the latest read's answer is
 * kept, so a slow answer to an earlier release, slice or run never lands over a newer one. While a newer read is out,
 * `value` keeps the last answer (`pending` is true) so a run switch does not blank the sheet; an earlier failure is
 * never shown for the read now in flight. Callers remount per release or slice, so `value` is always its own.
 */
export function useDrilldown<N extends DrillName>(name: N, input: RpcInput<N>, projectId: string) {
  const socket = useTransport();
  const [attempt, setAttempt] = useState(0);
  const [settled, setSettled] = useState<Settled<RpcOutput<N>> | null>(null);
  const key = JSON.stringify([attempt, projectId, input]);
  useEffect(() => {
    let live = true;
    const [, , wanted] = JSON.parse(key) as [number, string, RpcInput<N>];
    socket.call(name, wanted, projectId).then(
      (value) => live && setSettled({ key, value, error: null }),
      (error: unknown) => live && setSettled({ key, value: null, error: messageOf(error) }),
    );
    return () => void (live = false);
  }, [socket, name, projectId, key]);
  const pending = settled?.key !== key;
  return { value: settled?.value ?? null, error: pending ? null : (settled?.error ?? null), pending, retry: () => setAttempt((now) => now + 1) };
}

/** A line saying what the sheet is doing or why it has nothing: reading, failed (with a retry) or empty. */
export function DrilldownNote({ children, onRetry }: { readonly children: ReactNode; readonly onRetry?: () => void }) {
  return (
    <div role={onRetry === undefined ? 'status' : 'alert'} className={cn('flex flex-wrap items-center gap-3 py-4 text-sm', onRetry === undefined ? 'text-muted-foreground' : 'text-destructive')}>
      <p className="min-w-0 break-words">{children}</p>
      {onRetry !== undefined && <Button type="button" variant="outline" size="sm" onClick={onRetry}>Retry</Button>}
    </div>
  );
}
