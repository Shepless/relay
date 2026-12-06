import { LIFECYCLE_STATES } from '@relay-v3/contract';

export { openConnection, openDatabase } from './core/connection';

/** A `CHECK` clause that keeps a column to the lifecycle states the contract names. */
export function lifecycleCheck(column: string): string {
  return `CHECK (${column} IN (${LIFECYCLE_STATES.map((state) => `'${state}'`).join(', ')}))`;
}
