// Transport hooks for System Architecture diagrams, paged findings, and interactive Q&A explainers.
import type {
  ArchifyDiagramView,
  ArchifyExplainer,
  ArchifyExplainTurn,
  ArchifyFinding,
  ArchifyFindingCategory,
  ArchifyTargetRef,
  AuditHead,
  RenderedSurface,
} from '@relay-v3/contract';
import { useCallback, useEffect, useRef, useState } from 'react';
import { describeSurface } from '../../transport/error';
import { useTransport } from '../../transport/react';

export interface ArchifyDiagramState {
  readonly head: AuditHead | null;
  readonly diagram: ArchifyDiagramView | null;
  readonly loading: boolean;
  readonly scanning: boolean;
  readonly error: RenderedSurface | null;
  readonly revision: number;
  readonly refresh: () => Promise<void>;
  readonly enable: () => Promise<void>;
  readonly scan: () => Promise<void>;
  readonly runFullReview: () => Promise<void>;
  readonly pauseEnrich: () => Promise<void>;
  readonly resumeEnrich: () => Promise<void>;
  readonly ignoreFinding: (findingId: string, reason: string, expiresOn: string | null) => Promise<void>;
  readonly reopenFinding: (findingId: string) => Promise<void>;
}

function stage2KeyOf(diagram: ArchifyDiagramView): string | null {
  const s2 = diagram.stage2;
  return s2 ? `${s2.state}:${s2.phase ?? ''}:${s2.done}:${s2.failed ?? 0}` : null;
}

function isActiveScan(diagram: ArchifyDiagramView | null, head: AuditHead | null): boolean {
  const s = head?.progress?.state;
  return diagram?.status === 'scanning' || diagram?.stage2?.state === 'running' || s === 'scanning' || s === 'reviewing';
}

export function useArchifyDiagram(
  projectId: string,
  scopeId: string | null,
  focusId: string | null,
  autoScan = true,
  driftMode = false,
): ArchifyDiagramState {
  const socket = useTransport();
  const [head, setHead] = useState<AuditHead | null>(null);
  const [diagram, setDiagram] = useState<ArchifyDiagramView | null>(null);
  const [loading, setLoading] = useState(true);
  const [scanning, setScanning] = useState(false);
  const [error, setError] = useState<RenderedSurface | null>(null);
  const [revision, setRevision] = useState(0);
  const autoTriggered = useRef(false);
  const seq = useRef(0);
  const lastStage2Key = useRef<string | null>(null);

  const refresh = useCallback(async (silent = false) => {
    const turn = ++seq.current;
    if (!silent) setLoading(true);
    try {
      const reply = await socket.call(
        'architecture.get',
        { op: 'diagram', scopeId, focusId, ...(driftMode ? { drift: true } : {}) },
        projectId,
      );
      if (turn !== seq.current) return;
      setHead(reply.head);
      if (reply.op === 'diagram') {
        const nextKey = stage2KeyOf(reply.data);
        if (silent && nextKey !== lastStage2Key.current) setRevision((r) => r + 1);
        lastStage2Key.current = nextKey;
        setDiagram(reply.data);
      }
      setError(null);
    } catch (failure) {
      if (turn === seq.current) setError(describeSurface(failure));
    } finally {
      if (turn === seq.current && !silent) setLoading(false);
    }
  }, [socket, projectId, scopeId, focusId, driftMode]);

  const runAction = useCallback(async (work: () => Promise<void>, withScanning = false, bumpRevision = false) => {
    if (withScanning) setScanning(true);
    setError(null);
    try {
      await work();
      await refresh();
      if (bumpRevision) setRevision((r) => r + 1);
    } catch (failure) {
      setError(describeSurface(failure));
    } finally {
      if (withScanning) setScanning(false);
    }
  }, [refresh]);

  const scan = useCallback(() => runAction(async () => {
    const reply = await socket.call('architecture.act', { op: 'scan_static' }, projectId);
    setHead(reply.head);
  }, true, true), [socket, projectId, runAction]);

  const enable = useCallback(() => runAction(async () => {
    const cfg = await socket.call('architecture.act', {
      op: 'configure', enabled: true, afterMilestone: false, expectedRev: head?.configRev ?? 0,
    }, projectId);
    setHead(cfg.head);
    const scanned = await socket.call('architecture.act', { op: 'scan_static' }, projectId);
    setHead(scanned.head);
  }, true, true), [socket, projectId, head?.configRev, runAction]);

  const runFullReview = useCallback(() => runAction(async () => {
    const reply = await socket.call('architecture.act', { op: 'run', expectedRev: head?.configRev ?? 0 }, projectId);
    setHead(reply.head);
  }, true, true), [socket, projectId, head?.configRev, runAction]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (autoScan && !autoTriggered.current && !scanning && !loading && head?.enabled && diagram?.status === 'empty') {
      autoTriggered.current = true;
      void scan();
    }
  }, [autoScan, head?.enabled, diagram?.status, loading, scan, scanning]);

  const activeScan = isActiveScan(diagram, head);
  useEffect(() => {
    if (!activeScan) return;
    const timer = setInterval(() => void refresh(true), 2_500);
    return () => clearInterval(timer);
  }, [activeScan, refresh]);

  const pauseEnrich = useCallback(() => runAction(async () => {
    setHead((await socket.call('architecture.act', { op: 'pause_enrich' }, projectId)).head);
  }), [socket, projectId, runAction]);

  const resumeEnrich = useCallback(() => runAction(async () => {
    setHead((await socket.call('architecture.act', { op: 'resume_enrich' }, projectId)).head);
  }), [socket, projectId, runAction]);

  const ignoreFinding = useCallback((findingId: string, reason: string, expiresOn: string | null) => runAction(async () => {
    setHead((await socket.call('architecture.act', { op: 'ignore_finding', findingId, reason, expiresOn }, projectId)).head);
  }, false, true), [socket, projectId, runAction]);

  const reopenFinding = useCallback((findingId: string) => runAction(async () => {
    setHead((await socket.call('architecture.act', { op: 'reopen_finding', findingId }, projectId)).head);
  }, false, true), [socket, projectId, runAction]);

  return {
    head,
    diagram,
    loading,
    scanning: scanning || head?.progress?.state === 'scanning',
    error,
    revision,
    refresh,
    enable,
    scan,
    runFullReview,
    pauseEnrich,
    resumeEnrich,
    ignoreFinding,
    reopenFinding,
  };
}

export interface FindingsFilter {
  readonly scopeId?: string | null | undefined;
  readonly status: 'open' | 'ignored' | 'all';
  readonly category: 'all' | ArchifyFindingCategory;
  readonly targetKind?: 'box' | 'edge' | undefined;
  readonly targetId?: string | undefined;
}

export function useArchifyFindings(projectId: string, filter: FindingsFilter, revision: number) {
  const socket = useTransport();
  const queryKey = JSON.stringify([
    projectId,
    filter.scopeId ?? null,
    filter.status,
    filter.category,
    filter.targetKind ?? null,
    filter.targetId ?? null,
  ]);
  const [state, setState] = useState<{
    readonly key: string;
    readonly items: readonly ArchifyFinding[];
    readonly total: number;
    readonly nextCursor: string | null;
  }>({ key: '', items: [], total: 0, nextCursor: null });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<RenderedSurface | null>(null);
  const seq = useRef(0);

  const load = useCallback(async (cursor: string | null, append: boolean) => {
    const turn = ++seq.current;
    setLoading(true);
    try {
      const reply = await socket.call('architecture.get', {
        op: 'findings',
        ...(filter.scopeId ? { scopeId: filter.scopeId } : {}),
        status: filter.status,
        category: filter.category,
        ...(filter.targetKind ? { targetKind: filter.targetKind } : {}),
        ...(filter.targetId ? { targetId: filter.targetId } : {}),
        ...(cursor ? { cursor } : {}),
        limit: 20,
      }, projectId);
      if (turn !== seq.current || reply.op !== 'findings') return;
      setState((prev) => ({
        key: queryKey,
        items: append && prev.key === queryKey ? [...prev.items, ...reply.data.items] : reply.data.items,
        total: reply.data.total,
        nextCursor: reply.data.nextCursor,
      }));
      setError(null);
    } catch (failure) {
      if (turn === seq.current) setError(describeSurface(failure));
    } finally {
      if (turn === seq.current) setLoading(false);
    }
  }, [socket, projectId, queryKey, filter.scopeId, filter.status, filter.category, filter.targetKind, filter.targetId]);

  useEffect(() => {
    void load(null, false);
  }, [load, revision]);

  const fresh = state.key === queryKey;
  const nextCursor = fresh ? state.nextCursor : null;
  return {
    items: fresh ? state.items : [],
    total: fresh ? state.total : 0,
    loading: loading || !fresh,
    error,
    more: nextCursor ? () => void load(nextCursor, true) : null,
    retry: () => void load(null, false),
  };
}

interface ExplainerTrail {
  readonly items: readonly ArchifyExplainer[];
  readonly index: number;
}

const EMPTY_TRAIL: ExplainerTrail = { items: [], index: -1 };

function summarizeHistory(trail: ExplainerTrail): ArchifyExplainTurn[] {
  if (trail.index < 0) return [];
  return trail.items.slice(Math.max(0, trail.index - 5), trail.index + 1).map((item) => {
    const files = new Set<string>();
    for (const b of item.bullets) {
      for (const c of b.citations) files.add(c.file);
    }
    for (const s of item.steps) {
      if (s.citation?.file) files.add(s.citation.file);
    }
    return {
      question: item.question,
      conclusion: item.conclusion,
      files: [...files].slice(0, 12),
    };
  });
}

/** A question that got no answer, kept so the owner sees what failed and can ask it again. */
export interface FailedQuestion {
  readonly question: string;
  readonly target: ArchifyTargetRef | null;
  readonly surface: RenderedSurface;
}

export function useArchifyExplainer(projectId: string) {
  const socket = useTransport();
  const [trail, setTrail] = useState<ExplainerTrail>(EMPTY_TRAIL);
  const trailRef = useRef<ExplainerTrail>(EMPTY_TRAIL);
  trailRef.current = trail;
  const [loading, setLoading] = useState(false);
  const [pendingQuestion, setPendingQuestion] = useState<string | null>(null);
  const [failed, setFailed] = useState<FailedQuestion | null>(null);
  const seq = useRef(0);

  const ask = useCallback(async (question: string, target?: ArchifyTargetRef | null) => {
    const trimmed = question.trim();
    if (!trimmed) return;
    const turn = ++seq.current;
    const history = summarizeHistory(trailRef.current);
    setLoading(true);
    setPendingQuestion(trimmed);
    setFailed(null);
    try {
      const reply = await socket.call('architecture.act', {
        op: 'explain',
        question: trimmed,
        target: target ?? null,
        ...(history.length ? { history } : {}),
      }, projectId);
      if (turn !== seq.current || reply.op !== 'explain') return;
      setTrail((prev) => ({ items: [...prev.items, reply.result], index: prev.items.length }));
    } catch (failure) {
      if (turn === seq.current) setFailed({ question: trimmed, target: target ?? null, surface: describeSurface(failure) });
    } finally {
      if (turn === seq.current) {
        setLoading(false);
        setPendingQuestion(null);
      }
    }
  }, [socket, projectId]);

  const retry = useCallback(() => (failed ? ask(failed.question, failed.target) : undefined), [ask, failed]);

  const back = useCallback(() => {
    seq.current += 1;
    setLoading(false);
    setPendingQuestion(null);
    setTrail((prev) => (prev.index > 0 ? { ...prev, index: prev.index - 1 } : prev));
    setFailed(null);
  }, []);

  const forward = useCallback(() => {
    seq.current += 1;
    setLoading(false);
    setPendingQuestion(null);
    setTrail((prev) => (prev.index >= 0 && prev.index < prev.items.length - 1 ? { ...prev, index: prev.index + 1 } : prev));
    setFailed(null);
  }, []);

  const goTo = useCallback((nextIndex: number) => {
    seq.current += 1;
    setLoading(false);
    setPendingQuestion(null);
    setTrail((prev) => (nextIndex >= 0 && nextIndex < prev.items.length ? { ...prev, index: nextIndex } : prev));
    setFailed(null);
  }, []);

  const close = useCallback(() => {
    seq.current += 1;
    setTrail(EMPTY_TRAIL);
    setLoading(false);
    setPendingQuestion(null);
    setFailed(null);
  }, []);

  return {
    current: trail.index >= 0 ? (trail.items[trail.index] ?? null) : null,
    items: trail.items,
    index: trail.index,
    canBack: trail.index > 0,
    canForward: trail.index >= 0 && trail.index < trail.items.length - 1,
    loading,
    pendingQuestion,
    failed,
    ask,
    retry,
    back,
    forward,
    goTo,
    close,
  };
}
