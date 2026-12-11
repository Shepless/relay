import type { RpcOutput } from '@relay-v3/contract';
import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { cn } from '../ui/cn';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';
import { IconButton } from './relay/Button';
import { Input } from './relay/Form';

type ChatSearchResult = RpcOutput<'chat.search'>;
type Match = ChatSearchResult['matches'][number];

interface ChatSearchBarProps {
  /** Searches this chat's messages (`chat.search`), newest first. */
  readonly search: (query: string) => Promise<ChatSearchResult>;
  /** Counts each time search is asked for: the cursor goes (back) into the box, its text selected. */
  readonly focus: number;
  /** Shows the message a match is in, by its id, loading the items around its ordinal when they are not loaded. */
  readonly onJump: (match: Pick<Match, 'itemId' | 'ordinal'>) => void;
  readonly onClose: () => void;
}

/** How long typing must pause before the chat is searched. */
const SEARCH_DEBOUNCE_MS = 150;

/**
 * A search box over the feed: searches the chat once typing pauses, counts the matches and lists them newest first.
 * Enter goes to the next match (Shift + Enter the one before), a click goes to that one, and Escape anywhere in it closes it.
 */
export function ChatSearchBar({ search, focus, onJump, onClose }: ChatSearchBarProps) {
  const size = useMediaQuery(BELOW_MD) ? 'touch' : 'sm';
  const [query, setQuery] = useState('');
  const box = useRef<HTMLInputElement>(null);
  useEffect(() => {
    box.current?.focus();
    box.current?.select();
  }, [focus]);
  const { result, error } = useDebouncedSearch(search, query.trim());
  const [at, setAt] = useState<number | null>(null);
  const matches = result?.matches ?? [];
  const go = (index: number) => {
    const match = matches[index];
    if (match === undefined) return;
    setAt(index);
    onJump(match);
  };
  const step = (by: 1 | -1) => go(at === null ? 0 : (at + by + matches.length) % matches.length);
  const onEnter = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    step(event.shiftKey ? -1 : 1);
  };
  const onEscape = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    onClose();
  };
  return (
    <section aria-label="Search this chat" onKeyDown={onEscape} className="shrink-0 border-b border-border bg-background px-4 py-2 md:px-6">
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-1.5">
        <div className="flex min-w-0 items-center gap-1">
          <Input
            icon="search"
            size={size}
            aria-label="Search messages"
            placeholder="Search this chat…"
            ref={box}
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setAt(null);
            }}
            onKeyDown={onEnter}
            className="min-w-0 flex-1"
          />
          <span role="status" className="caption shrink-0 text-muted-foreground">
            {matchCount(query.trim(), result, at)}
          </span>
          <IconButton icon="chevron-up" label="Previous match" size={size} disabled={matches.length === 0} onClick={() => step(-1)} />
          <IconButton icon="chevron-down" label="Next match" size={size} disabled={matches.length === 0} onClick={() => step(1)} />
          <IconButton icon="x" label="Close search" size={size} onClick={onClose} />
        </div>
        {error !== null && (
          <p role="alert" className="caption text-destructive">
            {error}
          </p>
        )}
        {matches.length > 0 && <MatchList matches={matches} at={at} onPick={go} />}
      </div>
    </section>
  );
}

/** "3 / 12" once a match is shown, else how many there are; nothing before anything is typed or answered. */
function matchCount(query: string, result: ChatSearchResult | null, at: number | null): string {
  if (query === '' || result === null) return '';
  if (result.total === 0) return 'No matches';
  return at === null ? `${result.total} ${result.total === 1 ? 'match' : 'matches'}` : `${at + 1} / ${result.total}`;
}

function MatchList({ matches, at, onPick }: { readonly matches: readonly Match[]; readonly at: number | null; readonly onPick: (index: number) => void }) {
  return (
    <ul aria-label="Matches" className="flex max-h-48 flex-col overflow-y-auto">
      {matches.map((match, index) => (
        <li key={match.itemId}>
          <button
            type="button"
            aria-current={index === at}
            onClick={() => onPick(index)}
            className={cn('caption flex min-h-11 w-full min-w-0 items-center gap-2 rounded-md px-2 text-left hover:bg-secondary focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary md:min-h-8', index === at && 'bg-secondary')}
          >
            <span className="shrink-0 font-medium text-muted-foreground">{match.kind === 'user_message' ? 'You' : 'Lead'}</span>
            <span className="min-w-0 flex-1 truncate">{match.snippet}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}

/** The answer to `query` once typing pauses; an answer to an older query never replaces a newer one. */
function useDebouncedSearch(search: ChatSearchBarProps['search'], query: string) {
  const [state, setState] = useState<{ readonly query: string; readonly result: ChatSearchResult | null; readonly error: string | null }>({ query: '', result: null, error: null });
  useEffect(() => {
    if (query === '') return undefined;
    let live = true;
    const timer = setTimeout(() => {
      search(query).then(
        (result) => live && setState({ query, result, error: null }),
        (failure: unknown) => live && setState({ query, result: null, error: failure instanceof Error ? failure.message : String(failure) }),
      );
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [search, query]);
  return state.query === query ? state : { result: null, error: null };
}
