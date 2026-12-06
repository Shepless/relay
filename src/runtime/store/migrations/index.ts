import type { Migration } from '../migrations';
import { BUILD_CHATS_DONE_MIGRATIONS } from './buildChatsDone';
import { CACHE_WRITE_MIGRATIONS } from './cacheWrite';
import { CHAT_FACTS_MIGRATIONS } from './chatFacts';
import { LOOKUP_INDEX_MIGRATIONS } from './lookupIndexes';
import { SLICE_SUMMARY_MIGRATIONS } from './sliceSummary';
import { TRACE_MIGRATIONS } from './trace';
import { UPKEEP_CHATS_DONE_MIGRATIONS } from './upkeepChatsDone';

/** Every migration after the ones `migrations.ts` lists itself: a new one is added here, so that file is not edited again. */
export const LATER_MIGRATIONS: readonly Migration[] = [...CACHE_WRITE_MIGRATIONS, ...TRACE_MIGRATIONS, ...BUILD_CHATS_DONE_MIGRATIONS, ...SLICE_SUMMARY_MIGRATIONS, ...LOOKUP_INDEX_MIGRATIONS, ...UPKEEP_CHATS_DONE_MIGRATIONS, ...CHAT_FACTS_MIGRATIONS];
