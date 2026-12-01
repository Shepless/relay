import { askKey, needsOf, projectNeedsSummary, type Need, type NeedKind } from '../../shared/needs';
import type { Dashboard } from '../../shared/contracts/dashboard';
import type { Plan } from '../../shared/contracts/plan';
import type { ViewHub } from '../../runtime/views/ViewHub';

/** A notification: what it says, and what clicking it opens. */
export interface Notice {
  title: string;
  body: string;
  open: { kind: 'chat'; sessionId: string } | { kind: 'slice'; specPath: string } | { kind: 'home' };
  /** The need it is about: when that need goes, the notification is withdrawn (`withdraw`). */
  key?: string;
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
    return { title, body: need.deck ? `${need.ask.agent} asks ${said}` : `${need.ask.agent} ${need.why === 'answer' ? 'asks' : 'needs a decision'}: ${said}`, open: slice ? { kind: 'slice', specPath: slice.specPath } : { kind: 'chat', sessionId: need.ask.chatId } };
  }
  if (need.why === 'release') {
    const milestone = plan?.milestones.find((one) => one.id === need.milestoneId);
    return milestone ? { title, body: milestone.release?.state === 'failed' ? `The release of ${milestone.title} failed` : `${milestone.title} is ready to release`, open: { kind: 'home' } } : undefined;
  }
  if (need.limit) {
    return { title, body: `${need.limit.tool} is out of usage: ${need.limit.agents.join(' and ')} stopped part-way.`, open: { kind: 'home' } };
  }
  if (need.why === 'settle' && slice) {
    return { title, body: `Couldn't settle: ${slice.title}`, open: { kind: 'slice', specPath: slice.specPath } };
  }
  if (need.why === 'failed') {
    return slice ? { title, body: `Agents couldn't finish: ${slice.title}`, open: { kind: 'slice', specPath: slice.specPath } } : need.ask ? { title, body: `${need.ask.agent} couldn't finish: ${need.ask.text.split('\n')[0].slice(0, 160)}`, open: { kind: 'chat', sessionId: need.ask.chatId } } : undefined;
  }
  return undefined;
}

/**
 * What needs the owner, for the menu bar and notifications (docs/plans/relay-app.md, A.10): the one list Home draws
 * (`needsOf`), read from the views the engine keeps current. `count` is told each time the number changes; `notify`
 * once for each need that is new since the last look, never for what was already waiting when Relay started.
 */
export function watchNeeds(views: ViewHub, project: string, out: { count(n: number, kinds: Record<NeedKind, number>): void; notify(notice: Notice): void; /** Needs that have gone since the last look, by key. */ withdraw?(keys: string[]): void }): () => void {
  let seen: Set<string> | undefined;
  let told = '';
  const look = () => {
    const plan = views.current('plan') as Plan | undefined;
    const dashboard = views.current('dashboard') as Dashboard | undefined;
    if (!plan || !dashboard) {
      return;
    }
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
      out.notify({ title: `Relay · ${project}`, body, open: { kind: 'home' }, key: askKey(ask) });
    }
    for (const need of needs.filter((one) => !before.has(one.key))) {
      const notice = noticeOf(need, plan, project);
      if (notice) {
        out.notify({ ...notice, key: need.key });
      }
    }
  };
  const stops = [views.watch('plan', look), views.watch('dashboard', look)];
  return () => stops.forEach((stop) => stop());
}
