import type { Migration } from '../migrations';
import { CACHE_WRITE_MIGRATIONS } from './cacheWrite';
import { TRACE_MIGRATIONS } from './trace';

/** Every migration after the ones `migrations.ts` lists itself: a new one is added here, so that file is not edited again. */
export const LATER_MIGRATIONS: readonly Migration[] = [...CACHE_WRITE_MIGRATIONS, ...TRACE_MIGRATIONS];
