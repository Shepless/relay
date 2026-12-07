import type { MilestoneId, RpcOutput, SliceId } from '@relay-v3/contract';
import { Brain, ChevronRight, Loader2, Sparkles, Wrench } from 'lucide-react';
import { memo, useCallback, useMemo, useState, type ReactNode } from 'react';
import { cn } from '../ui/cn';
import { VirtualList } from '../ui/virtual-list';
import { ApprovalCard } from './ApprovalCard';
import type { Upload } from './attachments';
import { parseTurn, type ChatBlock, type ChatCard, type ModelRoute } from './chat-text';
import { HandoffCard, ReleaseCard, ReplanCard } from './InlineCard';
import { SliceCard } from './SliceCard';

export type ChatTurn = RpcOutput<'chat.transcript'>['turns'][number];

/** What the feed's cards do, given by the screen that knows the chat and the project. */
export interface ChatActions {
  readonly answer: (answers: Readonly<Record<string, string>>) => Promise<unknown>;
  readonly loadSlicePlan: (sliceId: SliceId) => Promise<string>;
  readonly release: (milestoneId: MilestoneId) => Promise<unknown>;
  readonly move: (route: ModelRoute) => Promise<unknown>;
  readonly upload: Upload;
}

interface ChatFeedProps {
  readonly turns: readonly ChatTurn[];
  /** Lead is still replying: the last agent turn shows a spinner. */
  readonly running: boolean;
  /** The decisions the server still treats as open (the `needs` view); null until read. Any other decision card is answered. */
  readonly openNeeds: ReadonlySet<string> | null;
  readonly actions: ChatActions;
}

/**
 * What the owner did on a card in this feed, by `<turn id>:<block index>`, so a row scrolled out of view and back still
 * shows it. Only a hint for what was just done: whether a card can still be acted on comes from the server (decisions)
 * or from the chat (a release or handoff is offered only in Lead's newest turn), never from this.
 */
type Resolved = Readonly<Record<string, string>>;

/** The chat, virtualized: a 10,000-turn thread draws only the turns in view, and follows the end as turns arrive. */
export function ChatFeed({ turns, running, openNeeds, actions }: ChatFeedProps) {
  const [resolved, setResolved] = useState<Resolved>({});
  const resolve = useCallback((key: string, choice: string | undefined) => {
    setResolved((all) => {
      const next = { ...all };
      if (choice === undefined) delete next[key];
      else next[key] = choice;
      return next;
    });
  }, []);
  const lastId = turns.at(-1)?.id;
  const newestAgentId = turns.findLast((turn) => turn.author === 'agent')?.id;
  return (
    <VirtualList
      label="Chat"
      className="min-h-0 flex-1"
      followEnd
      items={turns}
      estimateSize={96}
      getKey={(turn) => turn.id}
      renderItem={(turn) => (
        <div className="mx-auto w-full max-w-3xl px-4 py-3 md:px-6">
          <TurnView
            turn={turn}
            streaming={running && turn.id === lastId}
            newest={turn.id === newestAgentId}
            openNeeds={openNeeds}
            resolved={resolved}
            onResolve={resolve}
            actions={actions}
          />
        </div>
      )}
    />
  );
}

interface TurnViewProps {
  readonly turn: ChatTurn;
  readonly streaming: boolean;
  /** Lead's newest turn: the only one whose release and handoff cards can still be acted on. */
  readonly newest: boolean;
  readonly openNeeds: ReadonlySet<string> | null;
  readonly resolved: Resolved;
  readonly onResolve: (key: string, choice: string | undefined) => void;
  readonly actions: ChatActions;
}

const TurnView = memo(function TurnView(props: TurnViewProps) {
  const { turn } = props;
  if (turn.author === 'owner') {
    return (
      <div className="flex justify-end">
        <div className="max-w-[85%] rounded-2xl rounded-br-md bg-secondary px-4 py-2.5 text-sm leading-relaxed break-words whitespace-pre-wrap">{turn.text}</div>
      </div>
    );
  }
  if (turn.author === 'system') {
    return (
      <div className="flex items-center gap-3 text-xs text-muted-foreground">
        <span className="h-px flex-1 bg-border" />
        <span className="max-w-[80%] text-center break-words">{turn.text}</span>
        <span className="h-px flex-1 bg-border" />
      </div>
    );
  }
  return <AgentTurn {...props} />;
});

function AgentTurn({ turn, streaming, newest, openNeeds, resolved, onResolve, actions }: TurnViewProps) {
  const blocks = useMemo(() => parseTurn(turn.text), [turn.text]);
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        <span className="flex size-5 items-center justify-center rounded-md bg-primary/15 text-primary">
          <Sparkles className="size-3" />
        </span>
        <span className="font-medium text-foreground">Lead</span>
        {streaming && <Loader2 aria-label="Replying" className="size-3 animate-spin" />}
      </div>
      <div className="flex min-w-0 flex-col gap-3 text-sm leading-relaxed break-words">
        {blocks.map((block, index) => {
          const key = `${turn.id}:${index}`;
          return <Block key={key} block={block} newest={newest} openNeeds={openNeeds} resolved={resolved[key]} onResolve={(choice) => onResolve(key, choice)} actions={actions} />;
        })}
      </div>
    </div>
  );
}

interface BlockProps {
  readonly block: ChatBlock;
  readonly newest: boolean;
  readonly openNeeds: ReadonlySet<string> | null;
  readonly resolved: string | undefined;
  readonly onResolve: (choice: string | undefined) => void;
  readonly actions: ChatActions;
}

function Block({ block, ...rest }: BlockProps) {
  switch (block.kind) {
    case 'text':
      return <Prose text={block.text} />;
    case 'code':
      return <pre className="overflow-x-auto rounded-md border bg-muted px-3 py-2.5 font-mono text-xs leading-relaxed">{block.text}</pre>;
    case 'thinking':
      return (
        <Expandable icon={<Brain className="size-3.5 shrink-0" />} title="Thinking">
          <p className="mt-1 ml-6 border-l pl-3 text-xs leading-relaxed whitespace-pre-wrap text-muted-foreground">{block.text}</p>
        </Expandable>
      );
    case 'tool':
      return (
        <Expandable icon={<Wrench className="size-3.5 shrink-0" />} title={<span className="font-mono">{block.name}</span>} summary={block.summary}>
          <pre className="mt-1 ml-6 overflow-x-auto rounded-md border bg-muted px-3 py-2 font-mono text-[11px] leading-relaxed text-muted-foreground">{block.detail}</pre>
        </Expandable>
      );
    case 'card':
      return <Card card={block.card} {...rest} />;
  }
}

function Card({ card, newest, openNeeds, resolved, onResolve, actions }: Omit<BlockProps, 'block'> & { readonly card: ChatCard }) {
  switch (card.type) {
    case 'slice':
      return <SliceCard card={card} loadPlan={actions.loadSlicePlan} />;
    case 'decision':
      return <ApprovalCard card={card} open={openNeeds === null ? null : openNeeds.has(card.id)} resolved={resolved} onResolved={onResolve} answer={actions.answer} upload={actions.upload} />;
    case 'replan':
      return <ReplanCard card={card} />;
    case 'release':
      return <ReleaseCard card={card} live={newest} resolved={resolved} onResolved={onResolve} release={actions.release} />;
    case 'handoff':
      return <HandoffCard card={card} live={newest} resolved={resolved} onResolved={onResolve} move={actions.move} />;
  }
}

/** A collapsed row (a thinking block, a tool call) that opens to its detail. */
function Expandable({ icon, title, summary, children }: { readonly icon: ReactNode; readonly title: ReactNode; readonly summary?: string; readonly children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="min-w-0 text-xs">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex max-w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50"
      >
        <ChevronRight className={cn('size-3.5 shrink-0 transition-transform', open && 'rotate-90')} />
        {icon}
        {title}
        {summary !== undefined && summary !== '' && <span className="truncate">{summary}</span>}
      </button>
      {open && children}
    </div>
  );
}

/** Prose: paragraphs split on blank lines, with `inline code`. */
function Prose({ text }: { readonly text: string }) {
  return (
    <>
      {text.split(/\n{2,}/).map((paragraph, index) => (
        <p key={index} className="whitespace-pre-wrap">
          {paragraph.split(/(`[^`\n]+`)/).map((part, at) =>
            part.length > 2 && part.startsWith('`') && part.endsWith('`') ? (
              <code key={at} className="rounded bg-muted px-1.5 py-0.5 font-mono text-[0.85em]">
                {part.slice(1, -1)}
              </code>
            ) : (
              part
            ),
          )}
        </p>
      ))}
    </>
  );
}
