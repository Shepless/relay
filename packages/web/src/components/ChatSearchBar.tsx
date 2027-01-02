import { OwnerSurface } from './relay/OwnerSurface';
import { describeSurface } from '../transport/error';
import type { RpcOutput, RenderedSurface } from '@relay-v3/contract';
import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { cn } from '../ui/cn';
import { Button, IconButton } from './relay/Button';
import { Input } from './relay/Form';

type ChatSearchResult = RpcOutput<'chat.search'>;
type Match = ChatSearchResult['matches'][number];

interface ChatSearchBarProps {
  /** Searches this chat's messages (`chat.search`), newest first; `before` a match's ordinal, the ones older than it. */
  readonly search: (query: string, before?: number) => Promise<ChatSearchResult>;
  /** Counts each time search is asked for: the cursor goes (back) into the box, its text selected. */
  readonly focus: number;
  /** Shows the message a match is in, by its id, loading the items around its ordinal when they are not loaded. */
  readonly onJump: (match: Pick<Match, 'itemId' | 'ordinal'>) => void;
  readonly onClose: () => void;
}

interface SearchState {
  readonly query: string;
  readonly result: ChatSearchResult | null;
  readonly error: RenderedSurface | null;
  readonly loading: boolean;
}
const NO_SEARCH: SearchState = { query: '', result: null, error: null, loading: false };

/** How long typing must pause before the chat is searched. */
const SEARCH_DEBOUNCE_MS = 150;

/**
 * A search box over the feed: searches the chat once typing pauses, counts the matches and lists them newest first.
 * Enter goes to the next match (Shift + Enter the one before), a click goes to that one, and Escape anywhere in it closes it.
 */
export function ChatSearchBar({ search, focus, onJump, onClose }: ChatSearchBarProps) {
  const [query, setQuery] = useState('');
  const box = useRef<HTMLInputElement>(null);
  useEffect(() => {
    box.current?.focus();
    box.current?.select();
  }, [focus]);
  const { result, error, more, loading, loadMore } = useDebouncedSearch(search, query.trim());
  const [at, setAt] = useState<number | null>(null);
  const matches = result?.matches ?? [];
  const go = (index: number) => {
    const match = matches[index];
    if (match === undefined) return;
    setAt(index);
    onJump(match);
  };
  const step = (by: 1 | -1) => {
    // Past the oldest loaded match, the next page is read rather than wrapping back to the newest.
    if (by === 1 && more && at === matches.length - 1) return loadMore();
    go(at === null ? 0 : (at + by + matches.length) % matches.length);
  };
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
            size="sm"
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
          <IconButton icon="chevron-up" label="Previous match" size="sm" disabled={matches.length === 0} onClick={() => step(-1)} />
          <IconButton icon="chevron-down" label="Next match" size="sm" disabled={matches.length === 0} onClick={() => step(1)} />
          <IconButton icon="x" label="Close search" size="sm" onClick={onClose} />
        </div>
        {error !== null && <OwnerSurface variant="inline" surface={error} />}
        {matches.length > 0 && <MatchList matches={matches} at={at} onPick={go} />}
        {more && (
          <Button size="sm" variant="ghost" className="self-start" loading={loading} onClick={loadMore}>
            Load more ({matches.length} of {result?.total})
          </Button>
        )}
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

/** The answer to `query` once typing pauses, and its older pages; an answer to an older query never replaces a newer one. */
function useDebouncedSearch(search: ChatSearchBarProps['search'], query: string) {
  const [state, setState] = useState<SearchState>(NO_SEARCH);
  useEffect(() => {
    if (query === '') return undefined;
    let live = true;
    const timer = setTimeout(() => {
      search(query).then(
        (result) => live && setState({ ...NO_SEARCH, query, result }),
        (failure: unknown) => live && setState({ ...NO_SEARCH, query, error: describeSurface(failure) }),
      );
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [search, query]);
  const shown = state.query === query ? state : NO_SEARCH;
  const { result, loading } = shown;
  const oldest = result?.matches.at(-1);
  const more = result !== null && oldest !== undefined && result.matches.length < result.total;
  const loadMore = () => {
    if (!more || loading) return;
    // Applied only to the answer it pages, so a newer search is never extended by an older one.
    const apply = (next: (now: SearchState) => SearchState) => setState((now) => (now.result === result ? next(now) : now));
    setState((now) => ({ ...now, loading: true, error: null }));
    search(query, oldest.ordinal).then(
      (page) => apply((now) => ({ ...now, loading: false, result: { total: page.total, matches: [...result.matches, ...page.matches] } })),
      (failure: unknown) => apply((now) => ({ ...now, loading: false, error: describeSurface(failure) })),
    );
  };
  return { result, error: shown.error, more, loading, loadMore };
}
