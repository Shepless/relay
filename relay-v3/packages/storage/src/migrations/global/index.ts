import type { Migration } from '../runner';
import initial from './001_initial';
import unifiedWorkflows from './002_unified_workflows';
import themeHighlight from './003_theme_highlight';
import subscriptions from './004_subscriptions';
import leadReadonlyWorkspace from './005_lead_readonly_workspace';
import verdictCarriesFindings from './006_verdict_carries_findings';

/** The numbered migrations of `global.db`, in order. A schema change adds the next file and one line here. */
export const GLOBAL_MIGRATIONS: readonly Migration[] = [
  { version: 1, name: 'initial', sql: initial },
  { version: 2, name: 'unified_workflows', sql: unifiedWorkflows },
  { version: 3, name: 'theme_highlight', sql: themeHighlight },
  { version: 4, name: 'subscriptions', sql: subscriptions },
  { version: 5, name: 'lead_readonly_workspace', sql: leadReadonlyWorkspace },
  { version: 6, name: 'verdict_carries_findings', sql: verdictCarriesFindings },
];
