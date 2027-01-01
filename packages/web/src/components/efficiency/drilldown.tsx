import type { RpcInput, RpcOutput, RenderedSurface } from '@relay-v3/contract';
import { useEffect, useState } from 'react';
import { useTransport } from '../../transport/react';
import { describeSurface } from '../../transport/error';

type DrillName = 'efficiency.releaseSlices' | 'efficiency.sliceWaterfall';
interface Settled<T> {
  readonly key: string;
  readonly value: T | null;
  readonly error: RenderedSurface | null;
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
      (error: unknown) => live && setSettled({ key, value: null, error: describeSurface(error) }),
    );
    return () => void (live = false);
  }, [socket, name, projectId, key]);
  const pending = settled?.key !== key;
  return { value: settled?.value ?? null, error: pending ? null : (settled?.error ?? null), pending, retry: () => setAttempt((now) => now + 1) };
}
