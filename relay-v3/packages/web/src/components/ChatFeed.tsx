import type { MilestoneId, SliceId } from '@relay-v3/contract';
import { ArrowDown, Loader2, Paperclip, Sparkles } from 'lucide-react';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '../ui/button';
import { VirtualList, type VirtualListHandle } from '../ui/virtual-list';
import { ApprovalCard, type WizardQuestion } from './ApprovalCard';
import type { Upload } from './attachments';
import { groupExchanges, type ActivityItem, type ChatItem, type Exchange, type ExchangeEntry, type QuestionItem, type TurnMeta } from './chat-exchanges';
import type { ChatCard, ModelRoute } from './chat-text';
import { ChatMarkdown, replyFilePaths, type FileLinks } from './ChatMarkdown';
import { ActivityDivider, WorkGroup } from './ChatWork';
import { CopyButton } from './CodeBlock';
import { FileCard, useFileMeta } from './FileCard';
import { FileViewerModal } from './FileViewerModal';
import { HandoffCard, ReleaseCard, ReplanCard } from './InlineCard';
import { ModelSwitchDivider } from './ModelSwitchDivider';
import { ReplyFooter } from './ReplyFooter';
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
  /** Which of `paths` (from the project's root) exist: one batched `chat.files { op: 'exists' }` call. */
  readonly filesExist: (paths: readonly string[]) => Promise<readonly string[]>;
}

interface ChatFeedProps {
  readonly items: readonly ChatItem[];
  /** Each turn's `turnMeta` by turn id: a reply's footer shows the turn it ran on, never the route picked now. */
  readonly turns: ReadonlyMap<number, TurnMeta>;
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
  readonly files: FileLinks;
  /** Asks once which of `paths` exist, skipping any already asked: the answer lands in `files.existing`. */
  readonly checkFiles: (paths: readonly string[]) => void;
}

/** A project file a reply's reference opened, at its line. */
interface OpenedFile {
  readonly path: string;
  readonly line: number | null;
}

/**
 * The chat as one row per exchange, virtualized: a 10,000-item thread draws only the exchanges in view, and follows the
 * end. Scrolled up, a "Scroll to latest" button floats above the composer, marked once anything new arrives.
 */
export function ChatFeed({ items, turns, running, openNeeds, actions }: ChatFeedProps) {
  const [resolved, setResolved] = useState<Resolved>({});
  const onResolve = useCallback((key: string, choice: string) => setResolved((all) => ({ ...all, [key]: choice })), []);
  const grouped = useRef<readonly Exchange[]>([]);
  const exchanges = useMemo(() => (grouped.current = groupExchanges(items, grouped.current)), [items]);
  const newestAnswer = useMemo(() => items.findLast((item) => item.kind === 'assistant_message')?.id, [items]);
  const [opened, setOpened] = useState<OpenedFile | null>(null);
  const { existing, checkFiles } = useFileChecks(actions.filesExist);
  const files = useMemo<FileLinks>(() => ({ existing, openFile: (path, line) => setOpened({ path, line }) }), [existing]);
  const context = useMemo<FeedContext>(
    () => ({ newestAnswer, openNeeds, resolved, onResolve, actions, files, checkFiles }),
    [newestAnswer, openNeeds, resolved, onResolve, actions, files, checkFiles],
  );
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
            <ExchangeView
              exchange={exchange}
              meta={exchange.turnId === null ? undefined : turns.get(exchange.turnId)}
              live={exchange.streaming || (running && exchange.key === lastKey)}
              context={context}
            />
          </div>
        )}
      />
      {leftAt !== null && <ScrollToLatest unread={leftAt !== items} onClick={() => list.current?.scrollToEnd()} />}
      {opened !== null && <OpenedFileViewer key={`${opened.path}:${opened.line ?? ''}`} file={opened} fileUrl={actions.fileUrl} onClose={() => setOpened(null)} />}
    </div>
  );
}

/**
 * Which paths named in the feed's replies exist, kept for the feed's life: each path is asked about once (a failed
 * call forgets its paths, to be asked again), so an exchange scrolled out of view and back asks nothing.
 */
function useFileChecks(filesExist: ChatActions['filesExist']) {
  const [existing, setExisting] = useState<ReadonlySet<string>>(() => new Set());
  const asked = useRef(new Set<string>());
  const checkFiles = useCallback(
    (paths: readonly string[]) => {
      const fresh = paths.filter((path) => !asked.current.has(path));
      if (fresh.length === 0) return;
      for (const path of fresh) asked.current.add(path);
      filesExist(fresh).then(
        (found) => found.length > 0 && setExisting((known) => new Set([...known, ...found])),
        () => fresh.forEach((path) => asked.current.delete(path)),
      );
    },
    [filesExist],
  );
  return { existing, checkFiles };
}

/** The viewer for a file a reply referenced: its type read by one `HEAD`, then shown at its line; a failure is said. */
function OpenedFileViewer({ file, fileUrl, onClose }: { readonly file: OpenedFile; readonly fileUrl: (path: string) => string; readonly onClose: () => void }) {
  const url = fileUrl(file.path);
  const state = useFileMeta(url);
  if (state.status === 'failed') {
    return (
      <p role="alert" className="mx-auto w-full max-w-3xl px-4 pb-2 text-xs text-destructive md:px-6">
        {file.path}: {state.error}{' '}
        <button type="button" onClick={onClose} className="underline underline-offset-4">
          Dismiss
        </button>
      </p>
    );
  }
  if (state.status === 'loading') return null;
  return <FileViewerModal open onOpenChange={(open) => !open && onClose()} path={file.path} url={url} meta={state.meta} line={file.line} />;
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

interface ExchangeViewProps {
  readonly exchange: Exchange;
  /** The `turnMeta` of the turn its reply ran on, when the stream has carried it. */
  readonly meta: TurnMeta | undefined;
  readonly live: boolean;
  readonly context: FeedContext;
}

const ExchangeView = memo(function ExchangeView({ exchange, meta, live, context }: ExchangeViewProps) {
  // Once a reply is finished, the paths its answers name are checked in one batched call (none while its text changes)
  const paths = useMemo(() => (live ? [] : replyFilePaths(exchange.entries.flatMap((entry) => (entry.type === 'answer' ? [entry.item.text] : [])))), [live, exchange.entries]);
  const { checkFiles } = context;
  useEffect(() => checkFiles(paths), [checkFiles, paths]);
  // a switch after the reply (the chat moving on once it is done) is drawn below the reply's footer, where it happened
  const replyEnd = exchange.entries.findLastIndex((entry) => entry.type !== 'switch') + 1;
  // an exchange holding only a switch (a turn stopped before it replied) draws no empty Lead header above it
  const replied = replyEnd > 0 || live;
  const entryView = (entry: ExchangeEntry, index: number) => (
    <Entry key={`${entry.type}:${entry.key}`} entry={entry} live={live && index === exchange.entries.length - 1} context={context} />
  );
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
          {exchange.entries.slice(0, replyEnd).map(entryView)}
          {!live && <CopyReply entries={exchange.entries} />}
          {!live && <ReplyFooter meta={meta} />}
        </div>
      )}
      {exchange.entries.slice(replyEnd).map((entry, index) => entryView(entry, replyEnd + index))}
    </article>
  );
});

/** Copy under a finished reply: the Markdown of its answers exactly as Lead wrote them, one after another. */
function CopyReply({ entries }: { readonly entries: readonly ExchangeEntry[] }) {
  const markdown = entries.flatMap((entry) => (entry.type === 'answer' ? [entry.item.text] : [])).join('\n\n');
  if (markdown === '') return null;
  return (
    <div className="flex text-xs text-muted-foreground">
      <CopyButton text={markdown} label="Copy reply" />
    </div>
  );
}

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
    case 'switch':
      return <ModelSwitchDivider item={entry.item} />;
    case 'activity':
      return isShownFile(entry.item) ? <FileCard shown={entry.item.text} fileUrl={context.actions.fileUrl} /> : <ActivityDivider item={entry.item} />;
    case 'questions':
      return <Questions items={entry.items} context={context} resolveKey={`q:${entry.key}`} />;
    case 'answer':
      return (
        <ChatMarkdown
          text={entry.item.text}
          streaming={live}
          files={context.files}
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
