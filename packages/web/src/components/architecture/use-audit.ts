// Reads and actions for the published System Architecture audit head (used by Lead Chat and Review cards).
import type { RenderedSurface, ArchitectureAuditWriteInput, AuditHead } from '@relay-v3/contract';
import { useCallback, useEffect, useState } from 'react';
import { describeSurface } from '../../transport/error';
import { useTransport } from '../../transport/react';

/** How often a running check's progress is read again. */
const PROGRESS_MS = 5_000;
const RUNNING = new Set(['queued', 'scanning', 'planning', 'reviewing', 'pausing']);
const isRunning = (head: AuditHead): boolean => head.progress !== null && RUNNING.has(head.progress.state);

export function auditActions(head: AuditHead, pending: boolean | undefined, write: (action: ArchitectureAuditWriteInput) => void) {
  const p = head.progress;
  const available = head.enabled && !pending && !isRunning(head);
  return {
    onResume: available && p?.canResume ? () => write({ op: 'resume', runId: p.runId, expectedRev: p.rev }) : undefined,
    onRunAgain: available ? () => write({ op: 'run', expectedRev: head.configRev }) : undefined,
  };
}

export function useAuditHead(projectId: string, active: boolean) {
  const socket = useTransport();
  const [head, setHead] = useState<AuditHead | null>(null);
  const [error, setError] = useState<RenderedSurface | null>(null);
  const [pending, setPending] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const reply = await socket.call('architecture.get', { op: 'summary' }, projectId);
      setHead(reply.head);
      setError(null);
    } catch (failure) {
      setError(describeSurface(failure));
    }
  }, [socket, projectId]);

  useEffect(() => {
    if (active) void refresh();
  }, [active, refresh]);

  useEffect(() => {
    if (!active || !head || !isRunning(head)) return;
    const timer = setTimeout(() => void refresh(), PROGRESS_MS);
    return () => clearTimeout(timer);
  }, [active, head, refresh]);

  const write = useCallback(async (action: ArchitectureAuditWriteInput) => {
    setPending(true);
    try {
      const reply = await socket.call('architecture.act', action, projectId);
      setHead(reply.head);
      setError(null);
    } catch (failure) {
      await refresh();
      setError(describeSurface(failure));
    } finally {
      setPending(false);
    }
  }, [socket, projectId, refresh]);

  return { head, error, pending, refresh, write };
}
