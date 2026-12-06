import { LIFECYCLE_STATES } from '@relay-v3/contract';

export { openConnection, openDatabase } from './core/connection';
export { migrate, type SqlConnection } from './migrations/runner';
export { GLOBAL_MIGRATIONS } from './migrations/global';
export { GlobalStore, openGlobalStore } from './global/store';

/** A `CHECK` clause that keeps a column to the lifecycle states the contract names. */
export function lifecycleCheck(column: string): string {
  return `CHECK (${column} IN (${LIFECYCLE_STATES.map((state) => `'${state}'`).join(', ')}))`;
}
