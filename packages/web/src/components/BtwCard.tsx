import { TurnFailure } from './ChatWork';
import type { SessionId } from '@relay-v3/contract';
import { useMemo, type ReactNode } from 'react';
import { useTransport } from '../transport/react';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../ui/collapsible';
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip';
import type { ChatItem, TurnMeta } from './chat-exchanges';
import { ChatMarkdown } from './ChatMarkdown';
import { CopyButton } from './CodeBlock';
import { useChatItems } from './lead-chat-state';
import { Icon, Spinner, type IconName } from './relay/Icon';
import { IconButton } from './relay/Button';

/** A `/btw` side question asked of Lead: its hidden one-shot session (`chat.btw`) and what was asked. */
export interface BtwQuestion {
  readonly parent: SessionId;
  readonly sessionId: SessionId;
  readonly question: string;
}

/** A side question's answer as far as it has come. */
interface BtwAnswer {
  readonly text: string;
  readonly streaming: boolean;
  readonly answering: boolean;
  /** Why it could not be answered, when it could not. */
  readonly failure: string | null;
}

const ANSWERING: ReadonlySet<TurnMeta['state']> = new Set(['queued', 'running']);

/** A side question's answer as its stream carries it: its replies' text, and whether its one turn is still going. */
function answerOf(items: readonly ChatItem[], turns: ReadonlyMap<number, TurnMeta>, caughtUp: boolean, ended: string | null): BtwAnswer {
  const replies = items.flatMap((item) => (item.kind === 'assistant_message' ? [item] : []));
  const text = replies.map((reply) => reply.text).join('\n\n');
  const streaming = replies.some((reply) => reply.streaming);
  const error = items.findLast((item) => item.kind === 'notice' && item.noticeKind === 'error');
  const failure = ended ?? (error?.kind === 'notice' ? error.text : null);
  const turn = [...turns.values()].at(-1);
  // before its turn is reported it is answering, unless a whole answer is already in
  const going = turn === undefined ? !(caughtUp && text !== '' && !streaming) : ANSWERING.has(turn.state);
  return { text, streaming, answering: failure === null && going, failure };
}

/** The answer to side question `sessionId` (none while null), followed live on its `chat` stream. */
export function useBtwAnswer(projectId: string, sessionId: SessionId | null): BtwAnswer {
  const socket = useTransport();
  const { items, turns, caughtUp, ended } = useChatItems(socket, projectId, sessionId);
  return useMemo(() => answerOf(items, turns, caughtUp, ended), [items, turns, caughtUp, ended]);
}

const noCard = (): ReactNode => null;

interface BtwCardProps {
  readonly btw: BtwQuestion;
  readonly answer: BtwAnswer;
  /** Stops the answer being written (`chat.end` on its session). */
  readonly onStop: () => void;
  readonly onRetry: (parent: SessionId, question: string) => Promise<void>;
  /** Closes the card, stopping an answer still being written. */
  readonly onDismiss: () => void;
}

/**
 * Above the composer: Lead's answer to a `/btw` side question, streamed live from its own hidden session and never
 * added to the chat's own context. Dashed so it reads as an aside; folds, and closes with Dismiss or Escape.
 */
export function BtwCard({ btw, answer, onStop, onRetry, onDismiss }: BtwCardProps) {
  return (
    <section
      aria-label="Side question"
      className="rounded-lg border border-dashed border-input bg-card text-sm"
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        onDismiss();
      }}
    >
      <Collapsible defaultOpen>
        <div className="flex min-w-0 items-center gap-1 py-1 pr-1 pl-2">
          <CollapsibleTrigger aria-label="Fold the side question" className="group flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-md px-1 text-left sm:min-h-8">
            <Icon name="chevron-down" size={14} className="text-muted-foreground transition-transform group-data-[state=closed]:-rotate-90" />
            <Icon name="message-square" size={14} className="text-primary" />
            <span className="code shrink-0 text-primary">/btw</span>
            <span className="min-w-0 flex-1 truncate" title={btw.question}>
              {btw.question}
            </span>
          </CollapsibleTrigger>
          {answer.answering ? (
            <CardAction icon="square" label="Stop" onClick={onStop} />
          ) : (
            answer.text !== '' && <CopyButton text={answer.text} label="Copy the answer" />
          )}
          <CardAction icon="x" label="Dismiss (Esc)" onClick={onDismiss} />
        </div>
        <CollapsibleContent className="flex flex-col gap-2 border-t border-dashed px-3 py-2">
          <div className="max-h-64 overflow-y-auto">
            {answer.text !== '' ? (
              <ChatMarkdown text={answer.text} streaming={answer.streaming} renderCard={noCard} />
            ) : answer.answering ? (
              <p role="status" className="caption flex items-center gap-2 text-muted-foreground">
                <Spinner size={14} /> Lead is thinking…
              </p>
            ) : null}
            {answer.failure !== null && (
              <TurnFailure text={answer.failure} onRetry={() => onRetry(btw.parent, btw.question)} />
            )}
          </div>
          <p className="caption text-muted-foreground">Not added to this thread’s context</p>
        </CollapsibleContent>
      </Collapsible>
    </section>
  );
}

/** An icon action on a composer card: 44 px to a finger, compact on a wider screen. */
export function CardAction({ icon, label, onClick, disabled = false }: { readonly icon: IconName; readonly label: string; readonly onClick: () => void; readonly disabled?: boolean }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <IconButton icon={icon} label={label} className="shrink-0" disabled={disabled} onClick={onClick} />
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}
