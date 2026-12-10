import type { RpcOutput, SessionId } from '@relay-v3/contract';
import { Archive, ArchiveRestore, ChevronUp, Ellipsis, MessagesSquare, Pencil, Plus, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useState, type ComponentProps, type KeyboardEvent } from 'react';
import { useTransport } from '../transport/react';
import type { RelaySocket } from '../transport/ws';
import { Button } from '../ui/button';
import { ButtonGroup } from '../ui/button-group';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from '../ui/dropdown-menu';
import { Input } from '../ui/input';
import { Modal } from '../ui/modal';
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from '../ui/popover';
import { UndoToast } from '../ui/undo-toast';
import { evictChatTail } from './lead-chat-state';
import { Row } from './lead-rail-parts';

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
 * The project's archived Lead chats, newest archived first, a page at a time; null until first read, once the active
 * list is `known`. The first page is read again whenever the active list gains or loses a chat (an archive, a restore
 * or a delete, made here or by Lead) and on `reload`; `loadMore` appends the page before the oldest one shown.
 */
function useArchivedChats(socket: RelaySocket, projectId: string, leadChats: readonly ChatSummary[], known: boolean) {
  const membership = leadChats.map((chat) => chat.sessionId).join();
  const [reads, setReads] = useState(0);
  const [archived, setArchived] = useState<ArchivedChats>({ chats: null, more: false, error: null });
  useEffect(() => {
    if (!known) return undefined;
    let current = true;
    socket.call('chat.list', { archived: 'only', limit: ARCHIVED_PAGE }, projectId).then(
      ({ chats, more }) => current && setArchived({ chats: chats.filter((chat) => chat.role === 'lead'), more, error: null }),
      (failure: unknown) => current && setArchived((was) => ({ ...was, error: messageOf(failure) })),
    );
    return () => {
      current = false;
    };
  }, [socket, projectId, known, membership, reads]);
  const reload = useCallback(() => setReads((count) => count + 1), []);
  const before = archived.chats?.at(-1)?.archivedAt ?? undefined;
  const loadMore = useCallback(() => {
    socket.call('chat.list', { archived: 'only', limit: ARCHIVED_PAGE, ...(before === undefined ? {} : { before }) }, projectId).then(
      ({ chats, more }) =>
        setArchived((was) => {
          const seen = new Set(was.chats?.map((chat) => chat.sessionId));
          const next = chats.filter((chat) => chat.role === 'lead' && !seen.has(chat.sessionId));
          return { chats: [...(was.chats ?? []), ...next], more, error: null };
        }),
      (failure: unknown) => setArchived((was) => ({ ...was, error: messageOf(failure) })),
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
  /** Starts a new chat; the `+` shows only when given. */
  readonly onNewChat?: () => void;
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
 * The rail's Chats, docked as one line at its foot: the open chat and how many there are, opening upward a popover to
 * switch chats, Active or Archived, each with a `⋯` menu to rename, archive or restore (with Undo), or delete it.
 */
export function LeadRailChats({ projectId, leadChats, known, opened, onOpenChat, onLeaveChat, onNewChat }: LeadRailChatsProps) {
  const socket = useTransport();
  const archived = useArchivedChats(socket, projectId, leadChats, known);
  const [shelf, setShelf] = useState<Shelf>('active');
  const [open, setOpen] = useState(false);
  const [renaming, setRenaming] = useState<SessionId | null>(null);
  const [deleting, setDeleting] = useState<ChatSummary | null>(null);
  const [undo, setUndo] = useState<Undo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const expireUndo = useCallback(() => setUndo(null), []);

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
  const current = [...leadChats, ...(archived.chats ?? [])].find((chat) => chat.sessionId === opened);
  const total = leadChats.length;
  const unreadElsewhere = leadChats.some((chat) => chat.unread === true && chat.sessionId !== opened);
  return (
    // anchored to the whole bar, Undo toast included, so the popover opens above the toast rather than over it
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverAnchor asChild>
        <section aria-label="Chats" className="flex shrink-0 flex-col gap-1 border-t bg-sidebar/60 p-2">
          {undo !== null && (
            <UndoToast key={undo.seq} text={undo.text} onUndo={() => file(undo.chat, undo.archived, false)} onExpire={expireUndo} />
          )}
          <div className="flex items-center gap-1">
            <PopoverTrigger asChild>
              <ChatsTrigger label={barLabel(current, opened)} count={known ? total : null} unread={unreadElsewhere} />
            </PopoverTrigger>
            {/* Esc while renaming only leaves the rename (its box handles it), not the whole popover */}
            <PopoverContent side="top" align="start" onEscapeKeyDown={(event) => renaming !== null && event.preventDefault()} className="flex max-h-[70vh] w-72 flex-col gap-1 p-1 text-sm">
              <div className="flex flex-col gap-1 px-1 pb-1">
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
                      <Row
                        key={chat.sessionId}
                        icon={<MessagesSquare />}
                        label={titleOf(chat)}
                        current={chat.sessionId === opened}
                        live={chat.state === 'running'}
                        unread={chat.unread === true}
                        onClick={() => {
                          setOpen(false);
                          onOpenChat(chat.sessionId);
                        }}
                        actions={
                          <ChatMenu
                            chat={chat}
                            onRename={() => setRenaming(chat.sessionId)}
                            onArchive={(archive) => file(chat, archive, true)}
                            onDelete={() => {
                              setOpen(false);
                              setDeleting(chat);
                            }}
                          />
                        }
                      />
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
            {onNewChat !== undefined && (
              <Button variant="ghost" size="icon" aria-label="Start a new chat" className="size-10 shrink-0 text-muted-foreground xl:size-8" onClick={onNewChat}>
                <Plus />
              </Button>
            )}
          </div>
          <DeleteChat
            chat={deleting}
            onClose={() => setDeleting(null)}
            onDelete={async (chat) => {
              await socket.call('chat.end', { how: 'delete', sessionIds: [chat.sessionId] }, projectId);
              evictChatTail(socket, projectId, chat.sessionId);
              onLeaveChat(chat.sessionId);
              if (isArchived(chat)) archived.reload();
              setUndo((was) => (was?.chat.sessionId === chat.sessionId ? null : was));
            }}
          />
        </section>
      </PopoverAnchor>
    </Popover>
  );
}

/** What the bar calls the open chat: its title, `New chat` before one is open, else `Chats` (an archived chat not yet read). */
const barLabel = (current: ChatSummary | undefined, opened: SessionId | null): string =>
  current !== undefined ? titleOf(current) : opened === null ? 'New chat' : 'Chats';

/** The bar's one line: the open chat's title, how many chats there are (none until the list arrives), a dot while another is unread. */
function ChatsTrigger({ label, count, unread, ...props }: ComponentProps<typeof Button> & { readonly label: string; readonly count: number | null; readonly unread: boolean }) {
  return (
    <Button variant="ghost" className="h-10 min-w-0 flex-1 justify-start gap-2 px-2 font-normal xl:h-8" {...props}>
      <MessagesSquare className="size-3.5 shrink-0 text-muted-foreground" />
      <span className="min-w-0 truncate">{label}</span>
      {count !== null && <span className="shrink-0 text-xs text-muted-foreground">· {count} {count === 1 ? 'chat' : 'chats'}</span>}
      {unread && <span aria-label="Other chats unread" className="size-1.5 shrink-0 rounded-full bg-primary" />}
      <ChevronUp className="ml-auto size-3.5 shrink-0 text-muted-foreground" />
    </Button>
  );
}

interface ChatMenuProps {
  readonly chat: ChatSummary;
  readonly onRename: () => void;
  readonly onArchive: (archive: boolean) => void;
  readonly onDelete: () => void;
}

/** A chat row's `⋯` menu: always shown in the slide-over, on hover or focus where the rail docks (xl). */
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
