import type { Migration } from '../runner';
import initial from './001_initial';

/** The numbered migrations of `project.db`, in order. A schema change adds the next file and one line here. */
export const PROJECT_MIGRATIONS: readonly Migration[] = [{ version: 1, name: 'initial', sql: initial }];
