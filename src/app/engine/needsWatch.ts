import { askKey, needsOf, projectNeedsSummary, slicePhase, type Need, type NeedKind, type SlicePhase } from '../../shared/needs';
import type { Work } from '../../shared/contracts/dashboard';
import type { Plan } from '../../shared/contracts/plan';
import type { NeedsView } from '../../plan/needsView';
import type { ProductView } from '../../shared/contracts/product';
import { shouldNotify, type NotificationEvent, type NotificationEventPrefs } from '../../shared/notifications';
import type { ViewHub } from '../../runtime/views/ViewHub';

export type NoticeOpen =
  | { kind: 'chat'; sessionId: string }
  | { kind: 'slice'; specPath: string }
  | { kind: 'milestone'; milestoneId: string }
  | { kind: 'preview' }
  | { kind: 'home' };

/** A notification: what it says, which curated event category it belongs to, and what clicking it opens. */
export interface Notice {
  title: string;
  body: string;
  event: NotificationEvent;
  open: NoticeOpen;
  /** The need it is about: when that need goes, the notification is withdrawn (`withdraw`). */
  key?: string;
}

/** Returns whether an engine-emitted `Notice` is allowed by the user's current notification preferences. */
export function shouldNotifyNotice(
  prefs: { notify: boolean; notifyEvents?: Partial<NotificationEventPrefs> | null },
  notice: Pick<Notice, 'event'>,
): boolean {
  return shouldNotify(prefs.notify, prefs.notifyEvents, notice.event);
}

/** The kinds of need a notification is shown for (owner, 2026-11-26; as they are since 2026-11-29): a question, a decision, something agents couldn't settle, a usage limit that has stopped work, a milestone ready to release. */
const NOTIFIED = new Set<Need['why']>(['answer', 'decision', 'failed', 'settle', 'limit', 'release']);

/** What a notification says about a need, or nothing when it is not one that notifies. */
export function noticeOf(need: Need, plan: Plan | undefined, project: string): Notice | undefined {
  if (!NOTIFIED.has(need.why)) {
    return undefined;
  }
  const slice = need.specPath ? plan?.milestones.flatMap((milestone) => milestone.slices).find((one) => one.specPath === need.specPath) : undefined;
  const title = `Relay · ${project}`;
  if (need.ask && (need.why === 'answer' || need.why === 'decision')) {
    // (several questions at once are one thing to answer: said as how many)
    const said = need.deck ? `${need.deck.length} questions` : need.ask.text.split('\n')[0].slice(0, 160);
    return {
      title,
      body: need.deck ? `${need.ask.agent} asks ${said}` : `${need.ask.agent} ${need.why === 'answer' ? 'asks' : 'needs a decision'}: ${said}`,
      event: 'questions',
      open: slice ? { kind: 'slice', specPath: slice.specPath } : { kind: 'chat', sessionId: need.ask.chatId },
    };
  }
  if (need.why === 'release') {
    const milestone = plan?.milestones.find((one) => one.id === need.milestoneId);
    if (!milestone) {
      return undefined;
    }
    const failed = milestone.release?.state === 'failed';
    return {
      title,
      body: failed ? `The release of ${milestone.title} failed` : `${milestone.title} is ready to release`,
      event: failed ? 'failures' : 'releaseReady',
      open: { kind: 'home' },
    };
  }
  if (need.limit) {
    return {
      title,
      body: `${need.limit.tool} is out of usage: ${need.limit.agents.join(' and ')} stopped part-way.`,
      event: 'usageLimit',
      open: { kind: 'home' },
    };
  }
  if (need.why === 'settle' && slice) {
    return { title, body: `Couldn't settle: ${slice.title}`, event: 'failures', open: { kind: 'slice', specPath: slice.specPath } };
  }
  if (need.why === 'failed') {
    return slice
      ? { title, body: `Agents couldn't finish: ${slice.title}`, event: 'failures', open: { kind: 'slice', specPath: slice.specPath } }
      : need.ask
        ? { title, body: `${need.ask.agent} couldn't finish: ${need.ask.text.split('\n')[0].slice(0, 160)}`, event: 'failures', open: { kind: 'chat', sessionId: need.ask.chatId } }
        : undefined;
  }
  return undefined;
}

/**
 * What needs the owner, for the menu bar and notifications (docs/plans/relay-app.md, A.10): the one list Home draws
 * (`needsOf`), read from the hub's small `needs` view (src/plan/needsView.ts), never the Roadmap or Dashboard a window shows. `count` is told each time the number changes; `notify`
 * once for each need or transition that is new since the last look, never for what was already present when Relay started.
 */
export function watchNeeds(
  views: ViewHub,
  project: string,
  out: {
    count(n: number, kinds: Record<NeedKind, number>): void;
    notify(notice: Notice): void;
    /** Needs that have gone since the last look, by key. */
    withdraw?(keys: string[]): void;
    /** Probes live product standing only while Relay's own run is actually running (`state === 'running'`). */
    probeProduct?(): Promise<unknown> | unknown;
    productProbeMs?: number;
  },
): () => void {
  let seen: Set<string> | undefined;
  let milestoneReleaseStates: Map<string, string | undefined> | undefined;
  let slicePhases: Map<string, SlicePhase> | undefined;
  let leadWorks: Map<string, { stage: Work['stage']; updatedAt: number }> | undefined;
  const seenCompletedTurnIds = new Set<string>();
  let startupRecentFloor: number | undefined;

  let productInitialized = false;
  const seenRunFailureKeys = new Set<string>();
  let maxGoneAt = 0;
  const seenRefreshFailureBeganAts = new Set<number>();
  let productProbeTimer: ReturnType<typeof setInterval> | undefined;
  let told = '';

  const look = () => {
    const view = views.current('needs') as NeedsView | undefined;
    if (!view) {
      return;
    }
    const { plan, dashboard } = view;
    const needs = needsOf(plan, dashboard);
    // What the agent in charge itself asks in the project's chat is answered there: one more in the count (as on the
    // rail's Project), classified via chatNeedKind (red when failed/cut off, amber for a question), and notified on
    const { count, kinds, asks } = projectNeedsSummary(plan, dashboard);
    // (told whenever how many, or of which kinds, changes)
    const now = JSON.stringify(kinds);
    if (now !== told) {
      told = now;
      out.count(count, kinds);
    }
    const first = !seen;
    const before = seen ?? new Set<string>();
    seen = new Set([...needs.map((need) => need.key), ...asks.map(askKey)]);

    const nextReleases = new Map<string, string | undefined>();
    const nextSlices = new Map<string, SlicePhase>();
    for (const milestone of plan.milestones) {
      const releaseState = milestone.release?.state;
      nextReleases.set(milestone.id, releaseState);
      if (!first && releaseState === 'released' && milestoneReleaseStates?.get(milestone.id) !== 'released') {
        const version = milestone.release?.version ? ` (${milestone.release.version})` : '';
        out.notify({
          title: `Relay · ${project}`,
          body: `${milestone.title}${version} was released`,
          event: 'milestoneReleased',
          open: { kind: 'milestone', milestoneId: milestone.id },
          key: `released:${milestone.id}`,
        });
      }
      for (const slice of milestone.slices) {
        const phase = slicePhase(slice);
        nextSlices.set(slice.specPath, phase);
        const prevPhase = slicePhases?.get(slice.specPath);
        if (!first && prevPhase !== undefined && prevPhase !== 'done' && phase === 'done') {
          out.notify({
            title: `Relay · ${project}`,
            body: `Slice completed: ${slice.title}`,
            event: 'sliceCompleted',
            open: { kind: 'slice', specPath: slice.specPath },
            key: `done:${slice.specPath}`,
          });
        }
      }
    }
    milestoneReleaseStates = nextReleases;
    slicePhases = nextSlices;

    const projectChatIds = new Set(dashboard.projectChats ?? []);
    const openAskSessions = new Set((dashboard.needsYou ?? []).map((need) => need.sessionId));
    if (first && (dashboard.recent ?? []).length >= 12) {
      startupRecentFloor = Math.min(...(dashboard.recent ?? []).map((work) => work.updatedAt));
    }
    const nextLeadWorks = new Map<string, { stage: Work['stage']; updatedAt: number }>();
    for (const work of [...(dashboard.now ?? []), ...(dashboard.yourTurn ?? []), ...(dashboard.recent ?? [])]) {
      if (!projectChatIds.has(work.sessionId)) {
        continue;
      }
      nextLeadWorks.set(work.sessionId, { stage: work.stage, updatedAt: work.updatedAt });
      if (first) {
        if (typeof work.lastCompletedTurnId === 'string') {
          seenCompletedTurnIds.add(work.lastCompletedTurnId);
        }
        continue;
      }
      const prevLead = leadWorks?.get(work.sessionId);
      const isCleanReply =
        work.stage === 'your_turn' &&
        !work.asks &&
        !openAskSessions.has(work.sessionId) &&
        work.root.state === 'idle' &&
        work.root.activity === 'Finished its reply';
      if (typeof work.lastCompletedTurnId === 'string') {
        const isNewTurn = !seenCompletedTurnIds.has(work.lastCompletedTurnId);
        seenCompletedTurnIds.add(work.lastCompletedTurnId);
        const notHistoricalReentry =
          prevLead !== undefined || startupRecentFloor === undefined || work.updatedAt > startupRecentFloor;
        if (isCleanReply && isNewTurn && notHistoricalReentry) {
          const body = work.why?.trim() ? work.why.trim() : `${work.root.agent || 'Lead'} finished replying.`;
          out.notify({
            title: `Relay · ${project}`,
            body,
            event: 'leadReplied',
            open: { kind: 'home' },
            key: `lead:${work.sessionId}:${work.lastCompletedTurnId}`,
          });
        }
      } else if (work.lastCompletedTurnId === undefined && isCleanReply && prevLead?.stage === 'working') {
        const body = work.why?.trim() ? work.why.trim() : `${work.root.agent || 'Lead'} finished replying.`;
        out.notify({
          title: `Relay · ${project}`,
          body,
          event: 'leadReplied',
          open: { kind: 'home' },
          key: `lead:${work.sessionId}:${work.endedAt ?? work.updatedAt}`,
        });
      }
    }
    leadWorks = nextLeadWorks;

    if (first) {
      return;
    }
    const gone = [...before].filter((key) => !seen?.has(key));
    if (gone.length) {
      out.withdraw?.(gone);
    }
    for (const ask of asks.filter((one) => !before.has(askKey(one)) && (one.kind === 'answer' || one.kind === 'decision' || one.kind === 'failed'))) {
      const body =
        ask.kind === 'failed'
          ? `${ask.agent} couldn't finish: ${ask.text.split('\n')[0].slice(0, 160)}`
          : `${ask.agent} ${ask.kind === 'answer' ? 'asks' : 'needs a decision'}: ${ask.text.split('\n')[0].slice(0, 160)}`;
      out.notify({
        title: `Relay · ${project}`,
        body,
        event: ask.kind === 'failed' ? 'failures' : 'questions',
        open: { kind: 'home' },
        key: askKey(ask),
      });
    }
    for (const need of needs.filter((one) => !before.has(one.key))) {
      const notice = noticeOf(need, plan, project);
      if (notice) {
        out.notify({ ...notice, key: need.key });
      }
    }
  };

  const failureKeyOf = (run: NonNullable<ProductView['run']>): string =>
    `${run.start?.beganAt ?? run.startedAt ?? 0}:${run.start?.failure?.at ?? run.reason ?? ''}`;

  const productViewName = views.names().includes('productState') ? 'productState' : 'product';

  const lookProduct = () => {
    const product = views.current(productViewName) as ProductView | undefined;
    if (!product) {
      return;
    }
    const runningOwn = product.run?.state === 'running' && product.run?.outside !== true;
    if (runningOwn && out.probeProduct && !productProbeTimer) {
      productProbeTimer = setInterval(() => {
        void out.probeProduct?.();
      }, out.productProbeMs ?? 10_000);
      productProbeTimer.unref?.();
    } else if (!runningOwn && productProbeTimer) {
      clearInterval(productProbeTimer);
      productProbeTimer = undefined;
    }

    if (!productInitialized) {
      productInitialized = true;
      if (product.run && product.run.outside !== true) {
        if (product.run.state === 'failed') {
          seenRunFailureKeys.add(failureKeyOf(product.run));
        }
        if (typeof product.run.goneAt === 'number' && product.run.goneAt > maxGoneAt) {
          maxGoneAt = product.run.goneAt;
        }
      }
      if (product.refresh?.state === 'failed') {
        seenRefreshFailureBeganAts.add(product.refresh.beganAt);
      }
      return;
    }

    if (product.run && product.run.outside !== true) {
      if (product.run.state === 'failed') {
        const key = failureKeyOf(product.run);
        if (!seenRunFailureKeys.has(key)) {
          seenRunFailureKeys.add(key);
          const reason = product.run.start?.failure?.what || product.run.reason;
          out.notify({
            title: `Relay · ${project}`,
            body: reason ? `App preview failed: ${reason}` : 'App preview failed to start.',
            event: 'previewFailed',
            open: { kind: 'preview' },
            key: `preview:failed:${key}`,
          });
        }
      }
      if (typeof product.run.goneAt === 'number' && product.run.goneAt > maxGoneAt) {
        maxGoneAt = product.run.goneAt;
        out.notify({
          title: `Relay · ${project}`,
          body: 'App preview stopped unexpectedly.',
          event: 'previewFailed',
          open: { kind: 'preview' },
          key: `preview:gone:${product.run.goneAt}`,
        });
      }
    }
    if (product.refresh?.state === 'failed' && !seenRefreshFailureBeganAts.has(product.refresh.beganAt)) {
      seenRefreshFailureBeganAts.add(product.refresh.beganAt);
      const what = product.refresh.failure?.what;
      out.notify({
        title: `Relay · ${project}`,
        body: what ? `App preview refresh failed: ${what}` : 'App preview refresh failed.',
        event: 'previewFailed',
        open: { kind: 'preview' },
        key: `preview:refresh:${product.refresh.beganAt}`,
      });
    }
  };

  const stops = [views.watch('needs', look), views.watch(productViewName, lookProduct)];
  return () => {
    if (productProbeTimer) {
      clearInterval(productProbeTimer);
      productProbeTimer = undefined;
    }
    stops.forEach((stop) => stop());
  };
}
