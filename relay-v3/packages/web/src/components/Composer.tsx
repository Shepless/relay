import { ArrowUp, Paperclip, Pencil, Square, X, Zap } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { cn } from '../ui/cn';
import { Textarea } from '../ui/textarea';
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip';
import { AttachmentChips, useAttachments, useFileDrop, useFilePicker, type Upload } from './attachments';
import type { QueuedMessage } from './lead-chat-state';

interface ComposerProps {
  /** Lead is replying: Enter queues what is typed, Steer interrupts the reply with it, and with nothing typed Stop takes Queue's place. */
  readonly running: boolean;
  /** Sends the message, as a steer or not; the box and its files are cleared only once it resolves, and kept if it fails. */
  readonly onSend: (text: string, attachments: readonly string[], steer: boolean) => Promise<unknown>;
  readonly onStop: () => void;
  readonly upload: Upload;
  /** The model and effort pill, in the toolbar. */
  readonly picker: ReactNode;
  /** A notice above the toolbar: a model or effort picked mid-thread, waiting for Start fresh. */
  readonly notice: ReactNode;
  /** Above the box: the messages queued while Lead replies. */
  readonly queued: ReactNode;
}

/**
 * The message box pinned under the feed: Enter sends (queues, while Lead replies), Shift + Enter adds a line; files
 * picked or dropped on it upload as chips.
 */
export function Composer({ running, onSend, onStop, upload, picker, notice, queued }: ComposerProps) {
  const [text, setText] = useState('');
  const attachments = useAttachments(upload);
  const files = useFilePicker(attachments.add);
  const drop = useFileDrop(attachments.add);
  const [sending, setSending] = useState(false);
  const typed = text.trim() !== '';
  const canSend = typed && !attachments.uploading && !sending;
  const submit = (steer: boolean) => {
    if (!canSend) return;
    const message = text.trim();
    setSending(true);
    onSend(message, attachments.paths, steer).then(
      () => {
        setSending(false);
        setText((now) => (now.trim() === message ? '' : now));
        attachments.clear();
      },
      () => setSending(false), // the screen says why; what was typed and attached stays for another try
    );
  };
  return (
    <div {...drop.handlers} className="shrink-0 px-3 pb-3 md:px-6 md:pb-5">
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-1.5">
        {queued}
        <div
          className={cn(
            'flex flex-col rounded-xl border bg-card shadow-sm transition-[color,box-shadow] focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/50',
            drop.highlight,
          )}
        >
          <AttachmentChips attachments={attachments} className="px-3 pt-3" />
          <Textarea
            aria-label="Message Lead"
            placeholder={running ? 'Queue a message for Lead…' : 'Message Lead…'}
            rows={1}
            value={text}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' || event.shiftKey) return;
              event.preventDefault();
              submit(false);
            }}
            className="max-h-48 min-h-12 resize-none border-0 bg-transparent px-3.5 pt-3 shadow-none focus-visible:ring-0"
          />
          {notice}
          <div className="flex flex-wrap items-center gap-1 p-2">
            {files.element}
            <Tooltip>
              <TooltipTrigger asChild>
                <Button variant="ghost" size="icon" className="size-8" aria-label="Attach files" onClick={files.open}>
                  <Paperclip />
                </Button>
              </TooltipTrigger>
              <TooltipContent>Attach files</TooltipContent>
            </Tooltip>
            {picker}
            <div className="flex-1" />
            {running && (
              <Button size="sm" variant="outline" className="h-8 rounded-full" disabled={!canSend} onClick={() => submit(true)}>
                <Zap /> Steer
              </Button>
            )}
            {running && !typed ? (
              <Button size="icon" variant="secondary" className="size-8 rounded-full" aria-label="Stop" onClick={onStop}>
                <Square className="size-3 fill-current" />
              </Button>
            ) : (
              <Button size="icon" className="size-8 rounded-full" aria-label={running ? 'Queue' : 'Send'} disabled={!canSend} onClick={() => submit(false)}>
                <ArrowUp />
              </Button>
            )}
          </div>
        </div>
        <p className="hidden px-1 text-xs text-muted-foreground sm:block">
          {running ? 'Enter to queue · Steer to interrupt Lead now · Shift + Enter for a new line' : 'Enter to send · Shift + Enter for a new line'}
        </p>
      </div>
    </div>
  );
}

interface QueuedBarProps {
  readonly queued: readonly QueuedMessage[];
  /** Rewrites a queued message; its editor stays open, with what was typed, if this fails. */
  readonly onEdit: (turnId: number, text: string) => Promise<unknown>;
  readonly onRemove: (turnId: number) => void;
  /** Makes a queued message a steer: it interrupts the reply and is taken next. */
  readonly onSteerNow: (turnId: number) => void;
}

/** The messages waiting while Lead replies, one compact row each, with Edit, Remove and Steer now; nothing while none wait. */
export function QueuedBar({ queued, onEdit, onRemove, onSteerNow }: QueuedBarProps) {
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
    <section aria-label="Queued" className="flex flex-col gap-1 rounded-xl border bg-card/60 p-2 text-sm">
      <h2 className="px-1 text-xs font-medium text-muted-foreground">Queued · {queued.length}</h2>
      <ul className="flex max-h-40 flex-col gap-1 overflow-y-auto">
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
                <Button size="sm" variant="ghost" className="h-7" onClick={() => setEditing(null)}>
                  Cancel
                </Button>
                <Button size="sm" className="h-7" disabled={saving || draft.text.trim() === ''} onClick={save}>
                  Save
                </Button>
              </div>
            </li>
          ) : (
            <li key={message.turnId} className="flex min-w-0 items-center gap-1">
              {message.steer && <Badge variant="info">Steer</Badge>}
              <span className="min-w-0 flex-1 truncate px-1" title={message.text}>
                {message.text}
              </span>
              {message.attachments.length > 0 && <span className="shrink-0 text-xs text-muted-foreground">+{message.attachments.length}</span>}
              <QueuedAction label="Edit" onClick={() => setEditing({ turnId: message.turnId, text: message.text })}>
                <Pencil />
              </QueuedAction>
              {!message.steer && (
                <QueuedAction label="Steer now" onClick={() => onSteerNow(message.turnId)}>
                  <Zap />
                </QueuedAction>
              )}
              <QueuedAction label="Remove" onClick={() => onRemove(message.turnId)}>
                <X />
              </QueuedAction>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function QueuedAction({ label, onClick, children }: { readonly label: string; readonly onClick: () => void; readonly children: ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button variant="ghost" size="icon" className="size-7 shrink-0" aria-label={label} onClick={onClick}>
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}
