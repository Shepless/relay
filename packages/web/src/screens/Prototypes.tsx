import { isId } from '@relay-v3/contract';
import { GithubTicketsProvider } from '../components/work-backlog/TicketBadge';
import { WorktreesPage } from '../components/worktrees/WorktreesPage';
import { navigate, prototypeHref, useLocation } from '../layouts/nav';

/** Prototypes (`#/p/<project>/prototypes`): the project's prototypes, or the one `?prototype=` names. */
export function Prototypes({ projectId }: { readonly projectId: string }) {
  const location = useLocation();
  const raw = location.kind === 'project' ? location.params.get('prototype') : null;
  const opened = raw !== null && isId('session', raw) ? raw : null;
  return (
    <GithubTicketsProvider key={projectId} projectId={projectId}>
      <WorktreesPage key={opened} projectId={projectId} opened={opened} onOpen={(sessionId) => navigate(prototypeHref(projectId, sessionId))} onList={() => navigate(prototypeHref(projectId))} />
    </GithubTicketsProvider>
  );
}
