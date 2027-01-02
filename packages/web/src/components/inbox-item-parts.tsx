import type { InboxItem } from '@relay-v3/contract';
import { useCallback, useEffect, useState } from 'react';
import { useTransport } from '../transport/react';
import { uploadFile } from '../transport/uploads';
import { ApprovalCard, wizardQuestion } from './ApprovalCard';
import type { QuestionItem } from './chat-exchanges';
import type { InboxButton } from './inbox-actions';
import { Skeleton } from './relay/Extras';
import { OwnerSurface } from './relay/OwnerSurface';
import type { RenderedSurface } from '@relay-v3/contract';
import { describeSurface } from '../transport/error';

export function inlineCardIdOf(item: InboxItem): number | null {
  if ((item.kind !== 'question' && item.kind !== 'approval') || item.sessionId === undefined || item.releaseId !== undefined) return null;
  const id = Number(item.entityId);
  return Number.isSafeInteger(id) ? id : null;
}

/** True for a button that answers its question card where it is listed. */
export const answersInline = (item: InboxItem, { verb, cardId }: InboxButton): boolean =>
  (verb === 'answer' || verb === 'approve' || verb === 'request_changes') && cardId !== undefined && item.sessionId !== undefined;

interface InlineAnswerProps {
  readonly projectId: string;
  readonly item: InboxItem;
  /** The card to answer. */
  readonly cardId: number;
  readonly onAnswered?: (answer: string) => void;
}

/** The very card an item stands for, read from its chat when opened, so an answer is bound to its own id. */
export function InlineAnswer(props: InlineAnswerProps) {
  const { cardId, item } = props;
  return <AnswerCard key={JSON.stringify([cardId, item.sessionId, item.occurrence])} {...props} />;
}

function AnswerCard({ projectId, item, cardId, onAnswered }: InlineAnswerProps) {
  const socket = useTransport();
  const sessionId = item.sessionId!;
  const { ordinal } = item;
  const [card, setCard] = useState<{ readonly question: QuestionItem | null } | { readonly surface: RenderedSurface } | null>(null);
  const [sent, setSent] = useState<string | undefined>(undefined);
  useEffect(() => {
    let current = true;
    socket.call('chat.transcript', ordinal === undefined ? { sessionId } : { sessionId, around: ordinal }, projectId).then(
      ({ items = [] }) => {
        const found = items.find((each): each is QuestionItem => each.kind === 'question' && each.id === cardId);
        if (current) setCard({ question: found ?? null });
      },
      (failure: unknown) => current && setCard({ surface: describeSurface(failure) }),
    );
    return () => {
      current = false;
    };
  }, [socket, projectId, sessionId, cardId, ordinal]);
  const upload = useCallback((file: File) => uploadFile(projectId, file), [projectId]);
  if (card === null) return <Skeleton className="h-16 w-full" />;
  if ('surface' in card) return <OwnerSurface variant="inline" surface={card.surface} />;
  const question = card.question;
  if (question === null || question.binding?.kind === 'release') return <p className="caption text-muted-foreground">Open the chat to answer this one.</p>;
  return (
    <div className="min-w-0">
      <ApprovalCard
        questions={[wizardQuestion(question)]}
        open={question.state === 'open' && question.answer === null}
        settledExternally={question.state === 'settled'}
        skipped={question.state === 'skipped'}
        resolved={sent ?? question.answer ?? undefined}
        onResolved={(answer) => {
          setSent(answer);
          onAnswered?.(answer);
        }}
        answer={(answers) => socket.call('chat.send', { kind: 'answer', sessionId, answers: { ...answers }, cardIds: [question.id], leaveOthers: true }, projectId)}
        upload={upload}
      />
    </div>
  );
}
