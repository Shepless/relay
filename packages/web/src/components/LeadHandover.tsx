// The owner's side of handing a long Lead chat over to a fresh one: the quiet suggestion, the confirmation, the writing
// and failed states, and what the Context meter offers. Where a handover stands is the server's word (`chat.list`).
import type { Id, RpcOutput, SessionId } from '@relay-v3/contract';
import { useEffect, useState, type ReactNode } from 'react';
import { useStore } from '../transport/store';
import type { RelaySocket } from '../transport/ws';
import { ConfirmModal } from '../ui/modal';
import type { MeterHandover } from './ContextMeter';
import { Button } from './relay/Button';
import { Icon, Spinner } from './relay/Icon';

type LeadChatSummary = RpcOutput<'chat.list'>['chats'][number];
type Handover = NonNullable<LeadChatSummary['handover']>;
type Health = NonNullable<Handover['health']>;
type Reason = NonNullable<Handover['reason']>;
type Flushed = Awaited<ReturnType<ReturnType<typeof import('./draft-transfer').draftChannel>['flush']>>;
type HeldReason = Extract<Flushed, { ok: false }>['reason'];

/** Why the box holds a handover back, in the owner's words. */
const HELD: Readonly<Record<HeldReason, string>> = {
  uploading: 'Wait for the upload to finish, then start fresh.',
  unsent_files: 'Send or remove the attached files, then start fresh.',
  mentions: 'Send or remove the @ mentions in the message box, then start fresh.',
  editing: 'Finish or cancel editing your message, then start fresh.',
  sending: 'Wait for your message to send, then start fresh.',
  not_ready: 'Your draft is still loading. Try again in a moment.',
  conflict: 'Choose which draft to keep, then start fresh.',
  save_failed: 'Your draft could not be saved, so nothing was handed over.',
  changed: 'The message box just changed. Try again.',
};

const FAILURES: Readonly<Record<Reason, string>> = {
  busy: 'The chat was busy.',
  queued: 'Messages were still queued.',
  needs_owner: 'Lead was waiting on your answer.',
  draft_changed: 'Your draft changed while it was starting.',
  unsupported: 'This AI tool cannot write a handover.',
  history_unavailable: 'The conversation could not be read.',
  changed: 'The chat changed while the handover was being written.',
  too_large: 'The handover came out too large.',
  timeout: 'Writing the handover took too long.',
  cancelled: 'The handover was cancelled.',
  interrupted: 'Relay stopped before the handover finished.',
  generation_failed: 'The AI tool stopped before it finished.',
  storage_failed: 'The handover could not be saved.',
};

const DAY_MS = 24 * 60 * 60 * 1000;
/** The server stops counting here and reports one more. */
const [COMPACTIONS_SHOWN, TURNS_SHOWN] = [100, 300];

const capped = (count: number, cap: number): string => (count > cap ? `${cap}+` : String(count));

function growth({ createdAt, compactions, turns }: Health): string {
  const days = Math.floor((Date.now() - createdAt) / DAY_MS);
  const age = days < 1 ? 'Under a day old' : `${days} ${days === 1 ? 'day' : 'days'}`;
  return compactions > 0
    ? `${age}, compacted ${capped(compactions, COMPACTIONS_SHOWN)} ${compactions === 1 ? 'time' : 'times'}.`
    : `${age}, ${capped(turns, TURNS_SHOWN)} turns.`;
}

/** A v4 UUID; `crypto.randomUUID` is missing on a plain-http network address. */
function newRequestId(): Id<'request'> {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}` as Id<'request'>;
}

/** When this tab first saw attempt `requestId` being written, kept across reloads. */
function startedAt(requestId: string): number {
  const key = `relay:handover-started:${requestId}`;
  try {
    const kept = Number(sessionStorage.getItem(key));
    if (kept > 0) return kept;
    sessionStorage.setItem(key, String(Date.now()));
  } catch {
    // blocked storage: the timer starts again after a reload
  }
  return Date.now();
}

function useElapsed(requestId: string): string {
  const [since] = useState(() => startedAt(requestId));
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.floor((now - since) / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

function HandoverCard({ label, alert, lead, title, detail, children }: {
  readonly label: string;
  readonly alert?: boolean;
  readonly lead?: ReactNode;
  readonly title: ReactNode;
  readonly detail: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <section aria-label={label} {...(alert ? { role: 'alert' } : {})} className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-border bg-card px-3 py-2.5">
      {lead}
      <div className="min-w-0 flex-1 basis-60">
        <h2 className="small font-semibold text-foreground">{title}</h2>
        <p className="caption tabular-nums text-muted-foreground">{detail}</p>
      </div>
      <div className="ml-auto flex flex-wrap items-center justify-end gap-2">{children}</div>
    </section>
  );
}

function WritingCard({ requestId, online, onCancel }: { readonly requestId: string; readonly online: boolean; readonly onCancel: () => void }) {
  const elapsed = useElapsed(requestId);
  return (
    <HandoverCard
      label="Handover"
      lead={<Spinner className="text-muted-foreground" />}
      title={<span role="status">Writing handover brief from this chat…</span>}
      detail={<><span data-handover-elapsed>{elapsed}</span> · This chat stays as it is until the new one is ready.</>}
    >
      <Button size="sm" className="touch-target" disabled={!online} onClick={onCancel}>Cancel</Button>
    </HandoverCard>
  );
}

interface HandoverInput {
  readonly socket: RelaySocket;
  readonly projectId: string;
  readonly thread: { readonly opened: SessionId | null; readonly summary: LeadChatSummary | undefined };
  readonly stream: { readonly caughtUp: boolean; readonly hasGapAfter: boolean; readonly queued: readonly unknown[] };
  readonly compacting: boolean;
  /** The chat's saved draft has been read. */
  readonly hydrated: boolean;
  readonly searching: boolean;
  /** The message box holds something. */
  readonly typing: boolean;
  readonly flushDrafts: () => Promise<Flushed | null>;
  readonly fail: (failure: unknown) => void;
}

/** Whether the chat is locked while its handover brief is written. */
export const isHandingOver = (summary: LeadChatSummary | undefined): boolean => summary?.handover?.phase === 'preparing';

/** Why a handover cannot be started right now, in the owner's words; null when it can. */
function refusal({ thread, stream, compacting, hydrated }: HandoverInput, health: Health, online: boolean): string | null {
  if (!online) return 'Reconnect to start fresh.';
  if (isHandingOver(thread.summary)) return 'A handover is being written.';
  if (!hydrated || !stream.caughtUp) return 'This chat is still loading.';
  if (thread.summary?.state === 'running' || health.blockedBy === 'busy') return 'Lead is replying. Both are ready when it finishes.';
  if (health.blockedBy === 'needs_owner') return 'Answer Lead’s question or approval first, then you can start fresh.';
  if (stream.queued.length > 0 || health.blockedBy === 'queued') return 'Send or remove the queued messages first, then you can start fresh.';
  return compacting ? 'This chat is compacting. Start fresh once it finishes.' : null;
}

/** What is asked of the server about chat `opened`'s handover. */
function useHandoverCalls({ socket, projectId, thread, flushDrafts, fail }: HandoverInput) {
  const [starting, setStarting] = useState(false);
  const [putOff, setPutOff] = useState<SessionId | null>(null);
  const { opened } = thread;
  const requestId = (thread.summary?.handover?.requestId ?? null) as Id<'request'> | null;
  const start = async () => {
    if (opened === null) return;
    setStarting(true);
    try {
      const flushed = await flushDrafts();
      if (flushed === null) return;
      if (!flushed.ok) throw new Error(HELD[flushed.reason]);
      await socket.call('chat.update', { set: 'handoverStart', sessionId: opened, requestId: newRequestId(), previousRequestId: requestId, draftRevision: flushed.revision ?? 0 }, projectId);
    } catch (failure) {
      fail(failure);
    } finally {
      setStarting(false);
    }
  };
  const cancel = () => {
    if (opened === null || requestId === null) return;
    socket.call('chat.update', { set: 'handoverCancel', sessionId: opened, requestId }, projectId).catch(fail);
  };
  const notNow = () => {
    if (opened === null) return;
    setPutOff(opened);
    socket.call('chat.update', { set: 'handoverSuggestion', sessionId: opened, choice: 'not_now' }, projectId).catch((failure: unknown) => {
      setPutOff(null);
      fail(failure);
    });
  };
  return { starting, start, cancel, notNow, putOff: putOff !== null && putOff === opened };
}

interface CardProps {
  readonly handover: Handover;
  readonly health: Health;
  readonly online: boolean;
  /** A handover cannot start now. */
  readonly blocked: boolean;
  /** The owner is busy with something else, or has put the suggestion off. */
  readonly quiet: boolean;
  readonly calls: ReturnType<typeof useHandoverCalls>;
  readonly onAsk: () => void;
}

/** The one card above the message box: the attempt being written, the one that failed, or the suggestion. */
function StateCard({ handover, health, online, blocked, quiet, calls, onAsk }: CardProps) {
  const [dismissed, setDismissed] = useState<string | null>(null);
  const { phase, requestId, reason } = handover;
  if (phase === 'preparing') return requestId === null ? null : <WritingCard key={requestId} requestId={requestId} online={online} onCancel={calls.cancel} />;
  if (phase === 'failed' && requestId !== dismissed) {
    return (
      <HandoverCard
        label="Handover failed"
        alert
        title={<span className="inline-flex items-center gap-1.5 text-destructive"><Icon name="circle-alert" size={14} />The handover couldn’t be written</span>}
        detail={`${reason === null ? '' : `${FAILURES[reason]} `}Nothing was archived, so you can keep using this chat.`}
      >
        <Button size="sm" variant="ghost" className="touch-target" onClick={() => setDismissed(requestId)}>Dismiss</Button>
        <Button size="sm" variant="primary" className="touch-target" disabled={blocked} onClick={() => void calls.start()}>Retry</Button>
      </HandoverCard>
    );
  }
  if (!health.suggest || blocked || quiet) return null;
  return (
    <HandoverCard label="Start fresh suggestion" title="This Lead chat is getting long" detail={`${growth(health)} Starting fresh keeps replies sharp and carries over your decisions and active work.`}>
      <Button size="sm" variant="ghost" className="touch-target" onClick={calls.notNow}>Not now</Button>
      <Button size="sm" variant="primary" className="touch-target" onClick={onAsk}>Start fresh with handover</Button>
    </HandoverCard>
  );
}

/** The handover of the open chat: nothing for any chat but the primary Lead one. */
export function useLeadHandover(input: HandoverInput) {
  const { opened, summary } = input.thread;
  const online = useStore(input.socket.connection, (status) => status === 'open');
  const [asked, setAsked] = useState<SessionId | null>(null);
  const calls = useHandoverCalls(input);
  const handover = summary?.handover;
  const health = handover?.health;
  if (opened === null || handover === undefined || health === undefined) return { card: null, dialog: null, meter: undefined };
  const why = refusal(input, health, online);
  const blocked = why !== null || calls.starting;
  const ask = () => setAsked(opened);
  const confirm = () => {
    setAsked(null);
    void calls.start();
  };
  // looking back means searching, or paged away from the newest messages
  const quiet = input.typing || input.searching || input.stream.hasGapAfter || calls.putOff;
  const card = <StateCard key={opened} handover={handover} health={health} online={online} blocked={blocked} quiet={quiet} calls={calls} onAsk={ask} />;
  const dialog = (
    <ConfirmModal
      open={asked === opened && !blocked}
      title="Start fresh with handover?"
      message="Lead writes a handover brief from this chat, which takes one extra turn. Your unsent draft moves to the new chat, this chat is kept in the archive, and work already running carries on."
      action="Start fresh"
      destructive={false}
      onConfirm={confirm}
      onCancel={() => setAsked(null)}
    />
  );
  const meter: MeterHandover = { onStart: ask, why, disabled: blocked, compactDisabled: isHandingOver(summary) };
  return { card, dialog, meter };
}
