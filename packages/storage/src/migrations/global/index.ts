import type { Migration } from '../runner';
import initial from './001_initial';
import unifiedWorkflows from './002_unified_workflows';
import themeHighlight from './003_theme_highlight';
import subscriptions from './004_subscriptions';
import leadReadonlyWorkspace from './005_lead_readonly_workspace';
import verdictCarriesFindings from './006_verdict_carries_findings';
import dropAgentReadOnly from './007_drop_agent_read_only';
import repairBuiltinAgentRoles from './008_repair_builtin_agent_roles';
import governorPartition from './009_governor_partition';
import consolidatedToolNames from './010_consolidated_tool_names';
import dropAgentKnowledgePacks from './011_drop_agent_knowledge_packs';
import workflowStepPlaybooks from './012_workflow_step_playbooks';
import trimBuiltinWorkflows from './013_trim_builtin_workflows';
import uidesignerVisualQa from './014_uidesigner_visual_qa';
import uidesignerResponsivePreview from './015_uidesigner_responsive_preview';
import integrations from './016_integrations';
import retireCoordWorkers from './017_retire_coord_workers';
import leanWorkflowsRetireAgents from './018_lean_workflows_retire_agents';
import retireMidnightAndHighlight from './019_retire_midnight_and_highlight';
import previewConfig from './020_preview_config';
import parallelModels from './021_parallel_reviewers';
import subscriptionSecrets from './022_subscription_secrets';
import triggerWakeHints from './023_trigger_wake_hints';
import mcpServers from './024_mcp_servers';
import themeTintsAndAccent from './025_theme_tints_and_accent';
import hostAccessAndOnboarding from './026_host_access_and_onboarding';
import tokenUsageLedger from './027_token_usage_ledger';
import quotaWindowUnits from './028_quota_window_units';
import subscriptionToolBridge from './029_subscription_tool_bridge';
import codexAcpPackage from './030_codex_acp_package';
import mcpOauthGrantedAt from './031_mcp_oauth_granted_at';
import notifyHighLoad from './032_notify_high_load';
import projectArchitectureEnabled from './033_project_architecture_enabled';
import architectureModels from './034_architecture_models';
import projectIcon from './035_project_icon';
import governorMaxParallelSlices from './036_governor_max_parallel_slices';
import revokedSessions from './037_revoked_sessions';
import architectureReaderModel from './038_architecture_reader_model';
import inboxHead from './039_inbox_head';
import priorityInbox from './040_priority_inbox';
import inboxHeadPriorityOnly from './041_inbox_head_priority_only';
import workers from './042_workers';
import retireInboxTypes from './043_retire_inbox_types';
import workerPaused from './044_worker_paused';
import flatUsageCosts from './045_flat_usage_costs';
import workerLabels from './046_worker_labels';
import workerIgnoredTools from './047_worker_ignored_tools';
import parallelModelsStep from './048_parallel_models';
import optionalStepTimeout from './049_optional_step_timeout';
import mergeCheckFlag from './050_merge_check_flag';
import dropDeliveryCheckSteps from './051_drop_delivery_check_steps';
import githubPulls from './052_github_pulls';
import githubPullOwnership from './053_github_pull_ownership';
import githubWebhooks from './054_github_webhooks';
import pendingHandoffs from './055_pending_handoffs';
import githubPullsActive from './056_github_pulls_active';
import githubPullsLinked from './057_github_pulls_linked';
import engineeringStandards from './058_engineering_standards';
import defaultEngineeringStandards from './059_default_engineering_standards';
import systemAudit from './060_system_audit';
import workflowStepChecks from './061_workflow_step_checks';

/** The numbered migrations of `global.db`, in order. A schema change adds the next file and one line here. */
export const GLOBAL_MIGRATIONS: readonly Migration[] = [
  { version: 1, name: 'initial', sql: initial },
  { version: 2, name: 'unified_workflows', sql: unifiedWorkflows },
  { version: 3, name: 'theme_highlight', sql: themeHighlight },
  { version: 4, name: 'subscriptions', sql: subscriptions },
  { version: 5, name: 'lead_readonly_workspace', sql: leadReadonlyWorkspace },
  { version: 6, name: 'verdict_carries_findings', sql: verdictCarriesFindings },
  { version: 7, name: 'drop_agent_read_only', sql: dropAgentReadOnly },
  { version: 8, name: 'repair_builtin_agent_roles', sql: repairBuiltinAgentRoles },
  { version: 9, name: 'governor_partition', sql: governorPartition },
  { version: 10, name: 'consolidated_tool_names', sql: consolidatedToolNames },
  { version: 11, name: 'drop_agent_knowledge_packs', sql: dropAgentKnowledgePacks },
  { version: 12, name: 'workflow_step_playbooks', sql: workflowStepPlaybooks },
  { version: 13, name: 'trim_builtin_workflows', sql: trimBuiltinWorkflows },
  { version: 14, name: 'uidesigner_visual_qa', sql: uidesignerVisualQa },
  { version: 15, name: 'uidesigner_responsive_preview', sql: uidesignerResponsivePreview },
  { version: 16, name: 'integrations', sql: integrations },
  { version: 17, name: 'retire_coord_workers', sql: retireCoordWorkers },
  { version: 18, name: 'lean_workflows_retire_agents', sql: leanWorkflowsRetireAgents },
  { version: 19, name: 'retire_midnight_and_highlight', sql: retireMidnightAndHighlight },
  { version: 20, name: 'preview_config', sql: previewConfig },
  { version: 21, name: 'parallel_reviewers', sql: parallelModels },
  { version: 22, name: 'subscription_secrets', sql: subscriptionSecrets },
  { version: 23, name: 'trigger_wake_hints', sql: triggerWakeHints },
  { version: 24, name: 'mcp_servers', sql: mcpServers },
  { version: 25, name: 'theme_tints_and_accent', sql: themeTintsAndAccent },
  { version: 26, name: 'host_access_and_onboarding', sql: hostAccessAndOnboarding },
  { version: 27, name: 'token_usage_ledger', sql: tokenUsageLedger },
  { version: 28, name: 'quota_window_units', sql: quotaWindowUnits },
  { version: 29, name: 'subscription_tool_bridge', sql: subscriptionToolBridge },
  { version: 30, name: 'codex_acp_package', sql: codexAcpPackage },
  { version: 31, name: 'mcp_oauth_granted_at', sql: mcpOauthGrantedAt },
  { version: 32, name: 'notify_high_load', sql: notifyHighLoad },
  { version: 33, name: 'project_architecture_enabled', sql: projectArchitectureEnabled },
  { version: 34, name: 'architecture_models', sql: architectureModels },
  { version: 35, name: 'project_icon', sql: projectIcon },
  { version: 36, name: 'governor_max_parallel_slices', sql: governorMaxParallelSlices },
  { version: 37, name: 'revoked_sessions', sql: revokedSessions },
  { version: 38, name: 'architecture_reader_model', sql: architectureReaderModel },
  { version: 39, name: 'inbox_head', sql: inboxHead },
  { version: 40, name: 'priority_inbox', sql: priorityInbox },
  { version: 41, name: 'inbox_head_priority_only', sql: inboxHeadPriorityOnly },
  { version: 42, name: 'workers', sql: workers },
  { version: 43, name: 'retire_inbox_types', sql: retireInboxTypes },
  { version: 44, name: 'worker_paused', sql: workerPaused },
  { version: 45, name: 'flat_usage_costs', sql: flatUsageCosts },
  { version: 46, name: 'worker_labels', sql: workerLabels },
  { version: 47, name: 'worker_ignored_tools', sql: workerIgnoredTools },
  { version: 48, name: 'parallel_models', sql: parallelModelsStep },
  { version: 49, name: 'optional_step_timeout', sql: optionalStepTimeout },
  { version: 50, name: 'merge_check_flag', sql: mergeCheckFlag },
  { version: 51, name: 'drop_delivery_check_steps', sql: dropDeliveryCheckSteps },
  { version: 52, name: 'github_pulls', sql: githubPulls },
  { version: 53, name: 'github_pull_ownership', sql: githubPullOwnership },
  { version: 54, name: 'github_webhooks', sql: githubWebhooks },
  { version: 55, name: 'pending_handoffs', sql: pendingHandoffs },
  { version: 56, name: 'github_pulls_active', sql: githubPullsActive },
  { version: 57, name: 'github_pulls_linked', sql: githubPullsLinked },
  { version: 58, name: 'engineering_standards', sql: engineeringStandards },
  { version: 59, name: 'default_engineering_standards', sql: defaultEngineeringStandards },
  { version: 60, name: 'system_audit', sql: systemAudit },
  { version: 61, name: 'workflow_step_checks', sql: workflowStepChecks },
];
