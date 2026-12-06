import type { PlanSlice } from '../../../src/shared/contracts/plan';
import type { SliceEvent } from '../../../src/shared/contracts/slices';
import { SLICE_STATE as STATE_PHASE } from '../../../src/shared/needs';
import type { Phase } from './model';

const sentence = (text: string) => (text ? `${text.charAt(0).toUpperCase()}${text.slice(1)}${/[.!?]$/.test(text) ? '' : '.'}` : '');

/** When a slice last reached each phase. */
export function reachedAt(events: SliceEvent[]): Partial<Record<Phase, number>> {
  const reached: Partial<Record<Phase, number>> = {};
  for (const event of events) {
    if (event.kind === 'state' && event.state) {
      reached[STATE_PHASE[event.state]] = event.at;
    }
  }
  return reached;
}

/** What a slice went through on the way to where it is, in a sentence: its tries, and any clash. */
export function onTheWay(slice: Pick<PlanSlice, 'record'>, events: SliceEvent[]): string {
  const tries = slice.record?.tries;
  const clashes = events.filter((event) => event.kind === 'clash');
  const retries = events.filter((event) => event.kind === 'retry' || (event.kind === 'state' && event.text === 'built again')).length;
  const parts = [
    tries ? `${tries.n} ${tries.n === 1 ? 'try' : 'tries'} of ${tries.of}.` : '',
    clashes.length ? sentence(clashes.at(-1)?.text ?? '') : '',
    retries ? `Retried ${retries === 1 ? 'once' : `${retries} times`}.` : '',
  ].filter(Boolean);
  return parts.join(' ');
}

/** How many of a slice's checks are met, of how many it has, and whether they have been ruled on at all. */
export function checksOf(slice: Pick<PlanSlice, 'checks'>): { met: number; total: number; ruled: boolean } {
  const checks = slice.checks ?? [];
  return { met: checks.filter((check) => check.status === 'met').length, total: checks.length, ruled: checks.some((check) => check.status !== null) };
}

export const KIND_WORD = { product: 'In the product', tests: 'Tests', hand: 'By hand' } as const;
