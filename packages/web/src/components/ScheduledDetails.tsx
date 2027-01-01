// The built-in schedules on the Triggers page: System Architecture milestone reviews and chat reminders.
import { OwnerSurface } from './relay/OwnerSurface';
import type { RpcOutput, RenderedSurface } from '@relay-v3/contract';
import { useState } from 'react';
import { navigate, projectHref } from '../layouts/nav';
import { describeSurface } from '../transport/error';
import { useTransport } from '../transport/react';
import { Button } from './relay/Button';
import { Switch } from './relay/Form';
import { EmptyState, FlatGroup, FlatList, FlatListRow, SettingRow } from './relay/Panel';
import { useRemote } from './SettingsPanel';
import { describeCron, utcText } from './trigger-schedule';

type Listed = RpcOutput<'triggers.list'>;
export type AuditSchedule = NonNullable<Listed['architectureSchedule']>;
export type Reminder = Listed['reminders'][number];

export const AUDIT_TITLE = 'System Architecture Review';
export const REMINDERS_TITLE = 'Scheduled tasks & reminders';

/** When the review runs, in one line. */
export const auditText = ({ afterMilestone }: AuditSchedule): string =>
  (afterMilestone ? 'After each milestone completes' : 'Manual only');

export function remindersText(reminders: readonly Reminder[]): string {
  const pending = reminders.filter((reminder) => reminder.enabled);
  const next = pending[0]?.dueAt;
  return next == null ? 'Nothing pending' : `${pending.length} pending · next ${utcText(next)}`;
}

interface ActionFailure { readonly prefix: string; readonly surface: RenderedSurface }

/** One action at a time: what is busy, and why the last one failed. */
function useAction() {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<ActionFailure | null>(null);
  const run = (name: string, work: () => Promise<unknown>, failed: string): Promise<boolean> => {
    setBusy(name);
    setError(null);
    return work().then(
      () => {
        setBusy(null);
        return true;
      },
      (failure: unknown) => {
        setBusy(null);
        setError({ prefix: failed, surface: describeSurface(failure) });
        return false;
      },
    );
  };
  return { busy, error, run };
}

/** The last action's failure, else why the review settings could not be read. */
function ReviewFailure({ error, read }: { readonly error: ActionFailure | null; readonly read: ReturnType<typeof useRemote>['failed'] }) {
  if (error !== null) return <OwnerSurface variant="inline" {...error} />;
  return read && <OwnerSurface variant="inline" {...read} />;
}

export function AuditDetail({ projectId, schedule, phone }: { readonly projectId: string; readonly schedule: AuditSchedule; readonly phone: boolean }) {
  const socket = useTransport();
  const { busy, error, run } = useAction();
  const summary = useRemote(() => socket.call('architecture.get', { op: 'summary' }, projectId));
  const head = summary.value?.head ?? null;

  const toggleMilestone = (afterMilestone: boolean) => {
    if (!head) return;
    void run('schedule', () => socket.call('architecture.act', {
      op: 'configure', expectedRev: head.configRev, enabled: true, afterMilestone,
    }, projectId).then(() => summary.run(() => socket.call('architecture.get', { op: 'summary' }, projectId))), 'Not changed');
  };

  const runNow = () => {
    if (!head) return;
    void run('run', () => socket.call('architecture.act', { op: 'run', expectedRev: head.configRev }, projectId)
      .then(() => summary.run(() => socket.call('architecture.get', { op: 'summary' }, projectId))), 'Review failed');
  };

  return (
    <div className="flex flex-col gap-3 px-4 py-3 tabular-nums md:px-0">
      <SettingRow
        label="Review after milestones"
        description={auditText(schedule)}
        control={(
          <Switch
            aria-label="Review after milestones"
            checked={head?.afterMilestone ?? schedule.afterMilestone}
            disabled={busy === 'schedule' || !head}
            onCheckedChange={toggleMilestone}
          />
        )}
      />
      {schedule.upgradeNotice != null && (
        <p role="status" className="m-0 text-xs text-muted-foreground wrap-anywhere">{schedule.upgradeNotice}</p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          variant="primary"
          icon="play"
          size={phone ? 'md' : 'sm'}
          disabled={busy === 'run' || !head}
          onClick={runNow}
        >
          {busy === 'run' ? 'Starting…' : 'Run check'}
        </Button>
        <Button variant="outline" icon="network" size={phone ? 'md' : 'sm'} onClick={() => navigate(projectHref(projectId, 'architecture', { mode: 'architecture' }))}>
          Open Architecture
        </Button>
      </div>
      <ReviewFailure error={error} read={summary.failed} />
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
      {error !== null && <OwnerSurface variant="inline" {...error} />}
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
