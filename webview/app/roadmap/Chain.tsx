import type { SliceUsage } from '../../../src/shared/contracts/efficiency';
import type { Trace } from '../../../src/shared/contracts/trace';
import { tookSaid } from '../../../src/shared/core';
import type { Bridge } from '../bridge';
import { tokensSaid } from '../efficiency/SliceUsage';
import { usageTotal } from '../efficiency/useSliceUsage';
import { KeyValue } from '../kit';
import type { SliceEntry } from '../shell/model';
import type { RoadmapItem } from '../shell/routeProject';
import type { RelayRoute } from '../shell/routes';
import { useTrace } from './useTrace';

/** Where a link of the chain goes: a decision or a question by its id ("M13/d2", "M13/i1"), or a commit. */
export type ChainTo = { kind: 'decision' | 'investigation'; id: string } | { kind: 'commit'; hash: string };

/** A decision's or a question's id as its address on the Roadmap: its milestone, and the item in it. */
export function chainAddress(id: string): { milestone: string; item: RoadmapItem } | undefined {
  const at = /^(.+)\/([di])(\d+)$/.exec(id);
  return at ? { milestone: at[1], item: { kind: at[2] === 'd' ? 'decision' : 'investigation', n: Number(at[3]) } } : undefined;
}

/** Where a decision's or a question's link goes: its milestone's page on the Roadmap, with its item, and no drawer open. */
export function chainRoute(id: string, projectId: string): RelayRoute | undefined {
  const at = chainAddress(id);
  return at ? { kind: 'project', projectId, section: 'roadmap', milestone: at.milestone, item: at.item } : undefined;
}

export interface SliceChainProps {
  entry: SliceEntry;
  /** Its milestone's questions and decisions; undefined while they load (their ids are said meanwhile). */
  trace: Trace | undefined;
  /** Its usage, the Usage tab's own view. */
  usage: SliceUsage | null | undefined;
  onChain(to: ChainTo): void;
  /** Opens the drawer's Usage tab. */
  onUsage(): void;
}

/**
 * What a slice came from and what it led to, under its steps: the decision, and under it the question that decision came
 * from (or only the question, or "Nothing recorded"); then its commit and what it cost. One or two steps, never a graph.
 */
export function SliceChain({ entry, trace, usage, onChain, onUsage }: SliceChainProps) {
  const { slice, phase } = entry;
  const decisionId = slice.fromDecision ?? null;
  const decision = decisionId ? trace?.decisions.find((one) => one.id === decisionId) : undefined;
  const questionId = slice.fromInvestigation ?? decision?.investigationId ?? null;
  const question = questionId ? trace?.investigations.find((one) => one.id === questionId) : undefined;
  const commit = slice.record?.mergeCommit ?? null;
  const spent = usage?.tokensRecorded ? usage : undefined;
  const cost = spent ? (
    <button type="button" className="dec-link chain-cost" onClick={onUsage}>
      {commit || phase === 'done' ? `${tokensSaid({ total: usageTotal(spent) })} · ${tookSaid(spent.minutes * 60_000)}` : `${tokensSaid({ total: usageTotal(spent) })} so far`}
      <span aria-hidden="true"> ›</span>
    </button>
  ) : null;
  const from =
    decisionId || questionId ? (
      <span className="dec-slices">
        {decisionId ? (
          <button type="button" className="dec-link chain-decision" onClick={() => onChain({ kind: 'decision', id: decisionId })}>
            {decision?.sentence ?? `Decision ${decisionId}`}
            <span aria-hidden="true"> ›</span>
          </button>
        ) : null}
        {questionId ? (
          <button type="button" className="dec-link chain-question" style={decisionId ? { paddingLeft: 'var(--k-s-4)' } : undefined} onClick={() => onChain({ kind: 'investigation', id: questionId })}>
            <span aria-hidden="true">{decisionId ? '↳ ◇ ' : '◇ '}</span>
            {question?.question ?? `Question ${questionId}`}
            <span aria-hidden="true"> ›</span>
          </button>
        ) : null}
      </span>
    ) : (
      <span className="rl-muted chain-none">Nothing recorded</span>
    );
  const to = commit ? (
    <span className="dec-links">
      <button type="button" className="dec-link chain-commit" onClick={() => onChain({ kind: 'commit', hash: commit })}>
        {`Commit ${commit}`}
        <span aria-hidden="true"> ›</span>
      </button>
      {cost}
    </span>
  ) : phase === 'plan' ? (
    <span className="rl-muted chain-none">Nothing yet</span>
  ) : (
    <span className="dec-links">
      <span className="chain-none">{phase === 'done' ? 'Merged' : 'No commit yet'}</span>
      {cost ? <> · {cost}</> : null}
    </span>
  );
  return (
    <div className="chain" aria-label="Where it came from and what it led to">
      <KeyValue
        rows={[
          ['Came from', from],
          ['Led to', to],
        ]}
      />
    </div>
  );
}

/** `SliceChain` with its milestone's trace read from the `trace:` view. */
export function TracedChain({ bridge, projectRoot, ...rest }: Omit<SliceChainProps, 'trace'> & { bridge: Bridge; projectRoot: string }) {
  const trace = useTrace(bridge, projectRoot, rest.entry.milestone.id);
  return <SliceChain trace={trace} {...rest} />;
}
