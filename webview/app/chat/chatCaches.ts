import type { Bridge } from '../bridge';
import type { Team } from '../../../src/shared/contracts/team';
import type { Helping } from './model';
import type { Kept } from './transcript';

const MAX_CACHED_CHATS = 8;
const MAX_CACHED_DRAFTS = 64;

interface BridgeChatCache {
  epoch: number;
  transcripts: Map<string, Kept>;
  helps: Map<string, Helping>;
  scrolls: Map<string, { top: number; stick: boolean }>;
  drafts: Map<string, string>;
  icons?: Map<string, string>;
  team?: Team;
  offTopics?: () => void;
}

const chatCaches = new WeakMap<Bridge, BridgeChatCache>();
export function chatCacheOf(bridge: Bridge): BridgeChatCache {
  const epoch = bridge.resetEpoch ?? 0;
  let cache = chatCaches.get(bridge);
  if (!cache || cache.epoch !== epoch) {
    cache?.offTopics?.();
    const next: BridgeChatCache = { epoch, transcripts: new Map(), helps: new Map(), scrolls: new Map(), drafts: new Map() };
    next.offTopics = bridge.on?.(['team', 'subs'], () => {
      next.team = undefined;
      next.icons = undefined;
    });
    cache = next;
    chatCaches.set(bridge, cache);
  }
  return cache;
}
export function touchLru<V>(map: Map<string, V>, key: string, value: V, limit = MAX_CACHED_CHATS): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) {
      map.delete(oldest);
    }
  }
}
export function touchDraft(bridge: Bridge, sessionId: string, text: string): void {
  touchLru(chatCacheOf(bridge).drafts, sessionId, text, MAX_CACHED_DRAFTS);
}
