import type { InboxItem, RpcOutput } from '@relay-v3/contract';
import { useCallback, useEffect, useState } from 'react';
import { useTransport } from '../transport/react';
import { uploadFile } from '../transport/uploads';
import { ApprovalCard, asQuestionKind } from './ApprovalCard';
import type { InboxButton } from './inbox-actions';
import { Skeleton } from './relay/Extras';

/** What every Inbox says alike of one item. */

/** The buttons the item declares. One from a source that declares none yet can still be answered or opened. */
export function buttonsOf(item: InboxItem): readonly InboxButton[] {
  if (item.actions) return item.actions;
  const asks = (item.kind === 'question' || item.kind === 'approval') && item.sessionId !== undefined;
  const open: InboxButton = { verb: 'open', label: 'Open' };
  return asks ? [{ verb: 'answer', label: item.kind === 'approval' ? 'Review' : 'Answer', cardId: Number(item.entityId) }, open] : [open];
}

/** True for a button that answers its question card where it is listed. */
export const answersInline = (item: InboxItem, { verb, cardId }: InboxButton): boolean =>
  (verb === 'answer' || verb === 'approve' || verb === 'request_changes') && cardId !== undefined && item.sessionId !== undefined;

type Question = Extract<NonNullable<RpcOutput<'chat.transcript'>['items']>[number], { kind: 'question' }>;

interface InlineAnswerProps {
  readonly projectId: string;
  readonly item: InboxItem;
  /** The card to answer. */
  readonly cardId: number;
  readonly onAnswered?: (answer: string) => void;
}

/** The very card an item stands for, read from its chat when opened, so an answer is bound to its own id. */
export function InlineAnswer({ projectId, item, cardId, onAnswered }: InlineAnswerProps) {
  const socket = useTransport();
  const sessionId = item.sessionId!;
  const [card, setCard] = useState<{ readonly question: Question | null } | { readonly failure: string } | null>(null);
  const [sent, setSent] = useState<string | undefined>(undefined);
  useEffect(() => {
    let current = true;
    socket.call('chat.transcript', { sessionId }, projectId).then(
      ({ items = [] }) => {
        const found = items.find((each): each is Question => each.kind === 'question' && each.id === cardId);
        if (current) setCard({ question: found ?? null });
      },
      (failure: unknown) => current && setCard({ failure: failure instanceof Error ? failure.message : String(failure) }),
    );
    return () => {
      current = false;
    };
  }, [socket, projectId, sessionId, cardId, item.occurrence]);
  const upload = useCallback((file: File) => uploadFile(projectId, file), [projectId]);
  if (card === null) return <Skeleton className="h-16 w-full" />;
  if ('failure' in card) return <p role="alert" className="caption text-destructive wrap-anywhere">{card.failure}</p>;
  const question = card.question;
  // A release is decided on its own live card, and a card further back than the latest page is answered in its chat.
  if (question === null || question.binding?.kind === 'release') return <p className="caption text-muted-foreground">Open the chat to answer this one.</p>;
  const key = question.title || String(question.id);
  return (
    <div className="min-w-0">
      <ApprovalCard
        questions={[{ key, title: question.title, options: question.options.map((option) => ({ label: option.label, description: '' })), questionKind: asQuestionKind(question.questionKind) }]}
        open={question.state === 'open' && question.answer === null}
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
