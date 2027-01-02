import { LIFECYCLE_STATES } from '@relay-v3/contract';

export { openConnection, openDatabase } from './core/connection';
export { migrate, type SqlConnection } from './migrations/runner';
export { GLOBAL_MIGRATIONS } from './migrations/global';
export { PROJECT_MIGRATIONS } from './migrations/project';
export { EngineeringStandardsStore } from './engineering';
export { OwnersStore } from './project/owners';
export { GlobalStore, openGlobalStore } from './global/store';
export { snoozeTimer } from './snooze-timer';
export { findListedPath } from './listed-path';
export { createMacMemorySampler, type MemorySampler } from './host-memory';
export type { HostAccess, HostAccessPatch } from './global/host-access';
export { openProjectDatabase } from './project/database';
export { DomainEventsStore } from './project/domain-events';
export { readProjectChecks, writeProjectChecks } from './project/checks';
export { readLegacyRelay } from './project/legacy-relay';
export { createLocalItem, editLocalItem, listOpenLocalItems, readLocalItem, type LocalItem } from './project/local-items';
export { insertWorkLink, linkedKeyColumn, linkedKeyOf, linkForOwner, linkForRequest, moveLinkToPlan, type WorkItemKey, type WorkLink, type WorkLinkOwner } from './project/work-links';
export { discardWorktreeSession, isWorktreeSessionDiscarded, pairedSessionSql, pairingLockedNowSql, pairingLockedSql, registerWorktreeSession } from './project/worktree-sessions';
export { readOnboarding, readsLegacyRelay, writeOnboarding, writeProjectSetup, type ProjectSetup } from './project/onboarding';
export { convertLegacyRecipe } from './project/legacy-recipe';
export { markLegacySetupImported, readLegacySetupState, readSetup, writeSetup } from './project/setup';
export { EfficiencyStore, type HealthRun } from './project/efficiency';
export { ExternalLinksStore, type ExternalLink, type NewExternalLink } from './project/external-links';
export { readFailureVerdictStats, readModelCacheStats, readSpendBreakdown, readTimeSplit } from './project/efficiency-breakdown';
export { costSourceOf, readReleaseRollups, readReleaseSlices } from './project/efficiency-releases';
export { readSliceWaterfall } from './project/efficiency-waterfall';
export { kindOfStored, readEffectiveAttachments } from './roadmap/attachments';
export { OPEN_RELEASE, RevisionConflict, RoadmapStore, writeLanded, type LandedRange, type NewMilestone } from './roadmap/store';
export { BlobStore, CHECK_LOGS_KEPT } from './blobs/store';
export { backfillQuestionSummaries, backfillToolCallSummaries, ItemPayloads, QUESTION_CARDS, toolCallOutput } from './blobs/payloads';
export { backfillBlobSearch, searchChatItems, upsertItemSearch } from './blobs/search';
export { sweepOrphanBlobs } from './blobs/sweep';
export { pruneWorkerItems } from './blobs/retention';
export { migrateV2ToV3 } from './migrator';
export { importV2Setup } from './migrator/import-setup';

/** A `CHECK` clause that keeps a column to the lifecycle states the contract names. */
export function lifecycleCheck(column: string): string {
  return `CHECK (${column} IN (${LIFECYCLE_STATES.map((state) => `'${state}'`).join(', ')}))`;
}
