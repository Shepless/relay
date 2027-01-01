// Reads of the published System Architecture map: the head, one item, or one paged list. Each keeps what it last
// showed until the answer for the same question arrives, and drops answers to questions no longer asked.
import type { RenderedSurface, ArchitectureAuditReadInput, ArchitectureAuditReadOutput, ArchitectureAuditWriteInput, AuditHead } from '@relay-v3/contract';
import { useCallback, useEffect, useRef, useState } from 'react';
import { describeSurface } from '../../transport/error';
import { useTransport } from '../../transport/react';
import { RpcFailure } from '../../transport/rpc';

/** How often a running check's progress is read again. */
const PROGRESS_MS = 5_000;
const RUNNING = new Set(['queued', 'scanning', 'planning', 'reviewing', 'pausing']);
export const isRunning = (head: AuditHead): boolean => head.progress !== null && RUNNING.has(head.progress.state);

type Input<O extends string> = Extract<ArchitectureAuditReadInput, { op: O }>;
type Data<O extends string> = Extract<ArchitectureAuditReadOutput, { op: O }>['data'];
export type ListOp = 'modules' | 'edges' | 'concerns' | 'facts' | 'issues';
export type Item<O extends ListOp> = Data<O>['items'][number];

/** Which published answers a read belongs to; `revision` moves when a decision or a new map can change them. */
export interface AuditSource {
  readonly projectId: string;
  readonly snapshot: string;
  readonly revision: string;
  readonly onStale: () => void;
  readonly recovery: ReturnType<typeof auditActions>;
}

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
  const [writes, setWrites] = useState(0);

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
      setWrites((count) => count + 1);
      setPending(false);
    }
  }, [socket, projectId, refresh]);

  const source: AuditSource | null = head && {
    projectId, snapshot: head.snapshot, onStale: refresh, recovery: auditActions(head, pending, write),
    revision: [head.snapshot, head.counts.issues, head.needsRecheck, writes].join(':'),
  };
  return { head, error, pending, refresh, write, source };
}

interface Held<T> {
  readonly question: string;
  readonly data: T | null;
  readonly error: RenderedSurface | null;
}

/** Answers `input`, null while there is nothing to ask. `more` reads the page after the one held and joins it on. */
function useAudit<D>(source: AuditSource, input: ArchitectureAuditReadInput | null, join?: (held: D, next: D) => D) {
  const socket = useTransport();
  const { projectId, snapshot, revision, onStale } = source;
  const question = JSON.stringify(input && { ...input, snapshot: undefined });
  const [held, setHeld] = useState<Held<D> | null>(null);
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const latest = useRef(0);

  const ask = useCallback(async (cursor: string | null, onAnswer: (data: D) => void) => {
    const asked = JSON.parse(question) as ArchitectureAuditReadInput | null;
    const turn = ++latest.current;
    if (!asked) return;
    setBusy(true);
    try {
      const request = { ...asked, snapshot, ...(cursor !== null && { cursor }) } as ArchitectureAuditReadInput;
      const reply = await socket.call('architecture.get', request, projectId);
      if (turn === latest.current) onAnswer(reply.data as D);
    } catch (failure) {
      if (turn !== latest.current) return;
      setHeld((old) => ({ question, data: old?.question === question ? old.data : null, error: describeSurface(failure) }));
      if (failure instanceof RpcFailure && failure.problem?.reason === 'stale_snapshot') onStale();
    } finally {
      if (turn === latest.current) setBusy(false);
    }
  }, [socket, projectId, snapshot, question, onStale]);

  useEffect(() => {
    void ask(null, (data) => setHeld({ question, data, error: null }));
    return () => { latest.current += 1; };
  }, [ask, question, revision, attempt]);

  const current = held?.question === question ? held : null;
  const more = (cursor: string) => ask(cursor, (next) => setHeld((old) =>
    old?.data && old.question === question && join ? { question, data: join(old.data, next), error: null } : old));
  return { data: current?.data ?? null, error: current?.error ?? null, busy, more, retry: () => setAttempt((count) => count + 1) };
}

export const useAuditItem = <O extends 'map' | 'entity'>(source: AuditSource, input: Input<O> | null) => useAudit<Data<O>>(source, input);

const LIST_PAGE = 20;
interface Page<O extends ListOp> {
  readonly items: readonly Item<O>[];
  readonly total: number;
  readonly nextCursor: string | null;
}
type Asked<O extends ListOp> = Input<O> extends infer I ? Omit<I, 'snapshot' | 'cursor' | 'limit'> : never;

/** A list read a page at a time, with the exact total the server reports. */
export function useAuditList<O extends ListOp>(source: AuditSource, input: Asked<O>) {
  const list = useAudit<Page<O>>(source, { ...input, snapshot: source.snapshot, limit: LIST_PAGE } as unknown as ArchitectureAuditReadInput,
    (held, next) => ({ ...next, items: [...held.items, ...next.items] }));
  const cursor = list.data?.nextCursor ?? null;
  return { ...list, items: list.data?.items ?? [], total: list.data?.total ?? null,
    more: cursor === null ? null : () => void list.more(cursor) };
}

/** One issue, whose quoted evidence is read a page at a time. */
export function useAuditIssue(source: AuditSource, id: string | null) {
  const socket = useTransport();
  const { projectId, snapshot } = source;
  const issue = useAudit<Data<'detail'>>(source, id === null ? null : { op: 'detail', snapshot, id });
  const [extra, setExtra] = useState<{ of: Data<'detail'>; where: Data<'detail'>['where']; error: RenderedSurface | null } | null>(null);
  const mine = extra !== null && extra.of === issue.data ? extra : null;
  const moreEvidence = async (cursor: string) => {
    const of = issue.data;
    if (!of) return;
    const where = mine?.where ?? of.where;
    try {
      const reply = await socket.call('architecture.get', { op: 'evidence', snapshot, subject: 'issue', id: of.id, cursor, limit: 10 }, projectId);
      const next = reply.data as Data<'evidence'>;
      setExtra({ of, where: { ...next, items: [...where.items, ...next.items] }, error: null });
    } catch (failure) {
      setExtra({ of, where, error: describeSurface(failure) });
    }
  };
  return { ...issue, data: issue.data && mine ? { ...issue.data, where: mine.where } : issue.data, error: issue.error ?? mine?.error ?? null, moreEvidence };
}
