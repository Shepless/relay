import type { Migration } from '../runner';
import initial from './001_initial';
import unifiedWorkflows from './002_unified_workflows';
import themeHighlight from './003_theme_highlight';
import subscriptions from './004_subscriptions';

/** The numbered migrations of `global.db`, in order. A schema change adds the next file and one line here. */
export const GLOBAL_MIGRATIONS: readonly Migration[] = [
  { version: 1, name: 'initial', sql: initial },
  { version: 2, name: 'unified_workflows', sql: unifiedWorkflows },
  { version: 3, name: 'theme_highlight', sql: themeHighlight },
  { version: 4, name: 'subscriptions', sql: subscriptions },
];
