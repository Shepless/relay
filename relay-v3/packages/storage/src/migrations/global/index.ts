import type { Migration } from '../runner';
import initial from './001_initial';

/** The numbered migrations of `global.db`, in order. A schema change adds the next file and one line here. */
export const GLOBAL_MIGRATIONS: readonly Migration[] = [{ version: 1, name: 'initial', sql: initial }];
