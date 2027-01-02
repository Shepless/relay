// The backlog item a ticket badge opens: read once through `work.get` (`read`) from whichever source the item lives in,
// with Back to Work. A source's refusal (offline, signed out, gone) is shown as said, never as a blank page.
import { ticketLabel, type Detail, type Key } from '@relay-v3/contract';
import { useEffect, useState, type ReactNode } from 'react';
import { navigate, projectHref } from '../layouts/nav';
import { useTransport } from '../transport/react';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';
import { Badge } from './relay/Badge';
import { IconButton } from './relay/Button';
import { Skeleton } from './relay/Extras';
import { Text } from './relay/Layout';
import { DrillPage } from './relay/Mobile';
import { PageHeader } from './relay/Shell';
import { Page } from './relay/Templates';
import { OwnerSurface } from './relay/OwnerSurface';
import type { RenderedSurface } from '@relay-v3/contract';
import { describeSurface, ownProblem } from '../transport/error';

const PROGRESS: Record<Detail['row']['progress'], string> = { not_started: 'Not started', in_progress: 'In progress', done: 'Done' };

type Read = { readonly detail: Detail } | { readonly surface: RenderedSurface } | null;

function useBacklogItem(projectId: string, key: Key): Read {
  const socket = useTransport();
  const [read, setRead] = useState<{ readonly of: Key; readonly value: Read }>({ of: key, value: null });
  const { source, namespace, remoteId } = key;
  useEffect(() => {
    let current = true;
    const of = { source, namespace, remoteId };
    socket.call('work.get', { op: 'read', key: of }, projectId).then(
      (answer) => current && setRead({ of, value: answer.op === 'read' ? { detail: answer.detail } : { surface: describeSurface(ownProblem(answer.op === 'fault' ? answer.fault.message : 'That backlog item could not be read.')) } }),
      (failure: unknown) => current && setRead({ of, value: { surface: describeSurface(failure) } }),
    );
    return () => void (current = false);
  }, [socket, projectId, source, namespace, remoteId]);
  // a read for another item is not this one's: it shows as loading until its own lands
  const same = read.of.source === source && read.of.namespace === namespace && read.of.remoteId === remoteId;
  return same ? read.value : null;
}

/** A phone pushes the item as a drill page; a desktop shows it as a page whose header leads back to Work. */
function ItemFrame({ projectId, label, meta, children }: { readonly projectId: string; readonly label: string; readonly meta: ReactNode; readonly children: ReactNode }) {
  const phone = useMediaQuery(BELOW_MD);
  const work = projectHref(projectId, 'work');
  if (phone) return <DrillPage title={label} backLabel="Work" backTo={work} meta={meta}>{children}</DrillPage>;
  return (
    <>
      <PageHeader
        title={<span className="flex min-w-0 items-center gap-1.5"><IconButton size="sm" icon="arrow-left" label="Back to Work" onClick={() => navigate(work)} /><h1 className="title m-0 truncate">{label}</h1></span>}
        meta={meta}
      />
      <Page width="narrow">{children}</Page>
    </>
  );
}

export function BacklogItemPage({ projectId, itemKey }: { readonly projectId: string; readonly itemKey: Key }) {
  const read = useBacklogItem(projectId, itemKey);
  const label = ticketLabel(itemKey);
  const detail = read !== null && 'detail' in read ? read.detail : null;
  return (
    <ItemFrame projectId={projectId} label={label} meta={detail === null ? null : <Badge variant="outline">{PROGRESS[detail.row.progress]}</Badge>}>
      {read === null ? (
        <div role="status" aria-label="Loading backlog item" aria-busy="true" className="flex flex-col gap-3"><Skeleton className="shimmer h-6 w-2/3" /><Skeleton className="shimmer h-4 w-full" /><Skeleton className="shimmer h-4 w-5/6" /></div>
      ) : 'surface' in read ? (
        <OwnerSurface prefix="Couldn’t open this backlog item" surface={read.surface} />
      ) : (
        <article aria-label={`Backlog item ${label}`} className="flex min-w-0 flex-col gap-3">
          <Text as="h2" variant="title" className="wrap-anywhere">{read.detail.row.title}</Text>
          {read.detail.body === '' ? <Text variant="small" muted as="p">No description.</Text> : <Text as="p" className="whitespace-pre-wrap wrap-anywhere">{read.detail.body}</Text>}
        </article>
      )}
    </ItemFrame>
  );
}
