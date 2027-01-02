import type { Migration } from '../runner';
import initial from './001_initial';
import workflowRuntime from './002_workflow_runtime';
import turnsActiveIndex from './003_turns_active_index';
import leadChatFeatures from './004_lead_chat_features';
import projectSettingsAndReleases from './005_project_settings_and_releases';
import normalizeDecisionIds from './006_normalize_decision_ids';
import unifiedHold from './007_unified_hold';
import deliveryHardening from './008_delivery_hardening';
import agentMailBlob from './009_agent_mail_blob';
import toolCallSummariesBackfilled from './010_tool_call_summaries_backfilled';
import sliceQueuedBy from './011_slice_queued_by';
import checkRulings from './012_check_rulings';
import hotQueryIndexes from './013_hot_query_indexes';
import reconcileReleases from './014_reconcile_releases';
import governorAndEfficiency from './015_governor_and_efficiency';
import archiveMilestonesAndChats from './016_archive_milestones_and_chats';
import efficiencyTelemetry from './017_efficiency_telemetry';
import openQuestionsIndex from './018_open_questions_index';
import workflowTriggers from './019_workflow_triggers';
import triggerOutputsAndNames from './020_trigger_outputs_and_names';
import rebaseRepairs from './021_rebase_repairs';
import recordAttachments from './022_record_attachments';
import projectIntegrations from './023_project_integrations';
import playbookRecentIndex from './024_playbook_recent_index';
import unifiedFilesAndRetention from './025_unified_files_and_retention';
import pipelineRepairLanes from './026_pipeline_repair_lanes';
import decoupledReleasesAndDelivery from './027_decoupled_releases_and_delivery';
import dispatchHandoffBlob from './028_dispatch_handoff_blob';
import projectChecks from './029_project_checks';
import qaJpgAttachments from './030_qa_jpg_attachments';
import chatReminders from './031_chat_reminders';
import projectArchitecture from './032_project_architecture';
import architectureOptIn from './033_architecture_opt_in';
import architectureSnapshotIndex from './034_architecture_snapshot_index';
import architectureAutoRefresh from './035_architecture_auto_refresh';
import projectOnboarding from './036_project_onboarding_and_legacy_relay';
import architectureCheckpointHash from './037_architecture_checkpoint_hash';
import architectureAuditSlots from './038_architecture_audit_slots';
import leadHandover from './039_lead_handover';
import nullableSliceMilestone from './040_nullable_slice_milestone';
import prPushedSha from './041_pr_pushed_sha';
import inboxState from './042_inbox_state';
import trainHead from './043_train_head';
import inboxSetAside from './044_inbox_set_aside';
import consentBlobs from './045_consent_blobs';
import priorityInbox from './046_priority_inbox';
import inboxComparisons from './047_inbox_comparisons';
import remoteWork from './048_remote_work';
import autoPush from './049_auto_push';
import flatTurnCosts from './050_flat_turn_costs';
import worktreeSessions from './051_worktree_sessions';
import pairingHandedOff from './052_pairing_handed_off';
import archiveSlices from './053_archive_slices';
import renameParallelModels from './054_rename_parallel_models';
import work from './055_work';
import architectureSchedule from './056_architecture_schedule';
import checkAtMergeInFlight from './057_check_at_merge_in_flight';
import externalLinks from './058_external_links';
import projectSetup from './059_project_setup';
import dropSetupPending from './060_drop_setup_pending';
import domainEvents from './061_domain_events';
import primaryLead from './062_primary_lead';
import deliveryOccurrences from './063_delivery_occurrences';
import workBinding from './064_work_binding';
import engineeringGuardrails from './065_engineering_guardrails';
import retireProse from './066_retire_prose';
import systemAudit from './067_system_audit';
import prototypeLeadLock from './068_prototype_lead_lock';
import architectureV2 from './069_architecture_v2';
import namedProjectChecks from './070_named_project_checks';

/** The numbered migrations of `project.db`, in order. A schema change adds the next file and one line here. */
export const PROJECT_MIGRATIONS: readonly Migration[] = [
  { version: 1, name: 'initial', sql: initial },
  { version: 2, name: 'workflow_runtime', sql: workflowRuntime },
  { version: 3, name: 'turns_active_index', sql: turnsActiveIndex },
  { version: 4, name: 'lead_chat_features', sql: leadChatFeatures },
  { version: 5, name: 'project_settings_and_releases', sql: projectSettingsAndReleases },
  { version: 6, name: 'normalize_decision_ids', sql: normalizeDecisionIds },
  { version: 7, name: 'unified_hold', sql: unifiedHold },
  { version: 8, name: 'delivery_hardening', sql: deliveryHardening },
  { version: 9, name: 'agent_mail_blob', sql: agentMailBlob },
  { version: 10, name: 'tool_call_summaries_backfilled', sql: toolCallSummariesBackfilled },
  { version: 11, name: 'slice_queued_by', sql: sliceQueuedBy },
  { version: 12, name: 'check_rulings', sql: checkRulings },
  { version: 13, name: 'hot_query_indexes', sql: hotQueryIndexes },
  { version: 14, name: 'reconcile_releases', sql: reconcileReleases },
  { version: 15, name: 'governor_and_efficiency', sql: governorAndEfficiency },
  { version: 16, name: 'archive_milestones_and_chats', sql: archiveMilestonesAndChats },
  { version: 17, name: 'efficiency_telemetry', sql: efficiencyTelemetry },
  { version: 18, name: 'open_questions_index', sql: openQuestionsIndex },
  { version: 19, name: 'workflow_triggers', sql: workflowTriggers },
  { version: 20, name: 'trigger_outputs_and_names', sql: triggerOutputsAndNames },
  { version: 21, name: 'rebase_repairs', sql: rebaseRepairs },
  { version: 22, name: 'record_attachments', sql: recordAttachments },
  { version: 23, name: 'project_integrations', sql: projectIntegrations },
  { version: 24, name: 'playbook_recent_index', sql: playbookRecentIndex },
  { version: 25, name: 'unified_files_and_retention', sql: unifiedFilesAndRetention },
  { version: 26, name: 'pipeline_repair_lanes', sql: pipelineRepairLanes },
  { version: 27, name: 'decoupled_releases_and_delivery', sql: decoupledReleasesAndDelivery, disableForeignKeys: true },
  { version: 28, name: 'dispatch_handoff_blob', sql: dispatchHandoffBlob },
  { version: 29, name: 'project_checks', sql: projectChecks },
  { version: 30, name: 'qa_jpg_attachments', sql: qaJpgAttachments },
  { version: 31, name: 'chat_reminders', sql: chatReminders },
  { version: 32, name: 'project_architecture', sql: projectArchitecture },
  { version: 33, name: 'architecture_opt_in', sql: architectureOptIn },
  { version: 34, name: 'architecture_snapshot_index', sql: architectureSnapshotIndex },
  { version: 35, name: 'architecture_auto_refresh', sql: architectureAutoRefresh },
  { version: 36, name: 'project_onboarding_and_legacy_relay', sql: projectOnboarding },
  { version: 37, name: 'architecture_checkpoint_hash', sql: architectureCheckpointHash },
  { version: 38, name: 'architecture_audit_slots', sql: architectureAuditSlots },
  { version: 39, name: 'lead_handover', sql: leadHandover },
  { version: 40, name: 'nullable_slice_milestone', sql: nullableSliceMilestone, disableForeignKeys: true },
  { version: 41, name: 'pr_pushed_sha', sql: prPushedSha },
  { version: 42, name: 'inbox_state', sql: inboxState },
  { version: 43, name: 'train_head', sql: trainHead },
  { version: 44, name: 'inbox_set_aside', sql: inboxSetAside },
  { version: 45, name: 'consent_blobs', sql: consentBlobs },
  { version: 46, name: 'priority_inbox', sql: priorityInbox },
  { version: 47, name: 'inbox_comparisons', sql: inboxComparisons },
  { version: 48, name: 'remote_work', sql: remoteWork },
  { version: 49, name: 'auto_push', sql: autoPush },
  { version: 50, name: 'flat_turn_costs', sql: flatTurnCosts },
  { version: 51, name: 'worktree_sessions', sql: worktreeSessions },
  { version: 52, name: 'pairing_handed_off', sql: pairingHandedOff },
  { version: 53, name: 'archive_slices', sql: archiveSlices },
  { version: 54, name: 'rename_parallel_models', sql: renameParallelModels },
  { version: 55, name: 'work', sql: work },
  { version: 56, name: 'architecture_schedule', sql: architectureSchedule },
  { version: 57, name: 'check_at_merge_in_flight', sql: checkAtMergeInFlight },
  { version: 58, name: 'external_links', sql: externalLinks },
  { version: 59, name: 'project_setup', sql: projectSetup },
  { version: 60, name: 'drop_setup_pending', sql: dropSetupPending },
  { version: 61, name: 'domain_events', sql: domainEvents },
  { version: 62, name: 'primary_lead', sql: primaryLead },
  { version: 63, name: 'delivery_occurrences', sql: deliveryOccurrences },
  { version: 64, name: 'work_binding', sql: workBinding },
  { version: 65, name: 'engineering_guardrails', sql: engineeringGuardrails },
  { version: 66, name: 'retire_prose', sql: retireProse },
  { version: 67, name: 'system_audit', sql: systemAudit },
  { version: 68, name: 'prototype_lead_lock', sql: prototypeLeadLock },
  { version: 69, name: 'architecture_v2', sql: architectureV2 },
  { version: 70, name: 'named_project_checks', sql: namedProjectChecks },
];
