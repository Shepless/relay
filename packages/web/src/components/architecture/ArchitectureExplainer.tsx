// Chat + Live Diagram Architecture Explainer: full-height synced diagram on the left, continuous AI conversation thread on the right.
import type { ArchifyExplainer, ArchifyTargetRef } from '@relay-v3/contract';
import { useEffect, useMemo, useRef, useState } from 'react';
import { cn } from '../../ui/cn';
import { useMediaQuery } from '../../ui/use-media-query';
import { Badge } from '../relay/Badge';
import { Button, IconButton } from '../relay/Button';
import { Skeleton } from '../relay/Extras';
import { Icon } from '../relay/Icon';
import { OwnerSurface } from '../relay/OwnerSurface';
import { FlatList, FlatListRow, PanelHeader, PanelSection, PanelToolbar, SidePanel, SurfacePanel } from '../relay/Panel';
import { StatusIcon } from '../relay/Status';
import { ExplainerDiagram } from './ExplainerDiagram';
import { PathLink, type OpenFile } from './PathLink';
import type { FailedQuestion } from './use-archify';

export interface ArchitectureExplainerProps {
  readonly explainer: ArchifyExplainer;
  readonly items: readonly ArchifyExplainer[];
  readonly index: number;
  readonly canBack: boolean;
  readonly canForward: boolean;
  readonly loading: boolean;
  readonly pendingQuestion?: string | null | undefined;
  readonly failed?: FailedQuestion | null | undefined;
  readonly projectId: string;
  readonly onRetry: () => unknown;
  readonly onBack: () => void;
  readonly onForward: () => void;
  readonly onGoTo: (index: number) => void;
  readonly onClose: () => void;
  readonly onAsk: (question: string, target?: ArchifyTargetRef | null) => void;
  readonly onOpenFile: OpenFile;
  readonly onAskLead: (draft: string) => void;
}

function shortCite(path: string, line: number): string {
  const parts = path.split('/');
  const label = parts.length > 2 ? parts.slice(-2).join('/') : path;
  return `${label}:${line}`;
}

function compactTitle(question: string): string {
  const clean = question
    .replace(/^Explain\s+/i, '')
    .replace(/\s+and how to fix it safely\.?$/i, '')
    .replace(/^["'“”]+|["'“”]+$/g, '')
    .trim();
  return clean.length > 56 ? `${clean.slice(0, 55).trimEnd()}…` : clean;
}

function explainStageLabel(elapsedSec: number): string {
  if (elapsedSec < 3) return 'Tracing call paths and files…';
  if (elapsedSec < 12) return 'Analyzing cited code with AI…';
  return 'Building diagram and walkthrough…';
}

function useElapsedSeconds(active: boolean, resetKey: string | null): number {
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    if (!active) {
      setElapsed(0);
      return;
    }
    const started = Date.now();
    setElapsed(0);
    const id = setInterval(() => setElapsed(Math.floor((Date.now() - started) / 1000)), 1000);
    return () => clearInterval(id);
  }, [active, resetKey]);
  return elapsed;
}

function ToneCell({ text, tone }: { readonly text: string; readonly tone?: 'good' | 'caution' | 'neutral' | undefined }) {
  return (
    <span className={cn(
      'inline-flex items-center gap-1',
      tone === 'good' && 'text-success',
      tone === 'caution' && 'text-warning',
      (!tone || tone === 'neutral') && 'text-foreground/90',
    )}>
      {tone === 'good' && <Icon name="circle-check" size={12} />}
      {tone === 'caution' && <Icon name="triangle-alert" size={12} />}
      <span>{text}</span>
    </span>
  );
}

function FollowUpForm({
  loading,
  followUpText,
  setFollowUpText,
  onAsk,
}: {
  readonly loading: boolean;
  readonly followUpText: string;
  readonly setFollowUpText: (v: string) => void;
  readonly onAsk: ArchitectureExplainerProps['onAsk'];
}) {
  return (
    <form
      className="flex items-center gap-1.5 rounded-md border border-edge bg-composer py-1 pl-3 pr-1.5 transition-colors focus-within:border-primary/55 focus-within:ring-2 focus-within:ring-primary/15"
      onSubmit={(e) => {
        e.preventDefault();
        if (!followUpText.trim() || loading) return;
        onAsk(followUpText.trim());
        setFollowUpText('');
      }}
    >
      <input
        type="text"
        aria-label="Ask a follow-up question"
        placeholder="Ask a follow-up question…"
        value={followUpText}
        onChange={(e) => setFollowUpText(e.target.value)}
        className="h-7 min-w-0 flex-1 bg-transparent text-xs text-foreground placeholder:text-muted-foreground focus:outline-none max-md:text-base"
      />
      <Button type="submit" size="sm" variant="primary" icon="send" loading={loading} disabled={!followUpText.trim()}>
        Ask
      </Button>
    </form>
  );
}

function TurnBullets({
  bullets,
  onOpenFile,
}: {
  readonly bullets: ArchifyExplainer['bullets'];
  readonly onOpenFile: OpenFile;
}) {
  if (bullets.length === 0) return null;
  return (
    <ul className="space-y-1.5 text-xs text-foreground/85">
      {bullets.map((bullet, idx) => (
        <li key={idx} className="flex items-start gap-2 leading-relaxed">
          <span className="mt-1.5 inline-block size-1.5 shrink-0 rounded-full bg-primary" />
          <div className="min-w-0 flex-1 space-x-1.5 wrap-anywhere">
            <span>{bullet.text}</span>
            {bullet.citations.map((c, ci) => (
              <button
                key={`${c.file}:${c.line}:${ci}`}
                type="button"
                onClick={() => onOpenFile(c.file, c.line)}
                className="inline-flex cursor-pointer items-center rounded-sm bg-card px-1.5 py-0.5 font-mono text-[11px] text-primary hover:underline"
              >
                {shortCite(c.file, c.line)}
              </button>
            ))}
          </div>
        </li>
      ))}
    </ul>
  );
}

function TurnSteps({
  steps,
  isActiveTurn,
  selectedStepId,
  onSelectStep,
  onHoverStep,
  onOpenFile,
}: {
  readonly steps: ArchifyExplainer['steps'];
  readonly isActiveTurn: boolean;
  readonly selectedStepId: string | null;
  readonly onSelectStep: (stepId: string) => void;
  readonly onHoverStep: (stepId: string | null) => void;
  readonly onOpenFile: OpenFile;
}) {
  if (steps.length === 0) return null;
  return (
    <PanelSection title="Walkthrough" count={steps.length}>
      <FlatList aria-label="Walkthrough steps" className="md:-mx-2">
        {steps.map((step) => {
          const isSelected = isActiveTurn && selectedStepId === step.id;
          return (
            <FlatListRow key={step.id} highlighted={isSelected}>
              <button
                type="button"
                aria-pressed={isSelected}
                onMouseEnter={() => { if (isActiveTurn) onHoverStep(step.id); }}
                onMouseLeave={() => { if (isActiveTurn) onHoverStep(null); }}
                onClick={() => onSelectStep(step.id)}
                className="flex min-h-10 w-full cursor-pointer items-start gap-2.5 px-3 py-2 text-left"
              >
                <span className={cn(
                  'mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold tabular-nums',
                  isSelected ? 'bg-primary text-primary-foreground' : 'bg-secondary text-muted-foreground',
                )}>
                  {step.index}
                </span>
                <div className="min-w-0 flex-1 space-y-0.5">
                  <span className="block text-[13px] leading-[18px] font-medium text-foreground wrap-anywhere">{step.title}</span>
                  <span className="block text-xs leading-relaxed text-muted-foreground wrap-anywhere">{step.detail}</span>
                </div>
              </button>
              {isSelected && step.citation && (
                <div className="mx-3 mb-2.5 overflow-hidden rounded-md border border-edge bg-sidebar">
                  <div className="flex items-center justify-between gap-2 border-b border-edge px-2.5 py-1.5 text-[11px]">
                    <PathLink path={step.citation.file} line={step.citation.line} onOpen={onOpenFile} />
                    <Badge variant="outline">L{step.citation.line}</Badge>
                  </div>
                  <pre className="chat-scroll max-h-36 overflow-auto p-2.5 font-mono text-[11px] leading-relaxed text-foreground/90">
                    <code>{step.citation.snippet}</code>
                  </pre>
                </div>
              )}
            </FlatListRow>
          );
        })}
      </FlatList>
    </PanelSection>
  );
}

function TurnComparison({ comparison }: { readonly comparison: NonNullable<ArchifyExplainer['comparison']> }) {
  return (
    <PanelSection title={comparison.title} variant="inset">
      <div className="overflow-x-auto">
        <table className="w-full border-collapse text-left text-[11px]">
          <thead>
            <tr className="border-b border-edge text-muted-foreground">
              <th className="py-1.5 pr-2 font-medium">Module</th>
              {comparison.columns.map((col) => (
                <th key={col} className="py-1.5 pr-2 font-medium">{col}</th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-edge/50">
            {comparison.rows.map((row) => (
              <tr key={row.label}>
                <td className="py-1.5 pr-2 font-medium text-foreground">{row.label}</td>
                {row.cells.map((cell, ci) => (
                  <td key={ci} className="py-1.5 pr-2"><ToneCell text={cell.text} tone={cell.tone} /></td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </PanelSection>
  );
}

function ChatTurn({
  turn,
  turnIndex,
  totalTurns,
  isActiveTurn,
  isLatest,
  selectedStepId,
  loading,
  onActivateTurn,
  onSelectStep,
  onHoverStep,
  onOpenFile,
  onAsk,
}: {
  readonly turn: ArchifyExplainer;
  readonly turnIndex: number;
  readonly totalTurns: number;
  readonly isActiveTurn: boolean;
  readonly isLatest: boolean;
  readonly selectedStepId: string | null;
  readonly loading: boolean;
  readonly onActivateTurn: () => void;
  readonly onSelectStep: (stepId: string) => void;
  readonly onHoverStep: (stepId: string | null) => void;
  readonly onOpenFile: OpenFile;
  readonly onAsk: ArchitectureExplainerProps['onAsk'];
}) {
  return (
    <section
      aria-label={`Turn ${turnIndex + 1}`}
      className={cn('space-y-3.5', turnIndex > 0 && 'border-t border-hairline pt-5')}
    >
      {/* User prompt bubble */}
      <div className="flex items-start justify-between gap-2 rounded-lg border border-edge bg-secondary/55 px-3 py-2">
        <p className="m-0 min-w-0 flex-1 text-xs font-medium leading-relaxed text-foreground wrap-anywhere">
          {turn.question}
        </p>
        {totalTurns > 1 && (
          isActiveTurn ? (
            <Badge variant="outline" className="shrink-0 border-primary/40 text-primary">Diagram</Badge>
          ) : (
            <Button size="sm" variant="ghost" className="h-6 shrink-0 px-2 text-[11px]" onClick={onActivateTurn}>
              Show diagram
            </Button>
          )
        )}
      </div>

      {/* Assistant answer */}
      <div className="space-y-4">
        <h3 className="m-0 text-[14px] font-semibold leading-snug text-foreground wrap-anywhere">
          {turn.conclusion}
        </h3>

        <TurnBullets bullets={turn.bullets} onOpenFile={onOpenFile} />

        <TurnSteps
          steps={turn.steps}
          isActiveTurn={isActiveTurn}
          selectedStepId={selectedStepId}
          onSelectStep={onSelectStep}
          onHoverStep={onHoverStep}
          onOpenFile={onOpenFile}
        />

        {turn.comparison && <TurnComparison comparison={turn.comparison} />}

        {turn.caveats.length > 0 && (
          <p className="m-0 text-[11px] leading-relaxed text-muted-foreground">
            {turn.caveats.join(' ')}
          </p>
        )}

        {isLatest && !loading && turn.followUps.length > 0 && (
          <PanelSection title="Explore further">
            <FlatList aria-label="Follow-up questions" className="md:-mx-2">
              {turn.followUps.map((f, idx) => (
                <FlatListRow key={idx}>
                  <button
                    type="button"
                    onClick={() => onAsk(f.question, f.target ?? null)}
                    className="flex min-h-9 w-full cursor-pointer items-center gap-2 px-3 py-2 text-left text-xs text-foreground"
                  >
                    <Icon name="corner-down-left" size={12} className="shrink-0 text-primary" />
                    <span className="min-w-0 flex-1 truncate">{f.label}</span>
                  </button>
                </FlatListRow>
              ))}
            </FlatList>
          </PanelSection>
        )}
      </div>
    </section>
  );
}

function QuestionBubble({ question }: { readonly question: string }) {
  return (
    <div className="rounded-lg border border-edge bg-secondary/55 px-3 py-2">
      <p className="m-0 text-xs font-medium leading-relaxed text-foreground wrap-anywhere">{question}</p>
    </div>
  );
}

function FailedChatTurn({ failed, projectId, onRetry }: {
  readonly failed: FailedQuestion;
  readonly projectId: string;
  readonly onRetry: () => unknown;
}) {
  return (
    <section aria-label="Question without an answer" className="space-y-3 border-t border-hairline pt-5">
      <QuestionBubble question={failed.question} />
      <OwnerSurface variant="inline" surface={failed.surface} projectId={projectId} onRetry={onRetry} />
    </section>
  );
}

function PendingChatTurn({ question, elapsedSec }: { readonly question: string; readonly elapsedSec: number }) {
  const stageText = explainStageLabel(elapsedSec);
  return (
    <section aria-label="Generating answer" className="space-y-3 border-t border-hairline pt-5">
      <QuestionBubble question={question} />
      <div role="status" className="space-y-3 rounded-lg border border-edge bg-card/70 p-3.5">
        <div className="flex items-center gap-2 text-xs text-foreground">
          <StatusIcon tone="building" size={14} />
          <span className="min-w-0 flex-1 truncate font-medium">{stageText}</span>
          {elapsedSec > 0 && <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">{elapsedSec}s</span>}
        </div>
        <div className="space-y-2" aria-hidden="true">
          <Skeleton className="h-3.5 w-5/6" />
          <Skeleton className="h-3 w-3/4" />
          <Skeleton className="h-3 w-2/3" />
        </div>
      </div>
    </section>
  );
}

function DiagramSwitcher({
  count,
  index,
  canBack,
  canForward,
  onBack,
  onForward,
}: {
  readonly count: number;
  readonly index: number;
  readonly canBack: boolean;
  readonly canForward: boolean;
  readonly onBack: () => void;
  readonly onForward: () => void;
}) {
  if (count <= 1) return null;
  return (
    <div className="flex shrink-0 items-center gap-1">
      <IconButton size="sm" icon="chevron-left" label="Previous answer" disabled={!canBack} onClick={onBack} />
      <span className="px-1 text-[11px] font-medium tabular-nums text-muted-foreground">
        {index + 1} / {count}
      </span>
      <IconButton size="sm" icon="chevron-right" label="Next answer" disabled={!canForward} onClick={onForward} />
    </div>
  );
}

/** Initial loading skeleton shown only for Turn 1 before any diagram or conversation exists. */
export function ExplainerSkeleton({
  question,
  onClose,
}: Pick<ArchitectureExplainerProps, 'items' | 'index' | 'canBack' | 'canForward' | 'onBack' | 'onForward' | 'onGoTo' | 'onClose'> & {
  readonly question: string;
}) {
  const elapsedSec = useElapsedSeconds(true, question);
  const stageText = explainStageLabel(elapsedSec);
  const timerText = elapsedSec > 0 ? `${elapsedSec}s` : null;

  return (
    <article aria-busy="true" className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-background">
      <PanelToolbar className="flex-nowrap gap-2">
        <Button size="sm" variant="ghost" icon="arrow-left" onClick={onClose}>Map</Button>
        <span aria-hidden="true" className="h-4 w-px shrink-0 bg-hairline" />
        <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">{compactTitle(question)}</span>
        <div role="status" className="ml-auto flex shrink-0 items-center gap-2 text-xs text-muted-foreground">
          <StatusIcon tone="building" size={14} />
          <span className="hidden sm:inline">{stageText}</span>
          {timerText && <span className="tabular-nums text-[11px]">{timerText}</span>}
        </div>
      </PanelToolbar>

      <div className="chat-scroll flex min-h-0 flex-1 flex-col overflow-y-auto lg:flex-row lg:overflow-hidden">
        <div className="flex shrink-0 flex-col p-4 lg:min-h-0 lg:min-w-0 lg:flex-1">
          <SurfacePanel
            flush
            className="h-72 flex-none bg-sidebar lg:h-auto lg:flex-1"
            header={(
              <PanelHeader
                title="Building diagram"
                actions={timerText ? <span className="text-[11px] tabular-nums text-muted-foreground">{timerText}</span> : undefined}
              />
            )}
            bodyClassName="grid flex-1 place-items-center bg-sidebar p-6"
          >
            <div className="flex w-full max-w-sm flex-col items-center gap-4 text-center">
              <div className="flex items-center gap-2.5 rounded-lg border border-edge bg-popover/90 px-4 py-2.5 shadow-sm">
                <StatusIcon tone="building" size={16} />
                <div className="text-left">
                  <div className="text-xs font-medium text-foreground">{stageText}</div>
                  <div className="text-[11px] text-muted-foreground">Reading cited code with AI · usually 15–25s</div>
                </div>
              </div>
              <div className="flex w-full flex-col gap-3 opacity-45" aria-hidden="true">
                <div className="grid grid-cols-2 gap-3">
                  <Skeleton className="h-12 rounded-md" />
                  <Skeleton className="h-12 rounded-md" />
                </div>
                <Skeleton className="mx-auto h-12 w-1/2 rounded-md" />
              </div>
            </div>
          </SurfacePanel>
        </div>

        <SidePanel
          aria-label="Architecture chat"
          className="shrink-0 border-t border-hairline lg:min-h-0 lg:w-[30rem] lg:shrink-0 lg:border-t-0 xl:w-[34rem]"
          header={<PanelHeader title="Conversation" />}
          bodyClassName="space-y-4 overflow-visible lg:overflow-y-auto"
        >
          <QuestionBubble question={question} />
          <div className="space-y-2.5 px-1" aria-hidden="true">
            <Skeleton className="h-4 w-5/6" />
            <Skeleton className="h-3 w-full" />
            <Skeleton className="h-3 w-4/5" />
          </div>
        </SidePanel>
      </div>
    </article>
  );
}

function stepForTurn(turn: ArchifyExplainer, selected: Readonly<Record<number, string>>, turnIdx: number): string | null {
  return selected[turnIdx] ?? turn.steps[0]?.id ?? null;
}

export function ArchitectureExplainer(props: ArchitectureExplainerProps) {
  const {
    explainer,
    items,
    index,
    canBack,
    canForward,
    loading,
    pendingQuestion,
    failed,
    projectId,
    onRetry,
    onBack,
    onForward,
    onGoTo,
    onClose,
    onAsk,
    onOpenFile,
    onAskLead,
  } = props;
  const isCompact = useMediaQuery('(max-width: 1023.98px)');
  const [selectedByTurn, setSelectedByTurn] = useState<Readonly<Record<number, string>>>({});
  const [hoveredStepId, setHoveredStepId] = useState<string | null>(null);
  const [followUpText, setFollowUpText] = useState('');
  const endRef = useRef<HTMLDivElement | null>(null);
  const pending = loading && pendingQuestion ? pendingQuestion : null;
  const elapsedSec = useElapsedSeconds(pending !== null, pending);

  // Auto-scroll the conversation thread whenever a new turn arrives, or a follow-up starts loading or fails.
  useEffect(() => {
    endRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'end' });
  }, [items.length, pending, failed]);

  const activeStepId = stepForTurn(explainer, selectedByTurn, index);
  const effectiveStep = useMemo(() => {
    const id = hoveredStepId ?? activeStepId;
    return explainer.steps.find((s) => s.id === id) ?? explainer.steps[0] ?? null;
  }, [explainer.steps, hoveredStepId, activeStepId]);

  const activeNodeIds = useMemo(() => new Set(effectiveStep?.highlightIds ?? []), [effectiveStep]);
  const activeEdgeIds = useMemo(() => new Set(effectiveStep?.highlightEdgeIds ?? []), [effectiveStep]);

  const handlePickElement = (elementId: string) => {
    const match = explainer.steps.find(
      (s) => s.highlightIds.includes(elementId) || s.highlightEdgeIds.includes(elementId),
    );
    if (match) setSelectedByTurn((prev) => ({ ...prev, [index]: match.id }));
  };

  const selectTurnStep = (turnIdx: number, stepId: string) => {
    if (turnIdx !== index) onGoTo(turnIdx);
    setHoveredStepId(null);
    setSelectedByTurn((prev) => ({ ...prev, [turnIdx]: stepId }));
  };

  const topicTitle = compactTitle(items[0]?.question ?? explainer.question);
  const composer = <FollowUpForm loading={loading} followUpText={followUpText} setFollowUpText={setFollowUpText} onAsk={onAsk} />;

  return (
    <article className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-background">
      <PanelToolbar className="flex-nowrap gap-2">
        <Button size="sm" variant="ghost" icon="arrow-left" onClick={onClose}>
          Map
        </Button>
        <span aria-hidden="true" className="h-4 w-px shrink-0 bg-hairline" />
        <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">{topicTitle}</span>
        <DiagramSwitcher
          count={items.length}
          index={index}
          canBack={canBack}
          canForward={canForward}
          onBack={onBack}
          onForward={onForward}
        />
        <Button size="sm" variant="primary" icon="message-square" className="shrink-0" onClick={() => onAskLead(explainer.leadFixDraft)}>
          Ask Lead to fix
        </Button>
      </PanelToolbar>

      {/* Full-height interactive diagram on the left; continuous AI chat thread on the right */}
      <div className="chat-scroll flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-y-contain lg:flex-row lg:overflow-hidden">
        <div className="flex shrink-0 flex-col p-4 lg:min-h-0 lg:min-w-0 lg:flex-1">
          <ExplainerDiagram
            diagram={explainer.diagram}
            activeNodeIds={activeNodeIds}
            activeEdgeIds={activeEdgeIds}
            onPickElement={handlePickElement}
            className="h-72 flex-none lg:h-full lg:flex-1"
          />
        </div>

        <SidePanel
          aria-label="Architecture chat"
          className="shrink-0 border-t border-hairline lg:min-h-0 lg:w-[30rem] lg:shrink-0 lg:border-t-0 xl:w-[34rem]"
          header={(
            <PanelHeader
              title="Conversation"
              count={items.length}
              actions={<span className="text-[11px] text-muted-foreground">{isCompact ? 'Tap a step to highlight' : 'Click a step to highlight'}</span>}
            />
          )}
          footer={isCompact ? undefined : composer}
          bodyClassName="space-y-5 overflow-visible lg:overflow-y-auto"
        >
          {items.map((turn, i) => (
            <ChatTurn
              key={i}
              turn={turn}
              turnIndex={i}
              totalTurns={items.length}
              isActiveTurn={i === index}
              isLatest={i === items.length - 1}
              selectedStepId={stepForTurn(turn, selectedByTurn, i)}
              loading={loading}
              onActivateTurn={() => { setHoveredStepId(null); onGoTo(i); }}
              onSelectStep={(stepId) => selectTurnStep(i, stepId)}
              onHoverStep={setHoveredStepId}
              onOpenFile={onOpenFile}
              onAsk={onAsk}
            />
          ))}
          {pending && <PendingChatTurn question={pending} elapsedSec={elapsedSec} />}
          {!pending && failed && <FailedChatTurn failed={failed} projectId={projectId} onRetry={onRetry} />}
          <div ref={endRef} />
        </SidePanel>
      </div>

      {isCompact && (
        <div className="shrink-0 border-t border-edge bg-background px-4 py-2.5">
          {composer}
        </div>
      )}
    </article>
  );
}
