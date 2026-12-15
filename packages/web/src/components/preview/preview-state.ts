import type { RpcInput } from '@relay-v3/contract';
import type { ViewValue } from '../../transport/ws';
import type { StatusTone } from '../relay/Status';
import { httpUrl } from './EmbedCanvas';

export type Control = RpcInput<'preview.control'>;
export type RunState = ViewValue<'preview'>['state'];
export type Status = ViewValue<'preview'>;

/** How each run state reads: one word in the tone every screen gives that state. */
export const RUN_STATE: Readonly<Record<RunState, { readonly word: string; readonly tone: StatusTone }>> = {
  stopped: { word: 'Stopped', tone: 'planned' },
  starting: { word: 'Starting', tone: 'building' },
  running: { word: 'Running', tone: 'completed' },
  failed: { word: 'Failed', tone: 'failed' },
};

/** A preview that is up or coming up: a new target restarts it, and it can be stopped. */
export const isLive = (state: RunState): boolean => state === 'running' || state === 'starting';

/** A project with no saved preview yet: nothing to start, so the page onboards instead. */
export const isFirstRun = (status: Status): boolean => status.config === null && status.state === 'stopped';

/** The host Preview Browser's state, or null when the preview has none to offer (not a web preview, or a host that cannot run one), so callers render nothing. */
export const browserStateOf = (status: Status): 'closed' | 'launching' | 'open' | null => {
  const state = status.surface === 'web' ? status.browser?.state : undefined;
  return state === undefined || state === 'unavailable' ? null : state;
};

/** An address the owner can open: an http(s) URL, or the same-origin `/preview/<id>/` path Relay serves without a preview domain. */
export const openableUrl = (url: string | null): string | null => (url !== null && url.startsWith('/') && !url.startsWith('//') ? url : httpUrl(url));
