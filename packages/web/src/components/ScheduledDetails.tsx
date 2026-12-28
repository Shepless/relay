// The built-in schedules on the Triggers page: the daily Architecture Deep audit and the reminders chats scheduled.
import type { RpcInput, RpcOutput } from '@relay-v3/contract';
import { useCallback, useRef, useState } from 'react';
import { navigate, projectHref } from '../layouts/nav';
import { messageOf } from '../transport/error';
import { useTransport } from '../transport/react';
import { DeepAuditPlan, useDeepPlan, type DeepPlanState } from './architecture/DeepAuditPlan';
import { Button } from './relay/Button';
import { Switch } from './relay/Form';
import { EmptyState, FlatGroup, FlatList, FlatListRow, SettingRow } from './relay/Panel';
import { useRemote } from './SettingsPanel';
import { describeCron, utcText } from './trigger-schedule';

type Listed = RpcOutput<'triggers.list'>;
export type AuditSchedule = NonNullable<Listed['architectureSchedule']>;
export type Reminder = Listed['reminders'][number];

export const AUDIT_TITLE = 'Architecture Deep Audit';
export const REMINDERS_TITLE = 'Scheduled tasks & reminders';

/** Which projects the unasked daily audit covers; the engine's limit on automatic audits. */
export const AUTO_AUDIT_COPY = 'Automatic daily Deep audits run on projects up to 8 code groups. Larger projects keep quick re-checks on flagged code, and you run full Deep audits yourself';

/** When the audit runs, in one line. */
export function auditText({ autoRefresh, active }: AuditSchedule): string {
  if (!autoRefresh) return 'Auto-refresh off';
  return active ? 'After merges: a Deep audit at most once a day (up to 8 code groups), plus a quick re-check of flagged code at most every 15 minutes' : 'Waiting for the first review';
}

/** When the code was last reviewed, how deeply, and when that last happened unasked. */
function reviewedText({ lastReviewedAt, lastDepth, lastAutoRefreshAt }: AuditSchedule): string {
  const parts = [lastReviewedAt === null ? 'Not reviewed yet' : `Last reviewed ${utcText(lastReviewedAt)}`];
  if (lastReviewedAt !== null && lastDepth !== null) parts.push(lastDepth === 'deep' ? 'Deep audit' : 'Fast review');
  if (lastAutoRefreshAt !== null) parts.push(`last auto-refresh ${utcText(lastAutoRefreshAt)}`);
  return parts.join(' · ');
}

export function remindersText(reminders: readonly Reminder[]): string {
  const pending = reminders.filter((reminder) => reminder.enabled);
  const next = pending[0]?.dueAt;
  return next == null ? 'Nothing pending' : `${pending.length} pending · next ${utcText(next)}`;
}

/** One action at a time: what is busy, and why the last one failed. */
function useAction() {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const run = (name: string, work: () => Promise<unknown>, failed: string) => {
    setBusy(name);
    setError(null);
    work().then(
      () => setBusy(null),
      (failure: unknown) => {
        setBusy(null);
        setError(`${failed}: ${messageOf(failure)}`);
      },
    );
  };
  return { busy, error, run };
}

const ErrorLine = ({ error }: { readonly error: string | null }) => (error === null ? null : <p role="alert" className="m-0 text-xs text-destructive">{error}</p>);

export function AuditDetail({ projectId, schedule, phone }: { readonly projectId: string; readonly schedule: AuditSchedule; readonly phone: boolean }) {
  const socket = useTransport();
  const { busy, error, run } = useAction();
  // A saved plan is why the last automatic audit did not run.
  const readMap = () => socket.call('architecture.get', {}, projectId);
  const map = useRemote(readMap);
  const act = useCallback((payload: RpcInput<'architecture.act'>) => socket.call('architecture.act', payload, projectId), [socket, projectId]);
  const refused = useRef<(plan: DeepPlanState) => void>(() => undefined);
  const startDeep = (planId: string) => run('deep', async () => {
    // The engine answers with a plan only when it refused to start, such as one that changed since it was shown.
    const { deepPlan } = await act({ op: 'analyze', depth: 'deep', planId });
    if (deepPlan) refused.current({ status: 'shown', plan: deepPlan });
    else void map.run(readMap, 'Could not read');
  }, 'Deep audit failed');
  const startRef = useRef(startDeep);
  startRef.current = startDeep;
  const start = useCallback((planId: string) => startRef.current(planId), []);
  const { plan, setPlan, request, close } = useDeepPlan(act, start);
  refused.current = setPlan;
  const confirm = (planId: string) => {
    close();
    start(planId);
  };
  const skipReason = map.value?.deepPlan?.reason;
  return (
    <div className="flex flex-col gap-3 px-4 py-3 tabular-nums md:px-0">
      <SettingRow
        label="Auto-refresh after merges"
        description={schedule.active ? AUTO_AUDIT_COPY : `${auditText(schedule)}. ${AUTO_AUDIT_COPY}`}
        control={(
          <Switch
            touch={phone}
            aria-label="Auto-refresh after merges"
            checked={schedule.autoRefresh}
            disabled={busy === 'toggle'}
            onCheckedChange={(enabled) => run('toggle', () => socket.call('architecture.act', { op: 'setAutoRefresh', enabled }, projectId), 'Not changed')}
          />
        )}
      />
      <p className="m-0 text-xs text-muted-foreground">{reviewedText(schedule)}</p>
      {skipReason != null && <p role="status" className="m-0 text-xs text-foreground wrap-anywhere">{skipReason}</p>}
      <div className="flex flex-wrap gap-2">
        <Button
          variant="primary"
          icon="play"
          size={phone ? 'md' : 'sm'}
          disabled={busy === 'deep' || plan !== null}
          onClick={request}
        >
          {busy === 'deep' ? 'Running…' : 'Run Deep now'}
        </Button>
        <Button variant="outline" icon="network" size={phone ? 'md' : 'sm'} onClick={() => navigate(projectHref(projectId, 'architecture', { mode: 'architecture' }))}>Open Architecture</Button>
      </div>
      <ErrorLine error={error ?? map.error} />
      <DeepAuditPlan state={plan} onStart={confirm} onRetry={request} onClose={close} />
    </div>
  );
}

/** A note as plain words: its Markdown emphasis, code and heading marks dropped. */
const plain = (note: string): string => note.replace(/\*\*|`|^#+\s+/gm, '');

function statusText(reminder: Reminder): string {
  if (reminder.enabled && reminder.dueAt !== null) {
    return `${reminder.cron === null ? 'Once' : describeCron(reminder.cron)} · next ${utcText(reminder.dueAt)}`;
  }
  return reminder.lastFiredAt === null ? 'Not sent: its chat had ended' : `Sent ${utcText(reminder.lastFiredAt)}`;
}

export function RemindersDetail({ projectId, reminders, phone }: { readonly projectId: string; readonly reminders: readonly Reminder[]; readonly phone: boolean }) {
  const socket = useTransport();
  const { busy, error, run } = useAction();
  if (reminders.length === 0) {
    return <EmptyState size="panel" icon="clock" title="Nothing scheduled" description="Ask Lead to report back on something at a time, and it is listed here." />;
  }
  const upcoming = reminders.filter((reminder) => reminder.enabled);
  const sent = reminders.filter((reminder) => !reminder.enabled);
  const rows = (label: string, listed: readonly Reminder[]) => (
    <FlatList aria-label={label}>
      {listed.map((reminder) => (
        <FlatListRow key={reminder.reminderId}>
          <div className="flex min-w-0 flex-col gap-2 px-4 py-2 md:flex-row md:items-center">
            <div className="flex min-w-0 flex-1 flex-col tabular-nums">
              <span className={reminder.enabled ? 'line-clamp-2 text-sm wrap-anywhere' : 'line-clamp-2 text-sm text-muted-foreground wrap-anywhere'}>{plain(reminder.note)}</span>
              <span className="truncate text-xs text-muted-foreground">{reminder.sessionTitle || 'Untitled chat'}</span>
              <span className="text-xs text-muted-foreground">{statusText(reminder)}</span>
            </div>
            <div className="flex shrink-0 gap-2">
              <Button variant="ghost" size={phone ? 'md' : 'sm'} icon="message-square" onClick={() => navigate(projectHref(projectId, 'lead', { chat: reminder.sessionId }))}>Open chat</Button>
              <Button
                variant={reminder.enabled ? 'outline' : 'ghost'}
                size={phone ? 'md' : 'sm'}
                disabled={busy === reminder.reminderId}
                onClick={() => run(reminder.reminderId, () => socket.call('triggers.cancelReminder', { reminderId: reminder.reminderId }, projectId), reminder.enabled ? 'Not cancelled' : 'Not dismissed')}
              >
                {reminder.enabled ? 'Cancel' : 'Dismiss'}
              </Button>
            </div>
          </div>
        </FlatListRow>
      ))}
    </FlatList>
  );
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <ErrorLine error={error} />
      {upcoming.length > 0 && <FlatGroup label="Upcoming" count={upcoming.length}>{rows('Upcoming', upcoming)}</FlatGroup>}
      {sent.length > 0 && (
        <FlatGroup
          label="Recently sent"
          actions={(
            <Button variant="ghost" size="sm" disabled={busy === 'clear'} onClick={() => run('clear', () => socket.call('triggers.clearSentReminders', {}, projectId), 'Not cleared')}>
              Clear sent
            </Button>
          )}
        >
          {rows('Recently sent', sent)}
        </FlatGroup>
      )}
    </div>
  );
}
