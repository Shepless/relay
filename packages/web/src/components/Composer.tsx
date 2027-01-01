import { OwnerSurface } from './relay/OwnerSurface';
import { describeSurface, ownProblem } from '../transport/error';
import type { SessionId, RenderedSurface } from '@relay-v3/contract';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode } from 'react';
import type { RelaySocket } from '../transport/ws';
import { cn } from '../ui/cn';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';
import { AttachmentChips, useAttachments, useFileDrop, useFilePicker, type AttachmentScope, type Upload } from './attachments';
import { insertMention, mentionSpans, mentionsIn, mentionTrigger, type Mention, type MentionSpan } from './composer-trigger';
import { chipLabel, formatDrafts, type Draft } from './diff/diff-state';
import { draftChannel, type ComposerBlocker, type RecoveryDraft } from './draft-transfer';
import type { QueuedMessage } from './lead-chat-state';
import { mergeUnsent, withReturned, type RewoundMessage } from './returned-text';
import { Badge } from './relay/Badge';
import { Button, IconButton } from './relay/Button';
import { Textarea } from './relay/Form';
import { Icon } from './relay/Icon';
import { MentionPicker, useMentionIds, useMentionPicker, type MentionSource } from './MentionPicker';
import { insertCommand, insertPlaybook, readSlash, slashHint } from './slash-commands';
import { SlashCommandMenu, SlashHint, useSlashMenu, type SlashOption, type SlashSource } from './SlashCommandMenu';

interface ComposerProps {
  readonly recipient?: string;
  readonly placeholder?: string;
  /** Lead is replying: Enter queues what is typed, Steer interrupts the reply with it, and with nothing typed Stop takes Queue's place. */
  readonly running: boolean;
  /**
   * Sends the message, as a steer or not, with the roadmap items it still `@`-names; the box, its files, diff chips and
   * mentions are cleared at once and restored if it fails, without overwriting text typed meanwhile.
   */
  readonly onSend: (text: string, attachments: readonly string[], steer: boolean, mentions: readonly Mention[]) => Promise<unknown>;
  readonly onStop: () => void;
  readonly upload: Upload;
  /** Optional per-chat store keeping unsent attachments across chat switches and page navigation. */
  readonly attachmentScope?: AttachmentScope;
  /** The model and effort pill, in the toolbar. */
  readonly picker: ReactNode;
  /** Above the box: the messages queued while Lead replies. */
  readonly queued: ReactNode;
  /** In the toolbar: how full the chat's context is. */
  readonly meter: ReactNode;
  /** The open chat (null for a new one): leaving it empties the box and its files, unless the message being sent opened it. */
  readonly chat: SessionId | null;
  /** The chat the last send from a new chat opened, null until it has: any other chat shown meanwhile was picked by the owner. */
  readonly openedBySend?: SessionId | null;
  /** The open chat's saved draft, null until read: put back in the box once, if nothing is typed there yet. */
  readonly savedDraft: string | null;
  /** What the owner typed, each time they change it, to be kept as the chat's draft. */
  readonly onDraft: (text: string) => void;
  /** This chat's earlier messages, newest first, which Up and Down step through in an empty box. */
  readonly history: readonly string[];
  /**
   * The owner's last message, being edited: its text is put in the box once, and a banner offers Cancel. The unsent
   * draft is set aside meanwhile, never saved over, and comes back once this is null again.
   */
  readonly editing?: EditingMessage | null;
  readonly onCancelEdit?: () => void;
  /** Text come back to this chat (a queued message taken back, or a send that failed): put in the box once, a new object for each. */
  readonly rewound?: RewoundMessage | null;
  /** The chosen model's subscription, as the owner knows it; undefined until the subscriptions are read. */
  readonly provider?: string;
  /** Its tool advertises steering: Steer joins the running reply rather than interrupting it. */
  readonly canSteer?: boolean;
  /** Where `@` searches the roadmap; without one, `@` is plain text. */
  readonly mentionSource?: MentionSource;
  /** What the `/` commands run on; without it, a leading `/` is plain text. */
  readonly slash?: SlashSource;
  /** Above the queued messages: the cards a command opened (a `/btw` answer, a `/status` summary). */
  readonly cards?: ReactNode;
  /** Escape in the box with no menu open: closes what `cards` shows. */
  readonly onEscape?: () => void;
  /** A send from `chat` failed after the owner left that chat's box: its text is kept for that chat, not this one. */
  readonly onUnsent?: (chat: SessionId | null, message: RewoundMessage) => void;
  /** Diff comments handed over from a review: shown as chips, and sent after what is typed (never on their own). */
  readonly diffChips?: DiffChips;
  /** The open chat's recovery draft, and what in the box holds a handover back. */
  readonly transfer?: DraftTransfer;
  /** A handover is being written: nothing is sent meanwhile, and the box says why. */
  readonly locked?: boolean;
  /** Whether the box holds anything to send. */
  readonly onContent?: (hasContent: boolean) => void;
}

interface DraftTransfer {
  /** Text of this tab the saved draft does not hold, once the two differ. */
  readonly recovery: RecoveryDraft | null;
  readonly restore: (text: string) => void;
  /** Answers the saved draft to show in place of the discarded text, if the box holds it. */
  readonly discard: () => string | null;
  readonly block: (blocker: ComposerBlocker | null) => void;
}

/** The diff comments waiting in the box, with their removal. */
interface DiffChips {
  readonly chips: readonly Draft[];
  readonly onRemove: (id: string) => void;
  readonly onClear: () => void;
}

const NO_CHIPS: DiffChips = { chips: [], onRemove: () => undefined, onClear: () => undefined };

/** The owner's last message put back in the box to be sent edited; a new object for each Edit. */
export interface EditingMessage {
  readonly text: string;
  /** The files it carried, sent again with the edited text. */
  readonly attachments: readonly string[];
  /** The roadmap items it `@`-named, kept while their labels stay in the text. */
  readonly mentions: readonly Mention[];
}

/**
 * The message box pinned under the feed: Enter sends (queues, while Lead replies), Shift + Enter adds a line; files
 * picked or dropped on it upload as chips.
 */
export function Composer({ recipient = 'Lead', placeholder, running, onSend, onStop, upload, attachmentScope, picker, queued, meter, chat, openedBySend, savedDraft, onDraft, history, editing = null, onCancelEdit, rewound = null, provider, canSteer = false, mentionSource, slash, cards, onEscape, onUnsent, diffChips = NO_CHIPS, transfer, locked, onContent }: ComposerProps) {
  const touch = useMediaQuery(BELOW_MD);
  const [text, setText] = useState('');
  // the text as now typed, for a command that resolves after the owner typed on
  const typed = useRef(text);
  typed.current = text;
  const attachments = useAttachments(upload, attachmentScope);
  const recall = useRecall(history, text, setText);
  const [sending, setSending] = useState(false);
  const sendingRef = useRef(false);
  // diff chips cleared optimistically while their send is in flight, kept hidden until it resolves or restores them
  const [hiddenChipIds, setHiddenChipIds] = useState<ReadonlySet<string>>(EMPTY_IDS);
  const latestChips = useRef(diffChips.chips);
  latestChips.current = diffChips.chips;
  const sendChat = useSendChat(chat, openedBySend, attachmentScope, sendingRef);
  // the chat's unsent draft, set aside while the last message is edited; `sent` once the edit has left the box
  const held = useRef<HeldDraft | null>(null);
  // an edit is always a message, so `/` is plain text in it
  const commandSource = editing === null ? slash : undefined;
  // why the command typed cannot run, until the text changes
  const [commandError, setCommandError] = useState<RenderedSurface | null>(null);
  const caret = useCaret(text);
  const mentions = useMentions(text, mentionSource, caret);
  const commands = useSlashMenu(commandSource, text, caret.at, running);
  const putSaved = (saved: string) => {
    if (held.current === null) setText((now) => (now === '' ? saved : now));
    else if (held.current.text === '') held.current.text = saved;
  };
  useKeptDraft(chat, savedDraft, sending, openedBySend, putSaved, () => {
    setText('');
    held.current = null;
    if (attachmentScope === undefined) attachments.clear();
    recall.reset();
    mentions.clear();
  });
  const show = (next: string, at = next.length) => {
    typed.current = next;
    setText(next);
    setCommandError(null);
    caret.move(at);
    recall.reset();
  };
  // what the owner does to the box is kept as the draft, except while it holds an edited message
  const change = (next: string, at = next.length) => {
    show(next, at);
    if (held.current === null) onDraft(next);
  };
  /** Puts the set-aside draft back, followed by anything typed since the edit was sent. */
  const unhold = () => {
    const draft = held.current;
    if (draft === null) return;
    held.current = null;
    const since = draft.sent ? typed.current : '';
    if (draft.sent) mentions.merge(draft.mentions);
    else mentions.restore(draft.mentions);
    const next = withReturned(draft.text, { text: since });
    if (since === '') show(next);
    else change(next);
  };
  const pickCommand = (option: SlashOption) => {
    const { trigger } = commands;
    const next = option.kind === 'command' ? insertCommand(text, option.spec.name) : trigger?.kind === 'playbook' ? insertPlaybook(text, trigger, option.playbook.slug) : null;
    if (next === null) return;
    caret.place(next.caret);
    change(next.text, next.caret);
  };
  const backToCommands = () => {
    const next = `/${text.replace(/^\/workflow\s+\S*\s?/, '')}`;
    caret.place(1);
    change(next, 1);
  };
  useEffect(() => {
    if (editing === null) {
      unhold();
      return;
    }
    held.current = { ...(held.current ?? { text: typed.current, mentions: mentions.picked }), sent: false };
    // caret 0 so a message ending in `@M36` doesn't reopen the picker unprompted
    change(editing.text, 0);
    mentions.restore(editing.mentions);
    // only a new Edit (or its end) swaps what is in the box
  }, [editing]);
  useEffect(() => {
    if (rewound === null) return;
    const aside = held.current;
    if (aside === null) {
      change(withReturned(typed.current, rewound));
      mentions.merge(rewound.mentions ?? []);
      return;
    }
    // returned text belongs to the draft, not the message being edited
    held.current = { ...aside, text: withReturned(aside.text, rewound), mentions: mergeMentions(aside.mentions, rewound.mentions ?? []) };
    onDraft(held.current.text);
    // only a new object puts its text in the box
  }, [rewound]);
  const files = useFilePicker(attachments.add);
  const drop = useFileDrop(attachments.add);
  const visibleChips = hiddenChipIds.size === 0 ? diffChips.chips : diffChips.chips.filter((chip) => !hiddenChipIds.has(chip.id));
  const hasChips = visibleChips.length > 0;
  const hasMessage = isMessage(text, attachments.paths, visibleChips);
  const canSend = isSendable(hasMessage, attachments.uploading, sending, locked);
  useEffect(() => onContent?.(hasMessage), [hasMessage, onContent]);
  const recovery = useTransfer(transfer, { sending, editing: editing !== null, uploading: attachments.uploading, files: attachments.files.length > 0, mentions: mentionsIn(text, mentions.picked).length > 0 }, typed, show);
  const clearDraft = () => {
    typed.current = '';
    setText('');
    setCommandError(null);
    caret.move(0);
    recall.reset();
    mentions.clear();
  };
  const restoreDraft = (unsentText: string, unsentMentions: readonly Mention[]) => {
    const restored = mergeUnsent(unsentText, typed.current);
    if (restored !== typed.current) {
      typed.current = restored;
      setText(restored);
      if (held.current === null) onDraft(restored);
    }
    mentions.merge(unsentMentions);
  };
  const finishSend = () => {
    sendingRef.current = false;
    setSending(false);
  };
  const submitSlash = (command: SlashCommandInput, snapshotText: string, snapshotMentions: readonly Mention[]) => {
    clearDraft();
    slash?.run(command, mentionsIn(snapshotText.trim(), snapshotMentions)).then(
      () => {
        finishSend();
        if (typed.current === '') onDraft('');
      },
      () => {
        finishSend();
        if (sendChat.stayed()) restoreDraft(snapshotText, snapshotMentions);
        else handBack(snapshotText, snapshotMentions);
      },
    );
  };
  /** The owner left the chat the send came from: its text (and any files) go back to that chat, not the open one. */
  const handBack = (unsentText: string, unsentMentions: readonly Mention[], files: ReturnType<typeof attachments.take> = []) => {
    const { chat: from, key } = sendChat.origin();
    // an unscoped store is shared by every chat, so there is nowhere of its own to keep them
    if (key === null) attachments.dispose(files);
    else attachments.restore(files, key);
    onUnsent?.(from, { text: unsentText, unsent: true, mentions: unsentMentions });
  };
  const submitMessage = (steer: boolean, message: string, snapshotText: string, snapshotMentions: readonly Mention[]) => {
    const snapshotPaths = attachments.paths;
    const snapshotChips = visibleChips;
    const chipIds = snapshotChips.map((chip) => chip.id);
    const takenFiles = attachments.take();
    if (chipIds.length > 0) setHiddenChipIds((now) => addIds(now, chipIds));
    if (held.current !== null) held.current.sent = true;
    clearDraft();
    const outgoing = snapshotChips.length > 0 ? [message, formatDrafts(snapshotChips)].filter((part) => part !== '').join('\n\n') : message;
    onSend(outgoing, snapshotPaths, steer, mentionsIn(message, snapshotMentions)).then(
      () => {
        finishSend();
        attachments.dispose(takenFiles);
        if (chipIds.length > 0) {
          setHiddenChipIds((now) => removeIds(now, chipIds));
          clearSentChips(diffChips, chipIds, latestChips.current);
        }
      },
      () => {
        finishSend();
        if (chipIds.length > 0) setHiddenChipIds((now) => removeIds(now, chipIds));
        if (sendChat.stayed()) {
          if (held.current !== null) held.current.sent = false;
          attachments.restore(takenFiles);
          restoreDraft(snapshotText, snapshotMentions);
          return;
        }
        handBack(snapshotText, snapshotMentions, takenFiles);
      },
    );
  };
  const submit = (steer: boolean) => {
    if (!canSend || sendingRef.current) return;
    const snapshotText = text;
    const message = snapshotText.trim();
    const command = commandSource === undefined || hasChips ? null : readSlash(message, running);
    if (command !== null && !command.ok) {
      setCommandError(describeSurface(ownProblem(command.error)));
      return;
    }
    const snapshotMentions = mentions.picked;
    sendingRef.current = true;
    sendChat.begin();
    setSending(true);
    if (command !== null) submitSlash(command.command, snapshotText, snapshotMentions);
    else submitMessage(steer, message, snapshotText, snapshotMentions);
  };
  return (
    <div {...drop.handlers} className="mx-auto flex w-full max-w-[41rem] min-w-0 flex-col gap-1.5">
      {cards}
      {queued}
      <div
        className={cn(
          'flex min-w-0 flex-wrap items-center gap-x-1 rounded-2xl px-1.5 pb-1.5 border border-raised-edge bg-composer tabular-nums motion-safe:transition-[border-color,box-shadow] focus-within:border-primary/70 focus-within:ring-2 focus-within:ring-primary/25',
          drop.highlight,
        )}
      >
        <EditingBanner editing={editing} busy={sending} onCancel={() => onCancelEdit?.()} />
        <RecoveryBanner busy={sending} {...recovery} />
        <AttachmentChips attachments={attachments} className="w-full px-2 pt-3" />
        <DiffChipRow diff={{ ...diffChips, chips: visibleChips }} />
        <SlashCommandMenu menu={commands} anchor={caret.box} onPick={pickCommand} onBack={backToCommands} />
        <MentionPicker source={mentionSource} picker={mentions.picker} ids={mentions.ids} onPick={(mention) => mentions.pick(mention, change)} onDismiss={mentions.dismiss}>
          <div className="relative min-w-0 basis-full">
            <MentionHighlight spans={mentions.spans} scrollTop={mentions.scrollTop} />
            <Textarea
              ref={caret.box}
              aria-label={`Message ${recipient}`}
              onPaste={(event) => {
                const pasted = event.clipboardData.files;
                if (!pasted.length) return;
                event.preventDefault();
                attachments.add(Array.from(pasted));
              }}
              placeholder={placeholderOf(running, locked, recipient, placeholder)}
              rows={1}
              value={text}
              {...(commands.aria ?? mentions.aria)}
              onChange={(event) => change(event.target.value, event.target.selectionStart)}
              onSelect={(event) => caret.move(event.currentTarget.selectionStart)}
              onScroll={(event) => mentions.setScrollTop(event.currentTarget.scrollTop)}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing) return;
                if (commands.onKey(event, pickCommand) || mentions.onKey(event, change) || recall.onKey(event)) return;
                if (event.key === 'Escape') onEscape?.();
                if (event.key !== 'Enter' || event.shiftKey) return;
                event.preventDefault();
                submit(false);
              }}
              className={cn(BOX_TEXT, 'relative max-h-48 min-h-11 resize-none border-0 bg-transparent focus-visible:ring-0')}
            />
          </div>
        </MentionPicker>
        {files.element}
        <IconButton icon="paperclip" label="Attach files" size="md" disabled={!attachments.ready} onClick={files.open} />
        <div className="@container/composer flex min-w-0 flex-1 justify-end [&>button]:rounded-full [&>button]:border-raised-edge [&>button]:bg-edge [&>button:hover]:bg-foreground/12">{picker}</div>
        <div className="flex shrink-0 items-center gap-1">
          {meter}
          <SendControls touch={touch} running={running} hasMessage={hasMessage || sending} canSend={canSend} onSubmit={submit} onStop={onStop} />
        </div>
      </div>
      <ComposerFooter locked={locked} error={commandError} text={text} commands={commandSource !== undefined} running={running} provider={provider ?? recipient} canSteer={canSteer} />
    </div>
  );
}

/** A message goes once its files are up, with no other send under way and the chat not locked. */
function isSendable(hasMessage: boolean, uploading: boolean, sending: boolean, locked: boolean | undefined): boolean {
  return hasMessage && !uploading && !sending && !locked;
}

function placeholderOf(running: boolean, locked: boolean | undefined, recipient: string, placeholder = 'Ask anything…'): string {
  if (locked) return 'Your draft moves to the new chat…';
  return running ? `Queue a message for ${recipient}…` : placeholder;
}

/**
 * The chat a send belongs to: the chat open as it was sent, or, sent from a new chat, the one it opened
 * (`openedBySend`), never one the owner picked meanwhile. `stayed` is false once that chat's box was left, even if it is
 * open again: the box was emptied, so a failed send is handed back to the chat instead.
 */
function useSendChat(chat: SessionId | null, openedBySend: SessionId | null | undefined, scope: AttachmentScope | undefined, sending: { readonly current: boolean }) {
  const key = scope?.key ?? null;
  const open = useRef(chat);
  const sent = useRef({ chat, key, left: false });
  const keyNow = useRef(key);
  keyNow.current = key;
  useEffect(() => {
    if (open.current === chat) return;
    if (sending.current && sent.current.chat === null && chat !== null && chat === openedBySend) sent.current = { chat, key: keyNow.current, left: sent.current.left };
    else sent.current.left = true;
    open.current = chat;
  }, [chat, openedBySend, sending]);
  // a box taken away (an archived chat has none) is left as well
  useEffect(() => () => void (sent.current.left = true), []);
  return {
    begin: () => void (sent.current = { chat: open.current, key: keyNow.current, left: false }),
    stayed: () => !sent.current.left,
    origin: () => sent.current,
  };
}

/** Files or diff comments alone are a message too, so Stop gives way to Queue once one is attached. */
function isMessage(text: string, files: readonly string[], chips: readonly Draft[]): boolean {
  return text.trim() !== '' || files.length > 0 || chips.length > 0;
}

const EMPTY_IDS: ReadonlySet<string> = new Set();

type BoxState = Record<'sending' | 'editing' | 'uploading' | 'files' | 'mentions', boolean>;

function composerBlocker(box: BoxState): ComposerBlocker | null {
  if (box.sending) return 'sending';
  if (box.editing) return 'editing';
  if (box.uploading) return 'uploading';
  if (box.files) return 'unsent_files';
  return box.mentions ? 'mentions' : null;
}

/** Tells the handover barrier what the box holds back, and answers what the recovery banner shows and does. */
function useTransfer(transfer: DraftTransfer | undefined, box: BoxState, typed: { readonly current: string }, show: (text: string) => void) {
  const blocker = composerBlocker(box);
  const block = transfer?.block;
  useEffect(() => {
    block?.(blocker);
    return () => block?.(null);
  }, [block, blocker]);
  return {
    // while the last message is edited the box is not the draft
    recovery: box.editing ? null : (transfer?.recovery ?? null),
    onRestore: (recovered: string) => {
      // nothing in the box is lost: what differs from the recovered text follows it
      const next = mergeUnsent(recovered, typed.current);
      show(next);
      transfer?.restore(next);
    },
    onDiscard: () => {
      const saved = transfer?.discard() ?? null;
      if (saved !== null) show(saved);
    },
  };
}
type SlashCommandInput = Parameters<SlashSource['run']>[0];

function addIds(set: ReadonlySet<string>, ids: readonly string[]): ReadonlySet<string> {
  const next = new Set(set);
  for (const id of ids) next.add(id);
  return next;
}

function removeIds(set: ReadonlySet<string>, ids: readonly string[]): ReadonlySet<string> {
  const next = new Set(set);
  for (const id of ids) next.delete(id);
  return next;
}

function clearSentChips(diffChips: DiffChips, chipIds: readonly string[], current: readonly Draft[]): void {
  const sent = new Set(chipIds);
  if (current.every((chip) => sent.has(chip.id))) diffChips.onClear();
  else for (const id of chipIds) diffChips.onRemove(id);
}

function mentionKey(mention: Mention): string {
  return `${mention.kind}:${mention.kind === 'milestone' ? mention.milestoneId : mention.sliceId}`;
}

/** `saved` mentions ahead of `now`'s, each item named once. */
function mergeMentions(now: readonly Mention[], saved: readonly Mention[]): readonly Mention[] {
  const seen = new Set(now.map(mentionKey));
  return [...saved.filter((mention) => !seen.has(mentionKey(mention))), ...now];
}

/** The unsent draft while the last message is edited. */
interface HeldDraft {
  text: string;
  mentions: readonly Mention[];
  sent: boolean;
}

/** The handed-over diff comments as removable `file:L84–85` chips, the comment on hover. */
function DiffChipRow({ diff }: { readonly diff: DiffChips }) {
  if (diff.chips.length === 0) return null;
  return (
    <div aria-label="Diff comments" className="flex w-full flex-wrap items-center gap-1.5 px-3 pt-3">
      {diff.chips.map((chip) => (
        <span key={chip.id} title={chip.text} className="caption inline-flex max-w-full items-center gap-1.5 rounded-md bg-secondary py-1 pr-1 pl-2 text-foreground">
          <Icon name="code" />
          <span className="truncate font-mono">{chipLabel(chip)}</span>
          <IconButton icon="x" size="sm" label={`Remove ${chipLabel(chip)}`} onClick={() => diff.onRemove(chip.id)} />
        </span>
      ))}
      <Button variant="ghost" size="sm" onClick={diff.onClear}>Clear</Button>
    </div>
  );
}

interface SendControlsProps {
  /** A phone: 44 px controls. */
  readonly touch: boolean;
  readonly running: boolean;
  readonly hasMessage: boolean;
  readonly canSend: boolean;
  readonly onSubmit: (steer: boolean) => void;
  readonly onStop: () => void;
}

/** Send (Queue while Lead replies), with Steer beside it while Lead replies, and Stop in its place while nothing is typed. */
function SendControls({ touch, running, hasMessage, canSend, onSubmit, onStop }: SendControlsProps) {
  return (
    <>
      {running && (!touch || hasMessage) && (
        <Button size="md" className="rounded-full" icon="zap" disabled={!canSend} onClick={() => onSubmit(true)}>
          Steer
        </Button>
      )}
      {running && !hasMessage ? (
        <IconButton icon="square" className="rounded-full" label="Stop" variant="outline" size="md" onClick={onStop} />
      ) : (
        <IconButton icon="arrow-up" className="rounded-full disabled:bg-secondary disabled:text-muted-foreground" label={running ? 'Queue' : 'Send'} variant="primary" size="md" disabled={!canSend} onClick={() => onSubmit(false)} />
      )}
    </>
  );
}

interface ComposerFooterProps {
  readonly locked: boolean | undefined;
  /** Why the command typed cannot run. */
  readonly error: RenderedSurface | null;
  readonly text: string;
  /** The `/` commands are on. */
  readonly commands: boolean;
  readonly running: boolean;
  readonly provider: string | undefined;
  readonly canSteer: boolean;
}

/** Under the box, one line: why the command typed cannot run, else its argument hint, else the keys. */
function ComposerFooter({ locked, error, text, commands, running, provider, canSteer }: ComposerFooterProps) {
  if (locked) return <p className="caption px-1 text-muted-foreground">You can type now and send once the new chat opens.</p>;
  if (error !== null) return <OwnerSurface variant="inline" prefix="Command not sent" surface={error} />;
  const hint = commands ? slashHint(text) : null;
  if (hint !== null) return <SlashHint hint={hint} />;
  return <ComposerHint running={running} provider={provider} canSteer={canSteer} commands={commands} />;
}

/** The box's text metrics, shared by the box and the highlight drawn behind it so the two lay out the same. */
const BOX_TEXT = 'px-2 pt-3 pb-2 text-[16px] leading-[22px] md:text-sm md:leading-[22px]';

/**
 * The message box and its caret, kept to place the `@` and `/` menus; `place` puts the caret at `at` once the text a
 * pick wrote is in the box.
 */
function useCaret(text: string) {
  const box = useRef<HTMLTextAreaElement>(null);
  const [at, setAt] = useState(0);
  const placed = useRef<number | null>(null);
  useLayoutEffect(() => {
    const next = placed.current;
    if (next === null || box.current === null) return;
    placed.current = null;
    box.current.setSelectionRange(next, next);
  }, [text]);
  return { box, at, move: setAt, place: (next: number) => void (placed.current = next) };
}

type Caret = ReturnType<typeof useCaret>;

/**
 * The `@` mentions of the message box: what the owner picked, and the picker for the one being typed (opened by an `@`
 * at the caret, closed by Escape until that `@` is gone).
 */
function useMentions(text: string, source: MentionSource | undefined, caret: Caret) {
  const [picked, setPicked] = useState<readonly Mention[]>([]);
  const [dismissedAt, setDismissedAt] = useState<number | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const typed = source === undefined ? null : mentionTrigger(text, caret.at);
  if (typed === null && dismissedAt !== null) setDismissedAt(null);
  const trigger = typed !== null && typed.from !== dismissedAt ? typed : null;
  const picker = useMentionPicker(source, trigger?.query ?? null);
  const ids = useMentionIds();
  const dismiss = () => typed !== null && setDismissedAt(typed.from);
  const pick = (mention: Mention, change: (text: string, caret: number) => void) => {
    if (trigger === null) return;
    const next = insertMention(text, trigger, mention);
    setPicked((now) => [...now, mention]);
    caret.place(next.caret);
    change(next.text, next.caret);
  };
  return {
    ids,
    picker,
    picked,
    spans: picked.length === 0 ? null : mentionSpans(text, picked),
    scrollTop,
    setScrollTop,
    dismiss,
    pick,
    restore: setPicked,
    merge: (saved: readonly Mention[]) => {
      if (saved.length === 0) return;
      setPicked((now) => mergeMentions(now, saved));
    },
    clear: () => setPicked([]),
    onKey: (event: KeyboardEvent, change: (text: string, caret: number) => void) => picker.onKey(event, (mention) => pick(mention, change), dismiss),
    /** The box as a combobox while the picker is open, naming the row reached. */
    aria: picker.open
      ? { role: 'combobox', 'aria-autocomplete': 'list', 'aria-expanded': true, 'aria-controls': ids.listbox, ...(picker.options.length > 0 ? { 'aria-activedescendant': ids.option(picker.index) } : {}) } as const
      : {},
  };
}

/**
 * Behind the box (whose own text stays as typed), a wash under each `@` label that names a picked mention, laid out
 * exactly as the box lays out its text and scrolled with it.
 */
function MentionHighlight({ spans, scrollTop }: { readonly spans: readonly MentionSpan[] | null; readonly scrollTop: number }) {
  if (spans === null || spans.every((span) => typeof span === 'string')) return null;
  return (
    <div aria-hidden className={cn(BOX_TEXT, 'pointer-events-none absolute inset-0 overflow-hidden break-words whitespace-pre-wrap text-transparent')}>
      <div style={{ transform: `translateY(${-scrollTop}px)` }}>
        {spans.map((span, index) => (typeof span === 'string' ? span : <mark key={index} data-mention className="rounded-sm bg-primary/20 text-transparent">{span.label}</mark>))}
      </div>
    </div>
  );
}

/**
 * Under the box: the keys, and while Lead replies what Steer does to the chat's subscription, as its tool advertised
 * (shown at every width, the keys only on wider screens).
 */
function ComposerHint({ running, provider = 'Lead', canSteer, commands }: { readonly running: boolean; readonly provider: string | undefined; readonly canSteer: boolean; readonly commands: boolean }) {
  if (!running) return <p className="caption hidden px-1 text-muted-foreground sm:block">Enter to send · Shift + Enter for a new line · {commands && '/ for commands · '}@ to mention</p>;
  return (
    <p className="caption flex items-center gap-1 px-1 text-muted-foreground">
      <span className="hidden sm:inline">Enter to queue ·</span>
      <Icon name="zap" size={12} />
      <span>{`${canSteer ? 'Steers' : 'Interrupts'} ${provider}`}</span>
      <span className="hidden sm:inline">· Shift + Enter for a new line</span>
    </p>
  );
}

/** Above the box while the last message is edited: what Send will do, and Cancel to leave the message as it was. */
function EditingBanner({ editing, busy, onCancel }: { readonly editing: EditingMessage | null; readonly busy: boolean; readonly onCancel: () => void }) {
  if (editing === null) return null;
  const files = editing.attachments.length;
  return (
    <div role="status" className="caption flex w-full items-center gap-2 border-b border-border px-3.5 py-1.5 text-muted-foreground">
      <Icon name="pen-line" size={12} />
      <span className="min-w-0 flex-1 truncate">
        Editing last message{files > 0 && ` · keeps ${files} ${files === 1 ? 'file' : 'files'}`}
      </span>
      <Button size="sm" variant="ghost" disabled={busy} onClick={onCancel}>
        Cancel
      </Button>
    </div>
  );
}

/** Text refused as stale or never saved, beside what the saved draft holds, until the owner picks. */
function RecoveryBanner({ recovery, busy, onRestore, onDiscard }: { readonly recovery: RecoveryDraft | null; readonly busy: boolean; readonly onRestore: (text: string) => void; readonly onDiscard: () => void }) {
  if (recovery === null || recovery.theirs === null) return null;
  return (
    <div role="alert" className="caption flex w-full flex-col gap-1.5 border-b border-border px-3.5 py-2 text-muted-foreground">
      <p className="text-foreground">This draft changed elsewhere. Your unsaved text is kept in this tab.</p>
      <dl className="flex max-h-32 flex-col gap-1 overflow-y-auto break-words whitespace-pre-wrap">
        <dt>Your unsaved text</dt>
        <dd className="text-foreground">{recovery.text || 'Empty'}</dd>
        <dt>Saved draft</dt>
        <dd className="text-foreground">{recovery.theirs || 'Empty'}</dd>
      </dl>
      <div className="flex justify-end gap-1">
        <Button size="sm" variant="ghost" disabled={busy} onClick={onDiscard}>
          Discard mine
        </Button>
        <Button size="sm" disabled={busy} onClick={() => onRestore(recovery.text)}>
          Restore mine
        </Button>
      </div>
    </div>
  );
}

/**
 * Saves what the owner types into chat `sessionId` as its draft once typing pauses, and at once when the chat is left or
 * the screen closes. A new chat not opened yet keeps no draft; files are never kept. `drop` forgets a draft still
 * waiting, before a send clears it on the server, and `sent` ends a conflict over what that send carried. `read` is the chat's draft as read on this visit, and `flushDrafts`
 * the barrier a handover waits on.
 */
export function useDraftSaver(
  socket: RelaySocket,
  projectId: string,
  sessionId: SessionId | null,
  fail: (failure: unknown) => void,
  read: { readonly draftText: string; readonly draftRevision?: number | undefined } | null,
) {
  const channel = draftChannel(socket, projectId);
  // only the read that fills the box: a later one may hold text the box never showed
  const observed = useRef<SessionId | null>(null);
  // leaving the chat (or the screen) saves its waiting draft at once
  useEffect(
    () => () => {
      observed.current = null;
      channel.leave(sessionId);
    },
    [sessionId, channel],
  );
  useEffect(() => {
    if (read === null) observed.current = null;
    else if (sessionId !== null && observed.current !== sessionId) {
      observed.current = sessionId;
      channel.observe(sessionId, read.draftRevision, read.draftText);
    }
  }, [channel, sessionId, read]);
  const change = useCallback(
    (text: string) => {
      if (sessionId !== null) channel.change(sessionId, text, fail);
    },
    [channel, sessionId, fail],
  );
  const drop = useCallback(() => {
    if (sessionId !== null) channel.drop(sessionId);
  }, [channel, sessionId]);
  const sent = useCallback(
    (text: string) => {
      if (sessionId !== null) channel.sent(sessionId, text).catch(fail);
    },
    [channel, sessionId, fail],
  );
  const recovery = useSyncExternalStore(channel.subscribe, () => (sessionId === null ? null : channel.recovery(sessionId)));
  const transfer = useMemo<DraftTransfer>(
    () => ({
      recovery,
      restore: (text) => void (sessionId !== null && channel.restore(sessionId, text).catch(fail)),
      discard: () => (sessionId === null ? null : channel.discard(sessionId)),
      block: (blocker) => void (sessionId !== null && channel.block(sessionId, blocker)),
    }),
    [channel, sessionId, recovery, fail],
  );
  const flushDrafts = useCallback(async () => (sessionId === null ? null : channel.flush(sessionId)), [channel, sessionId]);
  return { change, drop, sent, transfer, flushDrafts };
}

const SENT_HISTORY = 50;
/**
 * What the owner sent into chat `sessionId`, newest first: read once as it opens (`chat.sentHistory`), then added to as
 * they send. A message sent while the read is under way is kept over what it reads.
 */
export function useSentHistory(socket: RelaySocket, projectId: string, sessionId: SessionId | null, fail: (failure: unknown) => void) {
  const [kept, setKept] = useState<{ readonly chat: SessionId | null; readonly messages: readonly string[] }>({ chat: null, messages: [] });
  // what was sent into a chat since its history was last read, newest first
  const sent = useRef<{ chat: SessionId | null; messages: readonly string[] }>({ chat: null, messages: [] });
  useEffect(() => {
    if (sessionId === null) return undefined;
    // a new chat's first message may be added before this runs, so only another chat's is forgotten
    if (sent.current.chat !== sessionId) sent.current = { chat: sessionId, messages: [] };
    let live = true;
    socket.call('chat.sentHistory', { sessionId, limit: SENT_HISTORY }, projectId).then(
      ({ messages }) => {
        if (!live) return;
        const since = sent.current.messages;
        sent.current = { chat: sessionId, messages: [] };
        setKept({ chat: sessionId, messages: withSent(since, messages) });
      },
      (failure: unknown) => live && fail(failure),
    );
    return () => void (live = false);
  }, [socket, projectId, sessionId, fail]);
  const add = useCallback((chat: SessionId, text: string) => {
    const now = sent.current;
    sent.current = { chat, messages: [text, ...(now.chat === chat ? now.messages : [])].slice(0, SENT_HISTORY) };
    setKept((shown) => ({ chat, messages: [text, ...(shown.chat === chat ? shown.messages : [])].slice(0, SENT_HISTORY) }));
  }, []);
  return { messages: kept.chat === sessionId && sessionId !== null ? kept.messages : NO_MESSAGES, add };
}

/** `since` (sent while `read` was being read, newest first) over `read`, unless `read` already starts with them. */
const withSent = (since: readonly string[], read: readonly string[]): readonly string[] =>
  (since.every((text, index) => read[index] === text) ? read : [...since, ...read]).slice(0, SENT_HISTORY);

const NO_MESSAGES: readonly string[] = [];

/**
 * Puts chat `chat`'s saved draft in the box once it is read, unless something is typed there already. Changing chat
 * empties the box (its draft is already being saved) and calls `onLeave`, except when a new chat opens on the message
 * being sent (`openedBySend`): that keeps the box until the send clears it, and puts no draft back.
 */
function useKeptDraft(chat: SessionId | null, savedDraft: string | null, sending: boolean, openedBySend: SessionId | null | undefined, putSaved: (saved: string) => void, onLeave: () => void) {
  const shown = useRef<{ chat: SessionId | null; restored: boolean }>({ chat, restored: false });
  useEffect(() => {
    if (shown.current.chat === chat) return;
    const keepsBox = shown.current.chat === null && sending && chat !== null && chat === openedBySend;
    if (!keepsBox) onLeave();
    shown.current = { chat, restored: keepsBox };
    // only the chat changing empties the box; the rest is read as it is then
  }, [chat]);
  useEffect(() => {
    if (shown.current.restored || savedDraft === null) return;
    shown.current.restored = true;
    putSaved(savedDraft);
  }, [chat, savedDraft]);
}

/**
 * Up in an empty box steps back through `history` (newest first), and on through it from the message's first line;
 * Down, from its last line, steps forward, and past the newest empties the box again. Typing stops stepping; an arrow
 * with a modifier key is left to the box.
 * `onKey` answers whether it took the key.
 */
function useRecall(history: readonly string[], text: string, setText: (text: string) => void) {
  const [at, setAt] = useState<number | null>(null);
  const onKey = (event: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    // a modified arrow selects text or moves by word or line: never the recall's
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return false;
    const box = event.currentTarget;
    const onFirstLine = !box.value.slice(0, box.selectionStart).includes('\n');
    const onLastLine = !box.value.slice(box.selectionEnd).includes('\n');
    const next = recallStep(event.key, at, at === null ? text === '' : onFirstLine, onLastLine);
    if (next === undefined || (next !== null && next >= history.length)) return false;
    event.preventDefault();
    setAt(next);
    setText(next === null ? '' : (history[next] ?? ''));
    return true;
  };
  return { onKey, reset: () => setAt(null) };
}

/**
 * Where a key moves the recall (`at`, null when not stepping): an index into the history, null for the empty box, or
 * undefined when the key is not the recall's. `canGoBack` is an empty box, or the caret on the first line while stepping.
 */
function recallStep(key: string, at: number | null, canGoBack: boolean, onLastLine: boolean): number | null | undefined {
  if (key === 'ArrowUp' && canGoBack) return (at ?? -1) + 1;
  if (key === 'ArrowDown' && at !== null && onLastLine) return at === 0 ? null : at - 1;
  return undefined;
}

interface QueuedBarProps {
  readonly queued: readonly QueuedMessage[];
  /** Rewrites a queued message; its editor stays open, with what was typed, if this fails. */
  readonly onEdit: (turnId: number, text: string) => Promise<unknown>;
  readonly onRemove: (turnId: number) => void;
  /** Takes a queued message out of the queue and back to the composer. */
  readonly onRewind: (turnId: number) => void;
  /** Makes a queued message a steer: it interrupts the reply and is taken next. */
  readonly onSteerNow: (turnId: number) => void;
}

/** The messages waiting while Lead replies, one compact row each, with Edit, Return to composer, Remove and Steer now; nothing while none wait. */
export function QueuedBar({ queued, onEdit, onRemove, onRewind, onSteerNow }: QueuedBarProps) {
  const [editing, setEditing] = useState<{ readonly turnId: number; readonly text: string } | null>(null);
  const [saving, setSaving] = useState(false);
  if (queued.length === 0) return null;
  const save = () => {
    if (editing === null || editing.text.trim() === '' || saving) return;
    const { turnId } = editing;
    const saved = editing.text.trim();
    setSaving(true);
    onEdit(turnId, saved).then(
      () => {
        setSaving(false);
        setEditing((now) => (now?.turnId === turnId && now.text.trim() === saved ? null : now));
      },
      () => setSaving(false), // the screen says why; the editor keeps what was typed
    );
  };
  return (
    <section aria-label="Queued" className="small flex flex-col gap-1 rounded-lg border border-border bg-card p-2">
      <h2 className="relay-overline px-1 text-muted-foreground">Queued · {queued.length}</h2>
      {/* The padding holds the buttons' 44px touch areas, which would otherwise make a short queue scroll; the margin cancels it. */}
      <ul className="scrollbar-none -my-1.5 flex max-h-40 flex-col gap-1 overflow-x-hidden overflow-y-auto py-1.5">
        {queued.map((message) => {
          const draft = editing?.turnId === message.turnId ? editing : null;
          return draft !== null ? (
            <li key={message.turnId} className="flex flex-col gap-1.5">
              <Textarea
                aria-label="Edit queued message"
                rows={1}
                autoFocus
                value={draft.text}
                onChange={(event) => setEditing({ turnId: message.turnId, text: event.target.value })}
                onKeyDown={(event) => {
                  if (event.key === 'Escape') setEditing(null);
                  if (event.key !== 'Enter' || event.shiftKey) return;
                  event.preventDefault();
                  save();
                }}
                className="max-h-32 min-h-9 resize-none"
              />
              <div className="flex justify-end gap-1">
                <Button size="sm" variant="ghost" onClick={() => setEditing(null)}>
                  Cancel
                </Button>
                <Button size="sm" variant="primary" disabled={saving || draft.text.trim() === ''} onClick={save}>
                  Save
                </Button>
              </div>
            </li>
          ) : (
            <li key={message.turnId} className="flex min-w-0 items-center gap-1">
              {message.steer && <Badge>Steer</Badge>}
              <span className="min-w-0 flex-1 truncate px-1" title={message.text}>
                {message.text}
              </span>
              {message.attachments.length > 0 && <span className="caption shrink-0 text-muted-foreground">+{message.attachments.length}</span>}
              <IconButton icon="pen-line" label="Edit" size="sm" onClick={() => setEditing({ turnId: message.turnId, text: message.text })} />
              {!message.steer && <IconButton icon="zap" label="Steer now" size="sm" onClick={() => onSteerNow(message.turnId)} />}
              <IconButton icon="undo-2" label="Return to composer" size="sm" onClick={() => onRewind(message.turnId)} />
              <IconButton icon="x" label="Remove" size="sm" onClick={() => onRemove(message.turnId)} />
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** Text on its way to the box, for one render: a box drawn again later (back from an archived chat) must not take it twice. */
export function useRewound() {
  const [rewound, setRewound] = useState<RewoundMessage | null>(null);
  // the box's own effect has run by now; text given meanwhile is kept for the next render
  useEffect(() => {
    if (rewound !== null) setRewound((now) => (now === rewound ? null : now));
  }, [rewound]);
  return [rewound, setRewound] as const;
}

/** The composer's `@` picker searching this project's roadmap. */
export function useMentionSource(socket: RelaySocket, projectId: string): MentionSource {
  return useMemo(
    () => ({ projectId, search: (query: string) => socket.call('roadmap.search', { query }, projectId).then(({ candidates }) => candidates) }),
    [socket, projectId],
  );
}

/**
 * What the Queued bar's rows do in this chat. Each change is answered by the `chat` stream carrying the new queue, so
 * the bar is drawn from the stream alone; a failure is shown, and an edit's failure keeps its editor open.
 */
export function useQueueActions(socket: RelaySocket, projectId: string, sessionId: SessionId | null, fail: (failure: unknown) => void, clear: () => void, restore: (chat: SessionId, message: RewoundMessage) => void) {
  return useMemo(
    () => ({
      edit: async (turnId: number, text: string) => {
        if (sessionId === null) return;
        clear();
        try {
          await socket.call('chat.queue', { op: 'edit', sessionId, turnId, text }, projectId);
        } catch (failure) {
          fail(failure);
          throw failure;
        }
      },
      remove: (turnId: number) => {
        if (sessionId === null) return;
        clear();
        socket.call('chat.queue', { op: 'remove', sessionId, turnId }, projectId).catch(fail);
      },
      rewind: (turnId: number) => {
        if (sessionId === null) return;
        clear();
        socket.call('chat.rewind', { sessionId, turnId }, projectId).then(({ text }) => restore(sessionId, { text }), fail);
      },
      steerNow: (turnId: number) => {
        if (sessionId === null) return;
        clear();
        socket.call('chat.queue', { op: 'steerNow', sessionId, turnId }, projectId).catch(fail);
      },
    }),
    [socket, projectId, sessionId, fail, clear, restore],
  );
}
