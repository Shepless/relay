import { plainTitle } from './display-subject';
import type { RpcOutput, SessionId } from '@relay-v3/contract';
import { useCallback, useEffect, useRef, useState, type ComponentProps, type KeyboardEvent, type ReactNode } from 'react';
import { messageOf } from '../transport/error';
import { useTransport } from '../transport/react';
import type { RelaySocket } from '../transport/ws';
import { cn } from '../ui/cn';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from '../ui/dropdown-menu';
import { Modal } from '../ui/modal';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover';
import { UndoToast } from '../ui/undo-toast';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';
import { evictChatTail } from './lead-chat-state';
import { Button, ButtonGroup, IconButton } from './relay/Button';
import { Input } from './relay/Form';
import { Icon } from './relay/Icon';
import { PickerTitle } from './relay/Mobile';
import { SegmentedControl } from './relay/SegmentedControl';
import { StatusDot } from './relay/Status';
import { Skeleton } from './relay/Extras';
import { Sheet } from './relay/Templates';

type ChatSummary = RpcOutput<'chat.list'>['chats'][number];
type Shelf = 'active' | 'archived';
/** The last archive or restore, with what Undo puts back; numbered so a newer one restarts its toast's wait. */
interface Undo { readonly chat: ChatSummary; readonly archived: boolean; readonly text: string; readonly seq: number }


const titleOf = (chat: ChatSummary): string => plainTitle(chat.title) || 'Untitled chat';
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
  /** The connection's pulsing dot: left of the title on a desktop, leading the picker title on a phone. */
  readonly status: ReactNode;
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
  const empty = archived.chats === null ? archived.error : 'No archived chats';
  // a refresh failing once the archived list is shown is said here (the empty line only says the first read's)
  const alert = error ?? (archived.chats !== null ? archived.error : null);
  return { shown: archived.chats ?? [], empty, alert };
}

/**
 * Lead Chat's title in the top bar: the connection dot, the open chat's title (ellipsized) and its one chats dropdown.
 * On a desktop that is how many chats there are, opening downward a popover with New chat and Search this chat, then the
 * chats to switch to, Active or Archived; on a phone the title itself opens the same list as a bottom Sheet. Each chat has
 * a `⋯` menu to rename, archive or restore, or delete it. It owns the title because only it reads the archived chats, so an
 * archived chat opened from its shelf keeps its name. Undo for an archive or restore is offered while the list stays open;
 * closing it lets the change stand.
 */
export function LeadRailChats({ projectId, leadChats, known, opened, status, onOpenChat, onLeaveChat, onNewChat, onSearch }: LeadRailChatsProps) {
  const socket = useTransport();
  const phone = useMediaQuery(BELOW_MD);
  const [shelf, setShelf] = useState<Shelf>('active');
  const [open, setOpen] = useState(false);
  const archived = useArchivedChats(socket, projectId, leadChats, known, opened, open && shelf === 'archived');
  const [renaming, setRenaming] = useState<SessionId | null>(null);
  const [deleting, setDeleting] = useState<ChatSummary | null>(null);
  const [undo, setUndo] = useState<Undo | null>(null);
  const [error, setError] = useState<string | null>(null);
  // set while closing for Search, so the list leaves focus in the search box rather than restoring it to its trigger
  const keepFocus = useRef(false);
  const expireUndo = useCallback(() => setUndo(null), []);
  const show = (next: boolean) => {
    setOpen(next);
    if (!next) setUndo(null);
  };
  const keepSearchFocus = (event: Event) => {
    if (keepFocus.current) event.preventDefault();
    keepFocus.current = false;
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
  const panel = (
    <>
      <PanelActions phone={phone} onNewChat={() => leave(onNewChat)} onSearch={onSearch === null ? null : () => leave(onSearch, true)} />
      <div className={cn('flex flex-col gap-2', phone ? 'px-4 pb-2' : 'px-1 pb-1')}>
        {undo !== null && <UndoToast key={undo.seq} text={undo.text} onUndo={() => file(undo.chat, undo.archived, false)} onExpire={expireUndo} className="shadow-none" />}
        <ShelfPicker phone={phone} shelf={shelf} onShelf={setShelf} active={leadChats.length} archived={archived} />
        {alert !== null && (
          <p role="alert" className="caption break-words text-destructive">
            {alert}
          </p>
        )}
      </div>
      <ChatList
        phone={phone}
        shown={shown}
        empty={empty}
        opened={opened}
        renaming={renaming}
        more={shelf === 'archived' && archived.more}
        onLoadMore={archived.loadMore}
        onOpen={(chat) => {
          show(false);
          onOpenChat(chat.sessionId);
        }}
        onRenameStart={(chat) => setRenaming(chat.sessionId)}
        onRename={rename}
        onRenameCancel={() => setRenaming(null)}
        onArchive={file}
        onDelete={(chat) => {
          show(false);
          setDeleting(chat);
        }}
      />
    </>
  );
  const title = openChatTitle([...leadChats, ...(archived.chats ?? [])], opened);
  const count = known ? leadChats.length : null;
  const unreadElsewhere = leadChats.some((chat) => chat.unread === true && chat.sessionId !== opened);
  return (
    <>
      {phone ? (
        <>
          <PickerTitle leading={status} onClick={() => show(true)}>
            <PhoneChatTitle title={title} count={count} />
          </PickerTitle>
          <Sheet open={open} onOpenChange={show} kind="picker" side="bottom" title="Chats" onCloseAutoFocus={keepSearchFocus}>
            {panel}
          </Sheet>
        </>
      ) : (
        <div className="flex min-w-0 items-center gap-2">
          {status}
          <h1 className="title m-0 min-w-0 truncate">{title}</h1>
          <Popover open={open} onOpenChange={show}>
            <PopoverTrigger asChild>
              <ChatsTrigger count={count} unread={unreadElsewhere} />
            </PopoverTrigger>
            {/* Esc while renaming only leaves the rename (its box handles it), not the whole popover */}
            <PopoverContent
              side="bottom"
              align="start"
              onEscapeKeyDown={(event) => renaming !== null && event.preventDefault()}
              onCloseAutoFocus={keepSearchFocus}
              className="flex max-h-[70vh] w-[min(18rem,calc(100vw-1.5rem))] flex-col gap-1 p-1"
            >
              {panel}
            </PopoverContent>
          </Popover>
        </div>
      )}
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

const chatCountLabel = (count: number | null) => count === null ? 'Chats' : `${count} ${count === 1 ? 'chat' : 'chats'}`;

function PhoneChatTitle({ title, count }: { readonly title: string; readonly count: number | null }) {
  const showCount = useMediaQuery('(min-width: 360px)');
  return (
    <span className="flex items-center gap-1">
      <span className="min-w-0 truncate">{title}</span>
      {showCount && <span className="shrink-0 text-sm font-normal tabular-nums text-muted-foreground"> · {chatCountLabel(count)}</span>}
    </span>
  );
}

/** The dropdown's one button: how many chats there are (just "Chats" until the list arrives), a dot while another is unread. */
function ChatsTrigger({ count, unread, ...props }: ComponentProps<typeof Button> & { readonly count: number | null; readonly unread: boolean }) {
  return (
    <Button variant="ghost" size="sm" iconRight="CaretDown" className="shrink-0 tabular-nums text-muted-foreground" {...props}>
      {chatCountLabel(count)}
      {unread && <span role="img" aria-label="Other chats unread" className="size-1.5 shrink-0 rounded-full bg-primary" />}
    </Button>
  );
}

interface PanelActionsProps {
  readonly phone: boolean;
  readonly onNewChat: () => void;
  /** null while no chat is open. */
  readonly onSearch: (() => void) | null;
}

/** New chat and Search this chat: two side-by-side 44 px buttons on a phone; on a desktop two menu rows, 44 px for a finger, 32 px from `xl`. */
function PanelActions({ phone, onNewChat, onSearch }: PanelActionsProps) {
  if (phone) {
    return (
      <ButtonGroup stretch className="px-4 pb-3">
        <Button variant="primary" size="touch" icon="plus" onClick={onNewChat}>
          New chat
        </Button>
        {onSearch !== null && (
          <Button size="touch" icon="search" onClick={onSearch}>
            Search this chat
          </Button>
        )}
      </ButtonGroup>
    );
  }
  return (
    <div className="flex flex-col gap-0.5">
      <Button variant="ghost" icon="plus" className="min-h-11 w-full justify-start px-2 font-normal xl:min-h-8" onClick={onNewChat}>
        New chat
      </Button>
      {onSearch !== null && (
        <Button variant="ghost" icon="search" className="min-h-11 w-full justify-start px-2 font-normal xl:min-h-8" onClick={onSearch}>
          <span className="min-w-0 flex-1 truncate text-left">Search this chat</span>
          <span className="caption shrink-0 text-muted-foreground">Ctrl/⌘ F</span>
        </Button>
      )}
    </div>
  );
}

interface ShelfPickerProps {
  readonly phone: boolean;
  readonly shelf: Shelf;
  readonly onShelf: (shelf: Shelf) => void;
  readonly active: number;
  readonly archived: ArchivedChats;
}

/** Active or Archived, each with its count (the archive's only once read, `+` while more are to load). */
function ShelfPicker({ phone, shelf, onShelf, active, archived }: ShelfPickerProps) {
  return (
    <SegmentedControl
      aria-label="Chats shown"
      size={phone ? 'touch' : 'md'}
      value={shelf}
      onValueChange={(next) => onShelf(next === 'archived' ? 'archived' : 'active')}
      items={[
        { value: 'active', label: `Active ${active}` },
        { value: 'archived', label: archived.chats === null ? 'Archived' : `Archived ${archived.chats.length}${archived.more ? '+' : ''}` },
      ]}
    />
  );
}

interface ChatListProps {
  readonly phone: boolean;
  readonly shown: readonly ChatSummary[];
  readonly empty: string | null;
  readonly opened: SessionId | null;
  readonly renaming: SessionId | null;
  /** The archive holds more than is shown. */
  readonly more: boolean;
  readonly onLoadMore: () => void;
  readonly onOpen: (chat: ChatSummary) => void;
  readonly onRenameStart: (chat: ChatSummary) => void;
  readonly onRename: (chat: ChatSummary, title: string) => void;
  readonly onRenameCancel: () => void;
  readonly onArchive: (chat: ChatSummary, archive: boolean, undoable: boolean) => void;
  readonly onDelete: (chat: ChatSummary) => void;
}

/** The shelf's chats, each a row to open with its `⋯` menu, or the shelf's empty line. */
function ChatList({ phone, shown, empty, opened, renaming, more, onLoadMore, onOpen, onRenameStart, onRename, onRenameCancel, onArchive, onDelete }: ChatListProps) {
  if (empty === null) return <Skeleton className="h-11 w-full" />;
  if (shown.length === 0) return <p className="caption px-2 py-1 text-muted-foreground">{empty}</p>;
  return (
    <ul className="flex min-h-0 flex-col gap-0.5 overflow-y-auto">
      {shown.map((chat) =>
        chat.sessionId === renaming ? (
          <RenameRow key={chat.sessionId} phone={phone} chat={chat} onSave={(title) => onRename(chat, title)} onCancel={onRenameCancel} />
        ) : (
          <ChatRow key={chat.sessionId} phone={phone} chat={chat} current={chat.sessionId === opened} onOpen={() => onOpen(chat)}>
            <ChatMenu phone={phone} chat={chat} onRename={() => onRenameStart(chat)} onArchive={(archive) => onArchive(chat, archive, true)} onDelete={() => onDelete(chat)} />
          </ChatRow>
        ),
      )}
      {more && (
        <li className="px-1">
          <Button variant="ghost" size={phone ? 'touch' : 'sm'} block onClick={onLoadMore}>
            Load more
          </Button>
        </li>
      )}
    </ul>
  );
}

interface ChatRowProps {
  readonly phone: boolean;
  readonly chat: ChatSummary;
  readonly current: boolean;
  readonly onOpen: () => void;
  /** The row's `⋯` menu, beside its button. */
  readonly children: ReactNode;
}

/** A chat in the switcher: 52 px tall on a phone, 44 px on a desktop and 32 px from `xl`, with a live dot while it replies. */
function ChatRow({ phone, chat, current, onOpen, children }: ChatRowProps) {
  return (
    <li className="group/row flex min-w-0 items-center gap-0.5">
      <button
        type="button"
        aria-current={current || undefined}
        onClick={onOpen}
        className={cn(
          'small flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-md px-2 text-left hover:bg-secondary focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary',
          phone ? 'min-h-13' : 'min-h-11 xl:min-h-8',
          current && 'bg-secondary',
        )}
      >
        <Icon name="ChatCircleDots" size={14} className="text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate">{titleOf(chat)}</span>
        {chat.state === 'running' && (
          <span role="img" aria-label="Running" className="flex">
            <StatusDot tone="building" className="motion-safe:animate-pulse" />
          </span>
        )}
        {chat.unread === true && <span role="img" aria-label="Unread" className="size-1.5 shrink-0 rounded-full bg-primary" />}
      </button>
      {children}
    </li>
  );
}

interface ChatMenuProps {
  readonly phone: boolean;
  readonly chat: ChatSummary;
  readonly onRename: () => void;
  readonly onArchive: (archive: boolean) => void;
  readonly onDelete: () => void;
}

/** A chat row's `⋯` menu: always shown on a touch-sized screen, on hover or focus on a wide one (xl). */
function ChatMenu({ phone, chat, onRename, onArchive, onDelete }: ChatMenuProps) {
  const lock = lockOf(chat);
  const archivedNow = isArchived(chat);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <IconButton
          icon="ellipsis"
          label={`Chat actions for ${titleOf(chat)}`}
          size={phone ? 'touch' : 'md'}
          className={cn('shrink-0', !phone && 'max-xl:size-11 xl:opacity-0 xl:group-hover/row:opacity-100 xl:focus-visible:opacity-100 xl:data-[state=open]:opacity-100')}
        />
      </DropdownMenuTrigger>
      {/* focus stays where the chosen action puts it (the rename box), not back on this trigger */}
      <DropdownMenuContent align="end" onCloseAutoFocus={(event) => event.preventDefault()}>
        <DropdownMenuItem onSelect={onRename}>
          <Icon name="PencilSimple" /> Rename
        </DropdownMenuItem>
        <DropdownMenuItem disabled={lock !== null} onSelect={() => onArchive(!archivedNow)}>
          <Icon name={archivedNow ? 'rotate-ccw' : 'archive'} /> {archivedNow ? 'Unarchive' : 'Archive'}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem variant="destructive" disabled={lock !== null} onSelect={onDelete}>
          <Icon name="trash-2" /> Delete…
        </DropdownMenuItem>
        {lock !== null && <DropdownMenuLabel className="caption max-w-56 font-normal text-muted-foreground">{lock}</DropdownMenuLabel>}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** A chat's title being edited in place of its row: Enter saves it (never blank), Esc leaves it as it was. */
function RenameRow({ phone, chat, onSave, onCancel }: { readonly phone: boolean; readonly chat: ChatSummary; readonly onSave: (title: string) => void; readonly onCancel: () => void }) {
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
        invalid={blank}
        size={phone ? 'touch' : 'md'}
        value={text}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={key}
        onBlur={onCancel}
      />
    </li>
  );
}

/** Asks before a chat and its whole transcript go for good; a failed delete is said here, the dialog left open. */
function DeleteChat({ chat, onClose, onDelete }: { readonly chat: ChatSummary | null; readonly onClose: () => void; readonly onDelete: (chat: ChatSummary) => Promise<void> }) {
  const phone = useMediaQuery(BELOW_MD);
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
  const size = phone ? 'touch' : 'md';
  return (
    <Modal open={chat !== null} onOpenChange={(open) => !open && !busy && close()} title="Delete chat" description="Deletes the chat and its transcript for good" size="dialog">
      <div className="flex flex-col gap-4 p-4">
        <p className="small break-words">
          “{chat === null ? '' : titleOf(chat)}” and its whole transcript will be deleted. This cannot be undone.
        </p>
        {error !== null && (
          <p role="alert" className="small break-words text-destructive">
            {error}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <Button size={size} disabled={busy} onClick={close}>
            Cancel
          </Button>
          <Button variant="danger" size={size} disabled={busy} onClick={() => void confirm()}>
            {busy ? 'Deleting…' : 'Delete'}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
