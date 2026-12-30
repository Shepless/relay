// The way back from a piece of work to the backlog item it was started from: its badge, and the Work link that opens
// the item's preview (`?item=`, with `itemSource` and `itemNs` naming the backlog it lives in). Every backlog's key is
// written and read the same way; only a GitHub issue's badge looks up its number, its key being an opaque node id.
import { ticketLabel, type Key } from '@relay-v3/contract';
import { projectHref } from '../layouts/nav';
import { TicketBadge } from './relay/Badge';
import { GithubTicketBadge } from './work-backlog/TicketBadge';

/** The Work link that opens backlog item `key`'s preview. */
const ticketHref = (projectId: string, key: Key): string =>
  projectHref(projectId, 'work', { item: key.remoteId, itemSource: key.source, itemNs: key.namespace === '' ? undefined : key.namespace });

/** The backlog item a Work link opens, or null when it names none. */
export function ticketOfParams(params: URLSearchParams): Key | null {
  const remoteId = params.get('item');
  const source = params.get('itemSource');
  return remoteId === null || remoteId === '' || source === null || source === '' ? null : { source, namespace: params.get('itemNs') ?? '', remoteId };
}

/** The linked work's ticket badge; nothing for work started without a backlog item. */
export function TicketLink({ projectId, ticket }: { readonly projectId: string; readonly ticket: Key | undefined }) {
  if (ticket === undefined) return null;
  // a GitHub issue's key is its opaque node id, so its badge looks up the issue number
  if (ticket.source === 'github') return <GithubTicketBadge ticket={ticket} href={ticketHref(projectId, ticket)} />;
  return <TicketBadge href={ticketHref(projectId, ticket)} label={ticketLabel(ticket)} />;
}
