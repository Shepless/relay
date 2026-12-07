import type { MilestoneId, SliceId } from '@relay-v3/contract';
import { ArrowDown, Loader2, Paperclip, Sparkles } from 'lucide-react';
import { memo, useCallback, useMemo, useRef, useState } from 'react';
import { Button } from '../ui/button';
import { VirtualList, type VirtualListHandle } from '../ui/virtual-list';
import { ApprovalCard, type WizardQuestion } from './ApprovalCard';
import type { Upload } from './attachments';
import { groupExchanges, type ActivityItem, type ChatItem, type Exchange, type ExchangeEntry, type QuestionItem } from './chat-exchanges';
import type { ChatCard, ModelRoute } from './chat-text';
import { ChatMarkdown } from './ChatMarkdown';
import { ActivityDivider, WorkGroup } from './ChatWork';
import { FileCard } from './FileCard';
import { HandoffCard, ReleaseCard, ReplanCard } from './InlineCard';
import { SliceCard } from './SliceCard';

/** What the feed's cards do, given by the screen that knows the chat and the project. */
export interface ChatActions {
  readonly answer: (answers: Readonly<Record<string, string>>) => Promise<unknown>;
  readonly loadSlicePlan: (sliceId: SliceId) => Promise<string>;
  readonly release: (milestoneId: MilestoneId) => Promise<unknown>;
  readonly move: (route: ModelRoute) => Promise<unknown>;
  readonly upload: Upload;
  /** The file route's URL for a project file, by its path from the project's root. */
  readonly fileUrl: (path: string) => string;
}

interface ChatFeedProps {
  readonly items: readonly ChatItem[];
  /** Lead is replying: the newest exchange shows it even before its first item arrives. */
  readonly running: boolean;
  /** The decisions the server still treats as open (the `needs` view); null until read. Any other decision card is answered. */
  readonly openNeeds: ReadonlySet<string> | null;
  readonly actions: ChatActions;
}

/**
 * What the owner did on a card in this feed, by a key stable for the card, so a row scrolled out of view and back still
 * shows it. Only a hint for what was just done: whether a card can still be acted on comes from the server (decisions,
 * questions) or from the chat (a release or handoff is offered only in Lead's newest answer), never from this.
 */
type Resolved = Readonly<Record<string, string>>;

interface FeedContext {
  readonly newestAnswer: number | undefined;
  readonly openNeeds: ReadonlySet<string> | null;
  readonly resolved: Resolved;
  readonly onResolve: (key: string, choice: string) => void;
  readonly actions: ChatActions;
}

/**
 * The chat as one row per exchange, virtualized: a 10,000-item thread draws only the exchanges in view, and follows the
 * end. Scrolled up, a "Scroll to latest" button floats above the composer, marked once anything new arrives.
 */
export function ChatFeed({ items, running, openNeeds, actions }: ChatFeedProps) {
  const [resolved, setResolved] = useState<Resolved>({});
  const onResolve = useCallback((key: string, choice: string) => setResolved((all) => ({ ...all, [key]: choice })), []);
  const grouped = useRef<readonly Exchange[]>([]);
  const exchanges = useMemo(() => (grouped.current = groupExchanges(items, grouped.current)), [items]);
  const newestAnswer = useMemo(() => items.findLast((item) => item.kind === 'assistant_message')?.id, [items]);
  const context = useMemo<FeedContext>(() => ({ newestAnswer, openNeeds, resolved, onResolve, actions }), [newestAnswer, openNeeds, resolved, onResolve, actions]);
  const lastKey = exchanges.at(-1)?.key;
  const list = useRef<VirtualListHandle>(null);
  // The items as they were when the reader scrolled up (null at the end): any newer items are unread.
  const [leftAt, setLeftAt] = useState<readonly ChatItem[] | null>(null);
  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <VirtualList
        ref={list}
        label="Chat"
        className="min-h-0 flex-1"
        followEnd
        onAtEndChange={(atEnd) => setLeftAt(atEnd ? null : items)}
        items={exchanges}
        estimateSize={160}
        getKey={(exchange) => exchange.key}
        renderItem={(exchange) => (
          <div className="mx-auto w-full max-w-3xl px-4 py-4 md:px-6">
            <ExchangeView exchange={exchange} live={exchange.streaming || (running && exchange.key === lastKey)} context={context} />
          </div>
        )}
      />
      {leftAt !== null && <ScrollToLatest unread={leftAt !== items} onClick={() => list.current?.scrollToEnd()} />}
    </div>
  );
}

/** A round down-arrow centred at the foot of the feed, just above the composer; a dot marks what arrived while scrolled up. */
function ScrollToLatest({ unread, onClick }: { readonly unread: boolean; readonly onClick: () => void }) {
  return (
    <Button variant="outline" size="icon" aria-label="Scroll to latest" title="Scroll to latest" onClick={onClick} className="absolute bottom-3 left-1/2 size-9 -translate-x-1/2 rounded-full bg-background shadow-md">
      <ArrowDown />
      {unread && <span aria-label="New messages" role="status" className="absolute -top-0.5 -right-0.5 size-2.5 rounded-full bg-primary ring-2 ring-background" />}
    </Button>
  );
}

const ExchangeView = memo(function ExchangeView({ exchange, live, context }: { readonly exchange: Exchange; readonly live: boolean; readonly context: FeedContext }) {
  const replied = exchange.entries.length > 0 || live;
  return (
    <article className="flex flex-col gap-4">
      {exchange.prompt !== null && <Prompt text={exchange.prompt.text} attachments={exchange.prompt.attachments} />}
      {replied && (
        <div className="flex flex-col gap-2.5">
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <span className="flex size-5 items-center justify-center rounded-md bg-primary/15 text-primary">
              <Sparkles className="size-3" />
            </span>
            <span className="font-medium text-foreground">Lead</span>
            {live && <Loader2 aria-label="Replying" className="size-3 animate-spin" />}
          </div>
          {exchange.entries.map((entry, index) => (
            <Entry key={`${entry.type}:${entry.key}`} entry={entry} live={live && index === exchange.entries.length - 1} context={context} />
          ))}
        </div>
      )}
    </article>
  );
});

/** The owner's message: right-aligned, with the files it carried. */
function Prompt({ text, attachments }: { readonly text: string; readonly attachments: readonly string[] }) {
  return (
    <div className="flex flex-col items-end gap-1.5">
      <div className="max-w-[85%] rounded-2xl rounded-br-md bg-secondary px-4 py-2.5 text-sm leading-relaxed break-words whitespace-pre-wrap">{text}</div>
      {attachments.length > 0 && (
        <div className="flex max-w-[85%] flex-wrap justify-end gap-1.5">
          {attachments.map((path) => (
            <span key={path} className="inline-flex max-w-full items-center gap-1 rounded-md border px-2 py-0.5 text-xs text-muted-foreground">
              <Paperclip className="size-3 shrink-0" /> <span className="truncate">{path.split('/').at(-1)}</span>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

/** One entry of an exchange; `live` only for the last entry of a live exchange, as the turn has moved past the others. */
function Entry({ entry, live, context }: { readonly entry: ExchangeEntry; readonly live: boolean; readonly context: FeedContext }) {
  switch (entry.type) {
    case 'work':
      return <WorkGroup items={entry.items} live={live} />;
    case 'activity':
      return isShownFile(entry.item) ? <FileCard shown={entry.item.text} fileUrl={context.actions.fileUrl} /> : <ActivityDivider item={entry.item} />;
    case 'questions':
      return <Questions items={entry.items} context={context} resolveKey={`q:${entry.key}`} />;
    case 'answer':
      return (
        <ChatMarkdown
          text={entry.item.text}
          streaming={live}
          renderCard={(card, index) => <InlineChatCard card={card} newest={entry.item.id === context.newestAnswer} resolveKey={`${entry.item.id}:${index}`} context={context} />}
        />
      );
  }
}

/** A file Lead showed the owner (`show_file`): a notice naming its path, drawn as a card that opens it. */
const isShownFile = (item: ActivityItem): item is Extract<ActivityItem, { kind: 'notice' }> => item.kind === 'notice' && item.noticeKind === 'show_file';

/**
 * Questions Lead asked through its tools: open until each is answered in the chat. Each answer is sent under its
 * question's title, since the engine hands Lead every answer as `<key>\n<answer>`.
 */
function Questions({ items, context, resolveKey }: { readonly items: readonly QuestionItem[]; readonly context: FeedContext; readonly resolveKey: string }) {
  const questions = useMemo<WizardQuestion[]>(
    () => items.map((item) => ({ key: item.title || String(item.id), title: item.title, options: item.options.map((option) => ({ label: option.label, description: '' })) })),
    [items],
  );
  const open = items.some((item) => item.answer === null && item.state === 'open');
  const answered = items.flatMap((item) => (item.answer === null ? [] : [item.answer])).join(' · ');
  return (
    <ApprovalCard
      questions={questions}
      open={open}
      resolved={context.resolved[resolveKey] ?? (open ? undefined : answered)}
      onResolved={(summary) => context.onResolve(resolveKey, summary)}
      answer={context.actions.answer}
      upload={context.actions.upload}
    />
  );
}

function InlineChatCard({ card, newest, resolveKey, context }: { readonly card: ChatCard; readonly newest: boolean; readonly resolveKey: string; readonly context: FeedContext }) {
  const { actions, openNeeds } = context;
  const resolved = context.resolved[resolveKey];
  const onResolved = (choice: string) => context.onResolve(resolveKey, choice);
  switch (card.type) {
    case 'slice':
      return <SliceCard card={card} loadPlan={actions.loadSlicePlan} />;
    case 'decision':
      return (
        <ApprovalCard
          questions={[{ key: card.id, title: card.question, options: card.options }]}
          open={openNeeds === null ? null : openNeeds.has(card.id)}
          resolved={resolved}
          onResolved={onResolved}
          answer={actions.answer}
          upload={actions.upload}
        />
      );
    case 'replan':
      return <ReplanCard card={card} />;
    case 'release':
      return <ReleaseCard card={card} live={newest} resolved={resolved} onResolved={onResolved} release={actions.release} />;
    case 'handoff':
      return <HandoffCard card={card} live={newest} resolved={resolved} onResolved={onResolved} move={actions.move} />;
  }
}
