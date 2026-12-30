// A GitHub-linked piece of work's badge reads `#412`, not the issue's opaque node id its work link keeps. The numbers come
// from one read of the project's GitHub links, shared by every badge on the Work screen and read again only when a badge
// names an issue that read did not hold (work started since).
import type { Key } from '@relay-v3/contract';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTransport } from '../../transport/react';
import { Badge, TicketBadge } from '../relay/Badge';

interface GithubTickets {
  /** Issue number by remote id; null until the first read answers. */
  readonly numbers: ReadonlyMap<string, number> | null;
  /** A badge's issue was not in the last read: read once more (at most once per id). */
  readonly missed: (remoteId: string) => void;
}

const GithubTicketsContext = createContext<GithubTickets | null>(null);

/** A pull-request fix's link names its pull request in its own id (`pr:<number>:<alert>`). */
const pullNumberOf = (remoteId: string): number | null => {
  const found = /^pr:(\d+):/.exec(remoteId);
  return found === null ? null : Number(found[1]);
};

export function GithubTicketsProvider({ projectId, children }: { readonly projectId: string; readonly children: ReactNode }) {
  const socket = useTransport();
  const [numbers, setNumbers] = useState<ReadonlyMap<string, number> | null>(null);
  const [round, setRound] = useState(0);
  const asked = useRef(new Set<string>());
  useEffect(() => {
    let current = true;
    socket.call('external.items', { op: 'links' }, projectId).then(
      (answer) => { if (current) setNumbers(new Map(answer.op === 'links' ? answer.links.map((link) => [link.remoteId, link.number]) : [])); },
      // a project with no GitHub (or an engine that cannot answer) still shows its badges, labelled without a number
      () => { if (current) setNumbers(new Map()); },
    );
    return () => { current = false; };
  }, [socket, projectId, round]);
  const missed = useCallback((remoteId: string) => {
    if (asked.current.has(remoteId)) return;
    asked.current.add(remoteId);
    setRound((now) => now + 1);
  }, []);
  const value = useMemo(() => ({ numbers, missed }), [numbers, missed]);
  return <GithubTicketsContext.Provider value={value}>{children}</GithubTicketsContext.Provider>;
}

/** `#412` for an issue or a pull request fix, opening the issue's detail; `Issue` while its number is not known. */
export function GithubTicketBadge({ ticket, href }: { readonly ticket: Key; readonly href: string }) {
  const tickets = useContext(GithubTicketsContext);
  const pull = pullNumberOf(ticket.remoteId);
  const known = tickets?.numbers?.get(ticket.remoteId);
  const loaded = tickets?.numbers != null;
  useEffect(() => {
    if (pull === null && loaded && known === undefined) tickets?.missed(ticket.remoteId);
  }, [pull, loaded, known, tickets, ticket.remoteId]);
  // a pull request is not an issue the backlog can open; its alert lives in the Inbox
  if (pull !== null) return <Badge variant="outline" title={`Pull request #${pull}`}>#{pull}</Badge>;
  return <TicketBadge href={href} label={known === undefined ? 'Issue' : `#${known}`} />;
}
