// The owner's side of handing a long Lead chat over to a fresh one: the quiet suggestion, the confirmation, the writing
// and failed states, and what the Context meter offers. Where a handover stands is the server's word (`chat.list`).
import { ownProblem } from '../transport/error';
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

type Moment = 'started' | 'dismissed';
const momentKey = (moment: Moment, requestId: string): string => `relay:handover-${moment}:${requestId}`;

/** When this tab first saw attempt `requestId` being written, or dismissed its failure; null when it has not. */
function momentOf(moment: Moment, requestId: string): number | null {
  try {
    return Number(sessionStorage.getItem(momentKey(moment, requestId))) || null;
  } catch {
    return null; // blocked storage: forgotten once the screen is left
  }
}

function keepMoment(moment: Moment, requestId: string): number {
  const now = Date.now();
  try {
    sessionStorage.setItem(momentKey(moment, requestId), String(now));
  } catch {
    // blocked or full storage: forgotten once the screen is left
  }
  return now;
}

function useElapsed(requestId: string): string {
  const [since] = useState(() => momentOf('started', requestId) ?? keepMoment('started', requestId));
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

interface FailedCardProps {
  readonly reason: Reason | null;
  /** Why Retry waits; null when it does not. */
  readonly why: string | null;
  readonly online: boolean;
  readonly blocked: boolean;
  readonly onDismiss: () => void;
  readonly onRetry: () => void;
}

function FailedCard({ reason, why, online, blocked, onDismiss, onRetry }: FailedCardProps) {
  const held = why === REPLYING ? 'Lead is replying. Retry is ready when it finishes.' : why;
  return (
    <HandoverCard
      label="Handover failed"
      alert
      title={<span className="inline-flex items-center gap-1.5 text-destructive"><Icon name="circle-alert" size={14} />The handover couldn’t be written</span>}
      detail={`${reason === null ? '' : `${FAILURES[reason]} `}Nothing was archived, so you can keep using this chat.${held === null ? '' : ` ${held}`}`}
    >
      <Button size="sm" variant="ghost" className="touch-target" disabled={!online} onClick={onDismiss}>Dismiss</Button>
      <Button size="sm" variant="primary" className="touch-target" disabled={blocked} onClick={onRetry}>Retry</Button>
    </HandoverCard>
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
  readonly stream: { readonly caughtUp: boolean; readonly queued: readonly unknown[] };
  readonly compacting: boolean;
  /** The chat's saved draft has been read. */
  readonly hydrated: boolean;
  readonly searching: boolean;
  /** The feed is scrolled up, or paged away from the newest messages. */
  readonly away: boolean;
  /** The message box holds something. */
  readonly typing: boolean;
  readonly flushDrafts: () => Promise<Flushed | null>;
  readonly fail: (failure: unknown) => void;
  readonly clearError: () => void;
}

/** The meter's words, where Compact waits too. */
const REPLYING = 'Lead is replying. Both are ready when it finishes.';

/** Whether the chat is locked while its handover brief is written. */
export const isHandingOver = (summary: LeadChatSummary | undefined): boolean => summary?.handover?.phase === 'preparing';

/** Why a handover cannot be started right now, in the owner's words; null when it can. */
function refusal({ thread, stream, compacting, hydrated }: HandoverInput, health: Health, online: boolean): string | null {
  if (!online) return 'Reconnect to start fresh.';
  if (isHandingOver(thread.summary)) return 'A handover is being written.';
  if (!hydrated || !stream.caughtUp) return 'This chat is still loading.';
  if (thread.summary?.state === 'running' || health.blockedBy === 'busy') return REPLYING;
  if (health.blockedBy === 'needs_owner') return 'Answer Lead’s question or approval first, then you can start fresh.';
  if (stream.queued.length > 0 || health.blockedBy === 'queued') return 'Send or remove the queued messages first, then you can start fresh.';
  return compacting ? 'This chat is compacting. Start fresh once it finishes.' : null;
}

/** What is asked of the server about chat `opened`'s handover. */
function useHandoverCalls({ socket, projectId, thread, flushDrafts, fail, clearError }: HandoverInput) {
  const [starting, setStarting] = useState(false);
  const [putOff, setPutOff] = useState<SessionId | null>(null);
  const { opened } = thread;
  const requestId = (thread.summary?.handover?.requestId ?? null) as Id<'request'> | null;
  // put off here only until the server's own snooze shows; when that ends, the suggestion may come back
  if (putOff !== null && putOff === opened && thread.summary?.handover?.health?.suggest === false) setPutOff(null);
  const start = async () => {
    if (opened === null) return;
    clearError();
    setStarting(true);
    try {
      const flushed = await flushDrafts();
      if (flushed === null) return;
      if (!flushed.ok) throw ownProblem(HELD[flushed.reason]);
      await socket.call('chat.update', { set: 'handoverStart', sessionId: opened, requestId: newRequestId(), previousRequestId: requestId, draftRevision: flushed.revision ?? 0 }, projectId);
    } catch (failure) {
      fail(failure);
    } finally {
      setStarting(false);
    }
  };
  const cancel = () => {
    if (opened === null || requestId === null) return;
    clearError();
    socket.call('chat.update', { set: 'handoverCancel', sessionId: opened, requestId }, projectId).catch(fail);
  };
  const notNow = () => {
    if (opened === null) return;
    clearError();
    setPutOff(opened);
    socket.call('chat.update', { set: 'handoverSuggestion', sessionId: opened, choice: 'not_now' }, projectId).catch((failure: unknown) => {
      setPutOff(null);
      fail(failure);
    });
  };
  return { starting, start, cancel, notNow, putOff: putOff !== null && putOff === opened };
}

/** How long the feed rests at its end before the suggestion returns. */
const SETTLE_MS = 1000;

/**
 * Whether the owner is reading back. It outlasts the return to the end a little: hiding the card makes the feed taller,
 * which alone can put a short scroll up back at the end, and a card returning at once would undo that scroll.
 */
function useReadingBack(away: boolean): boolean {
  const [reading, setReading] = useState(away);
  if (away && !reading) setReading(true);
  useEffect(() => {
    if (away || !reading) return undefined;
    const timer = setTimeout(() => setReading(false), SETTLE_MS);
    return () => clearTimeout(timer);
  }, [away, reading]);
  return away || reading;
}

interface CardProps {
  readonly handover: Handover;
  readonly health: Health;
  readonly online: boolean;
  readonly why: string | null;
  /** A handover cannot start now. */
  readonly blocked: boolean;
  /** The owner is busy with something else, or has put the suggestion off. */
  readonly quiet: boolean;
  readonly calls: ReturnType<typeof useHandoverCalls>;
  readonly onAsk: () => void;
}

/** The one card above the message box: the attempt being written, the one that failed, or the suggestion. */
function StateCard({ handover, health, online, why, blocked, quiet, calls, onAsk }: CardProps) {
  const [dismissed, setDismissed] = useState<string | null>(null);
  const { phase, requestId, reason } = handover;
  if (phase === 'preparing') return requestId === null ? null : <WritingCard key={requestId} requestId={requestId} online={online} onCancel={calls.cancel} />;
  if (phase === 'failed' && requestId !== null && requestId !== dismissed && momentOf('dismissed', requestId) === null) {
    // the server keeps the failure until another attempt, so this tab remembers; the suggestion is put off with it
    const dismiss = () => {
      keepMoment('dismissed', requestId);
      setDismissed(requestId);
      if (health.eligible) calls.notNow();
    };
    return <FailedCard reason={reason} why={why} online={online} blocked={blocked} onDismiss={dismiss} onRetry={() => void calls.start()} />;
  }
  if (!health.suggest || blocked || quiet) return null;
  return (
    <HandoverCard label="Start fresh suggestion" title="This Lead chat is getting long" detail={`${growth(health)} Starting fresh keeps replies sharp and carries over your decisions and active work.`}>
      <Button size="sm" variant="ghost" className="touch-target" onClick={calls.notNow}>Not now</Button>
      <Button size="sm" variant="primary" className="touch-target" onClick={onAsk}>Start fresh with handover</Button>
    </HandoverCard>
  );
}

/** The confirmation, asked about chat `opened`. Once held back it is dropped, never asked again by itself when the hold lifts. */
function useQuestion(opened: SessionId | null, blocked: boolean) {
  const [asked, setAsked] = useState<SessionId | null>(null);
  if (asked !== null && (asked !== opened || blocked)) setAsked(null);
  return { open: asked !== null, ask: () => setAsked(opened), close: () => setAsked(null) };
}

/** The handover of the open chat: nothing for any chat but the primary Lead one. */
export function useLeadHandover(input: HandoverInput) {
  const { opened, summary } = input.thread;
  const online = useStore(input.socket.connection, (status) => status === 'open');
  const calls = useHandoverCalls(input);
  const readingBack = useReadingBack(input.away);
  const handover = summary?.handover;
  const health = handover?.health;
  const why = health === undefined ? null : refusal(input, health, online);
  const unavailable = opened === null || health === undefined;
  const blocked = unavailable || why !== null || calls.starting;
  const question = useQuestion(opened, blocked);
  const ask = () => {
    if (unavailable) throw ownProblem('Open the current Lead chat to start fresh.');
    if (blocked) throw ownProblem(why ?? 'A handover is starting.');
    question.ask();
  };
  if (unavailable || handover === undefined) return { card: null, dialog: null, meter: undefined, ask };
  const confirm = () => {
    question.close();
    void calls.start();
  };
  const quiet = [input.typing, input.searching, readingBack, calls.putOff].includes(true);
  const card = <StateCard key={opened} handover={handover} health={health} online={online} why={why} blocked={blocked} quiet={quiet} calls={calls} onAsk={question.ask} />;
  const dialog = (
    <ConfirmModal
      open={question.open}
      title="Start fresh with handover?"
      message="Lead writes a handover brief from this chat, which takes one extra turn. Your unsent draft moves to the new chat, this chat is kept in the archive, and work already running carries on."
      action="Start fresh"
      destructive={false}
      onConfirm={confirm}
      onCancel={question.close}
    />
  );
  const meter: MeterHandover = { onStart: question.ask, why, disabled: blocked, compactDisabled: isHandingOver(summary) };
  return { card, dialog, meter, ask };
}
