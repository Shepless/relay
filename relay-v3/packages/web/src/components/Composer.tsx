import { ArrowUp, Paperclip, Square } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Button } from '../ui/button';
import { cn } from '../ui/cn';
import { Textarea } from '../ui/textarea';
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip';
import { AttachmentChips, useAttachments, useFileDrop, useFilePicker, type Upload } from './attachments';

interface ComposerProps {
  /** Lead is replying: with nothing typed, Stop takes Send's place; a typed message steers the reply. */
  readonly running: boolean;
  /** Sends the message; the box and its files are cleared only once it resolves, and kept if it fails. */
  readonly onSend: (text: string, attachments: readonly string[]) => Promise<unknown>;
  readonly onStop: () => void;
  readonly upload: Upload;
  /** The model and effort pill, in the toolbar. */
  readonly picker: ReactNode;
  /** A notice above the toolbar: a model or effort picked mid-thread, waiting for Start fresh. */
  readonly notice: ReactNode;
}

/** The message box pinned under the feed: Enter sends, Shift + Enter adds a line; files picked or dropped on it upload as chips. */
export function Composer({ running, onSend, onStop, upload, picker, notice }: ComposerProps) {
  const [text, setText] = useState('');
  const attachments = useAttachments(upload);
  const files = useFilePicker(attachments.add);
  const drop = useFileDrop(attachments.add);
  const [sending, setSending] = useState(false);
  const typed = text.trim() !== '';
  const canSend = typed && !attachments.uploading && !sending;
  const submit = () => {
    if (!canSend) return;
    const message = text.trim();
    setSending(true);
    onSend(message, attachments.paths).then(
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
        <div
          className={cn(
            'flex flex-col rounded-xl border bg-card shadow-sm transition-[color,box-shadow] focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/50',
            drop.highlight,
          )}
        >
          <AttachmentChips attachments={attachments} className="px-3 pt-3" />
          <Textarea
            aria-label="Message Lead"
            placeholder={running ? 'Steer Lead…' : 'Message Lead…'}
            rows={1}
            value={text}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' || event.shiftKey) return;
              event.preventDefault();
              submit();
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
            {running && !typed ? (
              <Button size="icon" variant="secondary" className="size-8 rounded-full" aria-label="Stop" onClick={onStop}>
                <Square className="size-3 fill-current" />
              </Button>
            ) : (
              <Button size="icon" className="size-8 rounded-full" aria-label={running ? 'Steer' : 'Send'} disabled={!canSend} onClick={submit}>
                <ArrowUp />
              </Button>
            )}
          </div>
        </div>
        <p className="hidden px-1 text-xs text-muted-foreground sm:block">Enter to send · Shift + Enter for a new line</p>
      </div>
    </div>
  );
}
