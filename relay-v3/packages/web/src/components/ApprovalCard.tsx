import { Check, CircleAlert, Upload as UploadIcon } from 'lucide-react';
import { useState } from 'react';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { cn } from '../ui/cn';
import { Textarea } from '../ui/textarea';
import { AttachmentChips, useAttachments, useFilePicker, type Attachments, type Upload } from './attachments';
import type { ChatCard } from './chat-text';
import { CardError, InlineCard, useCardAction } from './InlineCard';

interface ApprovalCardProps {
  readonly card: Extract<ChatCard, { type: 'decision' }>;
  /** Whether the server still waits on this decision (the `needs` view); null until that is known, when nothing can be sent. */
  readonly open: boolean | null;
  /** The answer just sent from this card, kept by the feed. */
  readonly resolved: string | undefined;
  readonly onResolved: (choice: string) => void;
  /** Sends the answers to Lead (`chat.send { kind: 'answer' }`). */
  readonly answer: (answers: Readonly<Record<string, string>>) => Promise<unknown>;
  readonly upload: Upload;
}

/**
 * A decision Lead needs from the owner: one click on an option (the first is the default), or a written answer with
 * files dropped or picked beside it. The files' uploaded paths go with the answer under `<id>.files`, one per line.
 */
export function ApprovalCard({ card, open, resolved, onResolved, answer, upload }: ApprovalCardProps) {
  const action = useCardAction();
  const attachments = useAttachments(upload);
  const send = (choice: string) => {
    const answers: Record<string, string> = { [card.id]: choice };
    if (attachments.paths.length > 0) answers[`${card.id}.files`] = attachments.paths.join('\n');
    action.run(() => answer(answers), () => onResolved(choice));
  };
  const decided = resolved !== undefined || open === false;
  const blocked = action.pending || attachments.uploading || open !== true;
  return (
    <InlineCard
      className={cn(!decided && 'border-warning/40')}
      icon={<CircleAlert className={decided ? undefined : 'text-warning'} />}
      badge={decided ? <Badge variant="success">Decided</Badge> : <Badge variant="warning">Needs your decision</Badge>}
    >
      <p className="text-sm font-medium break-words">{card.question}</p>
      {decided ? (
        <Answered choice={resolved} />
      ) : (
        <>
          {card.options.length > 0 && (
            <div className="flex flex-wrap gap-2">
              {card.options.map((option, index) => (
                <Button key={option} variant={index === 0 ? 'default' : 'outline'} size="sm" disabled={blocked} onClick={() => send(option)}>
                  {option}
                </Button>
              ))}
            </div>
          )}
          <AnswerBox attachments={attachments} blocked={blocked} onSend={send} />
        </>
      )}
      <CardError error={action.error} />
    </InlineCard>
  );
}

/** A decision no longer open: what the owner chose here, when it was chosen in this feed. */
function Answered({ choice }: { readonly choice: string | undefined }) {
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm">
      <Check className="size-4 text-success" />
      <span className="min-w-0 break-words">
        {choice === undefined || choice === '' ? (
          'Answered.'
        ) : (
          <>
            You chose <span className="font-medium">{choice}</span>.
          </>
        )}
      </span>
    </div>
  );
}

/** A written answer, with files dropped or picked beside it; files alone are an answer too. */
function AnswerBox({ attachments, blocked, onSend }: { readonly attachments: Attachments; readonly blocked: boolean; readonly onSend: (text: string) => void }) {
  const [text, setText] = useState('');
  const [dragging, setDragging] = useState(false);
  const picker = useFilePicker(attachments.add);
  const written = text.trim();
  return (
    <div
      onDragOver={(event) => {
        event.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={(event) => {
        event.preventDefault();
        setDragging(false);
        attachments.add(Array.from(event.dataTransfer.files));
      }}
      className={cn('flex flex-col gap-2 rounded-md border border-dashed p-2', dragging && 'border-primary bg-primary/5')}
    >
      <Textarea aria-label="Your answer" placeholder="Or write your answer…" value={text} onChange={(event) => setText(event.target.value)} className="min-h-12 resize-none" />
      <AttachmentChips attachments={attachments} />
      <div className="flex flex-wrap items-center gap-2">
        {picker.element}
        <Button variant="ghost" size="sm" onClick={picker.open}>
          <UploadIcon /> Drop files or browse
        </Button>
        <div className="flex-1" />
        <Button size="sm" disabled={blocked || (written === '' && attachments.paths.length === 0)} onClick={() => onSend(written)}>
          Send answer
        </Button>
      </div>
    </div>
  );
}
