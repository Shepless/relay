import type { RpcOutput, SessionId } from '@relay-v3/contract';
import { Archive, ArchiveRestore, ChevronDown, Ellipsis, MessagesSquare, Pencil, Plus, Search, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type ComponentProps, type KeyboardEvent, type ReactNode } from 'react';
import { useTransport } from '../transport/react';
import type { RelaySocket } from '../transport/ws';
import { Button } from '../ui/button';
import { ButtonGroup } from '../ui/button-group';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from '../ui/dropdown-menu';
import { Input } from '../ui/input';
import { Modal } from '../ui/modal';
import { cn } from '../ui/cn';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover';
import { UndoToast } from '../ui/undo-toast';
import { AgentStateCue } from './AgentTranscriptSlideOver';
import { evictChatTail } from './lead-chat-state';

type ChatSummary = RpcOutput<'chat.list'>['chats'][number];
type Shelf = 'active' | 'archived';
/** The last archive or restore, with what Undo puts back; numbered so a newer one restarts its toast's wait. */
interface Undo { readonly chat: ChatSummary; readonly archived: boolean; readonly text: string; readonly seq: number }

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * A chat title as shown: inline Markdown syntax (headings, quotes, bold, italics, strikethrough, code ticks, links)
 * dropped, its words kept. Display only; the stored title is never rewritten.
 */
export function cleanChatTitle(title: string): string {
  return title
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}(?:#{1,6}|>)\s+/, '')
    .replace(/(\*\*|__)(.+?)\1/g, '$2')
    .replace(/~~(.+?)~~/g, '$1')
    .replace(/(^|[^\w*])\*(?!\s)([^*]+?)\*(?!\w)/g, '$1$2')
    .replace(/(^|\W)_(?!\s)([^_]+?)_(?!\w)/g, '$1$2')
    .replace(/`+([^`]*)`+/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}
const titleOf = (chat: ChatSummary): string => cleanChatTitle(chat.title) || 'Untitled chat';
const isArchived = (chat: ChatSummary): boolean => (chat.archivedAt ?? null) !== null;

/** Why a chat can be neither archived nor deleted, or null when it can be. */
function lockOf(chat: ChatSummary): string | null {
  if (chat.isPrimaryLead === true) return 'The primary Lead chat always stays';
  if (chat.state === 'running') return 'Wait for its reply to finish';
  return null;
}

/** How many archived chats one read brings; "Load more" fetches the next page. */
const ARCHIVED_PAGE = 50;

interface ArchivedChats {
  /** null until the first read. */
  readonly chats: readonly ChatSummary[] | null;
  /** The archive holds more than `chats`: "Load more" reads the next page. */
  readonly more: boolean;
  readonly error: string | null;
}

/**
 * The project's archived Lead chats, newest archived first, a page at a time; null until first read. It reads only while
 * `shelfShown` (the Archived shelf is open) or the `opened` chat is missing from the active list (so may be archived),
 * once the active list is `known`: on becoming wanted, whenever the active list gains or loses a chat (an archive, a restore or a
 * delete, made here or by Lead) and on `reload`. `loadMore` appends the page before the oldest one shown; one runs at a
 * time, and a fresh read drops the answer of a `loadMore` it overtook.
 */
function useArchivedChats(socket: RelaySocket, projectId: string, leadChats: readonly ChatSummary[], known: boolean, opened: SessionId | null, shelfShown: boolean) {
  const wanted = shelfShown || (opened !== null && !leadChats.some((chat) => chat.sessionId === opened));
  const membership = leadChats.map((chat) => chat.sessionId).join();
  const [reads, setReads] = useState(0);
  const [archived, setArchived] = useState<ArchivedChats>({ chats: null, more: false, error: null });
  const generation = useRef(0);
  const paging = useRef(false);
  useEffect(() => {
    generation.current += 1;
    paging.current = false;
    if (!known || !wanted) return undefined;
    let current = true;
    socket.call('chat.list', { archived: 'only', limit: ARCHIVED_PAGE }, projectId).then(
      ({ chats, more }) => current && setArchived({ chats: chats.filter((chat) => chat.role === 'lead'), more, error: null }),
      (failure: unknown) => current && setArchived((was) => ({ ...was, error: messageOf(failure) })),
    );
    return () => {
      current = false;
    };
  }, [socket, projectId, known, wanted, membership, reads]);
  const reload = useCallback(() => setReads((count) => count + 1), []);
  const before = archived.chats?.at(-1)?.archivedAt ?? undefined;
  const loadMore = useCallback(() => {
    if (paging.current) return;
    paging.current = true;
    const started = generation.current;
    const settled = (apply: (was: ArchivedChats) => ArchivedChats) => {
      if (started !== generation.current) return;
      paging.current = false;
      setArchived(apply);
    };
    socket.call('chat.list', { archived: 'only', limit: ARCHIVED_PAGE, ...(before === undefined ? {} : { before }) }, projectId).then(
      ({ chats, more }) =>
        settled((was) => {
          const seen = new Set(was.chats?.map((chat) => chat.sessionId));
          const next = chats.filter((chat) => chat.role === 'lead' && !seen.has(chat.sessionId));
          return { chats: [...(was.chats ?? []), ...next], more, error: null };
        }),
      (failure: unknown) => settled((was) => ({ ...was, error: messageOf(failure) })),
    );
  }, [socket, projectId, before]);
  return { ...archived, reload, loadMore };
}

interface LeadRailChatsProps {
  readonly projectId: string;
  /** The active Lead chats, as the `chats` view lists them. */
  readonly leadChats: readonly ChatSummary[];
  /** The `chats` view has arrived, so `leadChats` is the list, not a placeholder. */
  readonly known: boolean;
  readonly opened: SessionId | null;
  readonly onOpenChat: (sessionId: SessionId) => void;
  /** A chat was archived or deleted: if it is the open one, the screen falls back to the primary Lead chat. */
  readonly onLeaveChat: (sessionId: SessionId) => void;
  readonly onNewChat: () => void;
  /** Opens search in the open chat; null while no chat is open. */
  readonly onSearch: (() => void) | null;
}

/** What the chosen shelf shows: its chats, its empty-state line, and any error to announce above the list. */
function shelfState(
  shelf: Shelf,
  leadChats: readonly ChatSummary[],
  archived: ArchivedChats,
  error: string | null,
) {
  if (shelf === 'active') return { shown: leadChats, empty: 'No chats yet', alert: error };
  const empty = archived.chats === null ? (archived.error ?? 'Loading…') : 'No archived chats';
  // a refresh failing once the archived list is shown is said here (the empty line only says the first read's)
  const alert = error ?? (archived.chats !== null ? archived.error : null);
  return { shown: archived.chats ?? [], empty, alert };
}

/**
 * Lead Chat's open chat title (ellipsized, filling the bar) and its one chats dropdown on the right of the top bar: how
 * many chats there are, opening downward a popover with New chat and Search this chat, then the chats to switch to,
 * Active or Archived, each with a `⋯` menu to rename, archive or restore, or delete it. It owns the title because only
 * it reads the archived chats, so an archived chat opened from its shelf keeps its name. Undo for an archive or restore is offered in the popover while it stays open; closing it
 * lets the change stand.
 */
export function LeadRailChats({ projectId, leadChats, known, opened, onOpenChat, onLeaveChat, onNewChat, onSearch }: LeadRailChatsProps) {
  const socket = useTransport();
  const [shelf, setShelf] = useState<Shelf>('active');
  const [open, setOpen] = useState(false);
  const archived = useArchivedChats(socket, projectId, leadChats, known, opened, open && shelf === 'archived');
  const [renaming, setRenaming] = useState<SessionId | null>(null);
  const [deleting, setDeleting] = useState<ChatSummary | null>(null);
  const [undo, setUndo] = useState<Undo | null>(null);
  const [error, setError] = useState<string | null>(null);
  // set while closing for Search, so the popover leaves focus in the search box rather than restoring it to its trigger
  const keepFocus = useRef(false);
  const expireUndo = useCallback(() => setUndo(null), []);
  const show = (next: boolean) => {
    setOpen(next);
    if (!next) setUndo(null);
  };

  const leave = (action: () => void, focusMoves = false) => {
    keepFocus.current = focusMoves;
    show(false);
    action();
  };

  const rename = (chat: ChatSummary, title: string) => {
    setRenaming(null);
    if (title === chat.title) return;
    setError(null);
    socket.call('chat.update', { set: 'title', sessionId: chat.sessionId, title }, projectId).then(
      () => isArchived(chat) && archived.reload(),
      (failure: unknown) => setError(messageOf(failure)),
    );
  };
  const file = (chat: ChatSummary, archive: boolean, undoable: boolean) => {
    setError(null);
    setUndo(null);
    socket.call('chat.update', { set: 'archived', sessionId: chat.sessionId, archived: archive }, projectId).then(
      () => {
        if (archive) onLeaveChat(chat.sessionId);
        if (undoable) setUndo((was) => ({ chat, archived: !archive, text: `${archive ? 'Archived' : 'Restored'} “${titleOf(chat)}”`, seq: (was?.seq ?? 0) + 1 }));
      },
      (failure: unknown) => setError(messageOf(failure)),
    );
  };

  const { shown, empty, alert } = shelfState(shelf, leadChats, archived, error);
  const total = leadChats.length;
  const unreadElsewhere = leadChats.some((chat) => chat.unread === true && chat.sessionId !== opened);
  return (
    <>
      <h1 className="min-w-0 flex-1 truncate text-sm font-semibold">{openChatTitle([...leadChats, ...(archived.chats ?? [])], opened)}</h1>
      <Popover open={open} onOpenChange={show}>
        <PopoverTrigger asChild>
          <ChatsTrigger count={known ? total : null} unread={unreadElsewhere} />
        </PopoverTrigger>
        {/* Esc while renaming only leaves the rename (its box handles it), not the whole popover */}
        <PopoverContent
          side="bottom"
          align="end"
          onEscapeKeyDown={(event) => renaming !== null && event.preventDefault()}
          onCloseAutoFocus={(event) => {
            if (keepFocus.current) event.preventDefault();
            keepFocus.current = false;
          }}
          className="flex max-h-[70vh] w-[min(18rem,calc(100vw-1.5rem))] flex-col gap-1 p-1 text-sm"
        >
          <div className="flex flex-col gap-0.5">
            <MenuAction icon={<Plus />} onSelect={() => leave(onNewChat)}>
              New chat
            </MenuAction>
            {onSearch !== null && (
              <MenuAction icon={<Search />} hint="Ctrl/⌘ F" onSelect={() => leave(onSearch, true)}>
                Search this chat
              </MenuAction>
            )}
          </div>
          <div className="flex flex-col gap-1 px-1 pb-1">
            {undo !== null && <UndoToast key={undo.seq} text={undo.text} onUndo={() => file(undo.chat, undo.archived, false)} onExpire={expireUndo} className="shadow-none" />}
            <ButtonGroup
              label="Chats shown"
              fill
              size="lg"
              value={shelf}
              onChange={setShelf}
              options={[
                { value: 'active', label: `Active ${leadChats.length}` },
                { value: 'archived', label: archived.chats === null ? 'Archived' : `Archived ${archived.chats.length}${archived.more ? '+' : ''}` },
              ]}
            />
            {alert !== null && (
              <p role="alert" className="px-1 text-xs break-words text-destructive">
                {alert}
              </p>
            )}
          </div>
          {shown.length === 0 ? (
            <p className="px-2 py-1 text-xs text-muted-foreground/70">{empty}</p>
          ) : (
            <ul className="flex min-h-0 flex-col gap-0.5 overflow-y-auto">
              {shown.map((chat) =>
                chat.sessionId === renaming ? (
                  <RenameRow key={chat.sessionId} chat={chat} onSave={(title) => rename(chat, title)} onCancel={() => setRenaming(null)} />
                ) : (
                  <ChatRow
                    key={chat.sessionId}
                    chat={chat}
                    current={chat.sessionId === opened}
                    onOpen={() => {
                      show(false);
                      onOpenChat(chat.sessionId);
                    }}
                  >
                    <ChatMenu
                      chat={chat}
                      onRename={() => setRenaming(chat.sessionId)}
                      onArchive={(archive) => file(chat, archive, true)}
                      onDelete={() => {
                        show(false);
                        setDeleting(chat);
                      }}
                    />
                  </ChatRow>
                ),
              )}
              {shelf === 'archived' && archived.more && (
                <li className="px-1">
                  <Button variant="ghost" size="sm" className="w-full" onClick={archived.loadMore}>
                    Load more
                  </Button>
                </li>
              )}
            </ul>
          )}
        </PopoverContent>
      </Popover>
      <DeleteChat
        chat={deleting}
        onClose={() => setDeleting(null)}
        onDelete={async (chat) => {
          await socket.call('chat.end', { how: 'delete', sessionIds: [chat.sessionId] }, projectId);
          evictChatTail(socket, projectId, chat.sessionId);
          onLeaveChat(chat.sessionId);
          if (isArchived(chat)) archived.reload();
        }}
      />
    </>
  );
}

/** What the top bar calls the open chat, found among `chats` (active and archived): its title, `New chat` before one is open, else `Lead` (an archived chat not yet read). */
export const openChatTitle = (chats: readonly ChatSummary[], opened: SessionId | null): string => {
  const current = chats.find((chat) => chat.sessionId === opened);
  return current !== undefined ? titleOf(current) : opened === null ? 'New chat' : 'Lead';
};

/** The dropdown's one button: how many chats there are (just "Chats" until the list arrives), a dot while another is unread. */
function ChatsTrigger({ count, unread, ...props }: ComponentProps<typeof Button> & { readonly count: number | null; readonly unread: boolean }) {
  return (
    <Button variant="outline" size="sm" className="shrink-0 gap-1.5" {...props}>
      {count === null ? 'Chats' : `${count} ${count === 1 ? 'chat' : 'chats'}`}
      {unread && <span aria-label="Other chats unread" className="size-1.5 shrink-0 rounded-full bg-primary" />}
      <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
    </Button>
  );
}

/** A command at the top of the dropdown: 40 px tall for a finger, 32 px on a wide screen (xl), like the chat rows below. */
function MenuAction({ icon, hint, onSelect, children }: { readonly icon: ReactNode; readonly hint?: string; readonly onSelect: () => void; readonly children: ReactNode }) {
  return (
    <Button variant="ghost" className="min-h-10 w-full justify-start gap-2 px-2 font-normal xl:min-h-8" onClick={onSelect}>
      {icon}
      <span className="min-w-0 flex-1 truncate text-left">{children}</span>
      {hint !== undefined && <span className="shrink-0 text-xs text-muted-foreground">{hint}</span>}
    </Button>
  );
}

interface ChatRowProps {
  readonly chat: ChatSummary;
  readonly current: boolean;
  readonly onOpen: () => void;
  /** The row's `⋯` menu, beside its button. */
  readonly children: ReactNode;
}

/** A chat in the switcher: 40 px tall for a finger, 32 px on a wide screen (xl), with a live dot while it replies. */
function ChatRow({ chat, current, onOpen, children }: ChatRowProps) {
  return (
    <li className="group/row flex min-w-0 items-center gap-0.5">
      <button
        type="button"
        aria-current={current || undefined}
        onClick={onOpen}
        className={cn(
          'flex min-h-10 w-full min-w-0 cursor-pointer items-center gap-2 rounded-md px-2 text-left text-sm outline-none hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/50 xl:min-h-8',
          current && 'bg-accent text-accent-foreground',
        )}
      >
        <MessagesSquare className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate">{titleOf(chat)}</span>
        {chat.state === 'running' && <AgentStateCue state="running" />}
        {chat.unread === true && <span aria-label="Unread" className="size-1.5 shrink-0 rounded-full bg-primary" />}
      </button>
      {children}
    </li>
  );
}

interface ChatMenuProps {
  readonly chat: ChatSummary;
  readonly onRename: () => void;
  readonly onArchive: (archive: boolean) => void;
  readonly onDelete: () => void;
}

/** A chat row's `⋯` menu: always shown on a touch-sized screen, on hover or focus on a wide one (xl). */
function ChatMenu({ chat, onRename, onArchive, onDelete }: ChatMenuProps) {
  const lock = lockOf(chat);
  const archivedNow = isArchived(chat);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          aria-label={`Chat actions for ${titleOf(chat)}`}
          className="size-10 text-muted-foreground xl:size-8 xl:opacity-0 xl:group-hover/row:opacity-100 xl:focus-visible:opacity-100 xl:data-[state=open]:opacity-100"
        >
          <Ellipsis />
        </Button>
      </DropdownMenuTrigger>
      {/* focus stays where the chosen action puts it (the rename box), not back on this trigger */}
      <DropdownMenuContent align="end" onCloseAutoFocus={(event) => event.preventDefault()}>
        <DropdownMenuItem onSelect={onRename}>
          <Pencil /> Rename
        </DropdownMenuItem>
        <DropdownMenuItem disabled={lock !== null} onSelect={() => onArchive(!archivedNow)}>
          {archivedNow ? <ArchiveRestore /> : <Archive />} {archivedNow ? 'Unarchive' : 'Archive'}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem variant="destructive" disabled={lock !== null} onSelect={onDelete}>
          <Trash2 /> Delete…
        </DropdownMenuItem>
        {lock !== null && <DropdownMenuLabel className="max-w-56 text-xs font-normal text-muted-foreground">{lock}</DropdownMenuLabel>}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** A chat's title being edited in place of its row: Enter saves it (never blank), Esc leaves it as it was. */
function RenameRow({ chat, onSave, onCancel }: { readonly chat: ChatSummary; readonly onSave: (title: string) => void; readonly onCancel: () => void }) {
  const [text, setText] = useState(chat.title);
  const blank = text.trim() === '';
  const key = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      if (!blank) onSave(text.trim());
    } else if (event.key === 'Escape') {
      event.preventDefault();
      onCancel();
    }
  };
  return (
    <li className="px-1">
      <Input
        autoFocus
        aria-label="Chat title"
        aria-invalid={blank || undefined}
        value={text}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={key}
        onBlur={onCancel}
        className="h-10 text-sm xl:h-8"
      />
    </li>
  );
}

/** Asks before a chat and its whole transcript go for good; a failed delete is said here, the dialog left open. */
function DeleteChat({ chat, onClose, onDelete }: { readonly chat: ChatSummary | null; readonly onClose: () => void; readonly onDelete: (chat: ChatSummary) => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const close = () => {
    setError(null);
    onClose();
  };
  const confirm = async () => {
    if (chat === null) return;
    setBusy(true);
    setError(null);
    try {
      await onDelete(chat);
      close();
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open={chat !== null} onOpenChange={(open) => !open && !busy && close()} title="Delete chat" description="Deletes the chat and its transcript for good" size="dialog">
      <div className="flex flex-col gap-4 p-4">
        <p className="text-sm break-words">
          “{chat === null ? '' : titleOf(chat)}” and its whole transcript will be deleted. This cannot be undone.
        </p>
        {error !== null && (
          <p role="alert" className="text-sm break-words text-destructive">
            {error}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <Button variant="outline" disabled={busy} onClick={close}>
            Cancel
          </Button>
          <Button variant="destructive" disabled={busy} onClick={() => void confirm()}>
            {busy ? 'Deleting…' : 'Delete'}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
