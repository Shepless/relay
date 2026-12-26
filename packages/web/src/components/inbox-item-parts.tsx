import type { InboxItem, RpcOutput } from '@relay-v3/contract';
import { useCallback, useEffect, useState } from 'react';
import { useTransport } from '../transport/react';
import { uploadFile } from '../transport/uploads';
import { ApprovalCard, asQuestionKind } from './ApprovalCard';
import type { useInboxActions } from './inbox-actions';
import { Button } from './relay/Button';
import { Skeleton } from './relay/Extras';
import type { IconName } from './relay/Icon';

/** What the project Inbox and Home's Inbox say alike of one item. */

/** The Check Health card's three choices, in place of the usual ones. Nothing starts unless one is pressed. */
export function CheckChoices({ projectId, actions }: { readonly projectId: string; readonly actions: ReturnType<typeof useInboxActions> }) {
  return (
    <>
      <Button variant="outline" size="sm" onClick={() => actions.fixChecks(projectId)}>Fix it</Button>
      <Button variant="ghost" size="sm" onClick={() => actions.askChecks(projectId)}>Ask Lead</Button>
      <Button variant="ghost" size="sm" onClick={() => actions.snoozeChecks(projectId)}>Not now</Button>
    </>
  );
}

const KIND_ICON: Readonly<Record<string, { readonly name: IconName; readonly tone: string }>> = {
  question: { name: 'message-circle-question', tone: 'text-warning' },
  approval: { name: 'message-circle-question', tone: 'text-warning' },
  slice: { name: 'triangle-alert', tone: 'text-warning' },
  release: { name: 'rocket', tone: 'text-muted-foreground' },
  train: { name: 'rocket', tone: 'text-muted-foreground' },
  completion: { name: 'circle-check', tone: 'text-success' },
  chat: { name: 'message-square', tone: 'text-muted-foreground' },
  trigger: { name: 'zap', tone: 'text-muted-foreground' },
  playbook: { name: 'workflow', tone: 'text-muted-foreground' },
  checks: { name: 'gauge', tone: 'text-muted-foreground' },
};
const OTHER_KIND = { name: 'inbox', tone: 'text-muted-foreground' } as const;

const OPEN_LABEL: Readonly<Record<string, string>> = { release: 'Open release', train: 'Open releases', slice: 'Open build', completion: 'Open build' };

export const kindIcon = ({ kind }: InboxItem) => KIND_ICON[kind] ?? OTHER_KIND;
/** What opening it shows, when its kind says more than "Open". */
export const openLabel = ({ kind }: InboxItem): string | undefined => OPEN_LABEL[kind];
/** True for a card that can be answered where it is listed. */
export const asksOwner = ({ kind, sessionId }: InboxItem): boolean => (kind === 'question' || kind === 'approval') && sessionId !== undefined;

type Question = Extract<NonNullable<RpcOutput<'chat.transcript'>['items']>[number], { kind: 'question' }>;

/** The very card an item stands for, read from its chat when opened, so an answer is bound to its own id. */
export function InlineAnswer({ projectId, item }: { readonly projectId: string; readonly item: InboxItem }) {
  const socket = useTransport();
  const sessionId = item.sessionId!;
  const [card, setCard] = useState<{ readonly question: Question | null } | { readonly failure: string } | null>(null);
  const [sent, setSent] = useState<string | undefined>(undefined);
  useEffect(() => {
    let current = true;
    socket.call('chat.transcript', { sessionId }, projectId).then(
      ({ items = [] }) => {
        const found = items.find((each): each is Question => each.kind === 'question' && String(each.id) === item.entityId);
        if (current) setCard({ question: found ?? null });
      },
      (failure: unknown) => current && setCard({ failure: failure instanceof Error ? failure.message : String(failure) }),
    );
    return () => {
      current = false;
    };
  }, [socket, projectId, sessionId, item.entityId, item.occurrence]);
  const upload = useCallback((file: File) => uploadFile(projectId, file), [projectId]);
  if (card === null) return <Skeleton className="h-16 w-full" />;
  if ('failure' in card) return <p role="alert" className="caption text-destructive wrap-anywhere">{card.failure}</p>;
  const question = card.question;
  // A release is decided on its own live card, and a card further back than the latest page is answered in its chat.
  if (question === null || question.binding?.kind === 'release') return <p className="caption text-muted-foreground">Open the chat to answer this one.</p>;
  const key = question.title || String(question.id);
  return (
    <div className="min-w-0 md:pl-7">
      <ApprovalCard
        questions={[{ key, title: question.title, options: question.options.map((option) => ({ label: option.label, description: '' })), questionKind: asQuestionKind(question.questionKind) }]}
        open={question.state === 'open' && question.answer === null}
        resolved={sent ?? question.answer ?? undefined}
        onResolved={setSent}
        answer={(answers) => socket.call('chat.send', { kind: 'answer', sessionId, answers: { ...answers }, cardIds: [question.id], leaveOthers: true }, projectId)}
        upload={upload}
      />
    </div>
  );
}
