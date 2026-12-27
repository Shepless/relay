import { projectDisplayName } from '@relay-v3/contract';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useLastReady, useView } from '../transport/react';
import { enqueueLeadDraftHandoff } from './architecture/lead-draft-handoff';
import { Button } from './relay/Button';
import { Menu } from './relay/Menu';

const PROJECTS_VIEW = { name: 'projects' } as const;

interface ProjectName {
  readonly projectId: string;
  readonly title: string;
}

/** Where a reply can be sent: the other projects, and the name of the one it comes from. */
export interface SendTargets {
  readonly sourceTitle: string;
  readonly others: readonly ProjectName[];
}

/**
 * Reads the shared projects view for a whole feed and reports it, or null when there is nowhere to send. It reports
 * only when a name or the set of projects changes, so the view's live counts never redraw the chat.
 */
function SendTargetsReader({ projectId, onRead }: { readonly projectId: string; readonly onRead: (targets: SendTargets | null) => void }) {
  const projects = useLastReady(useView(PROJECTS_VIEW))?.projects ?? [];
  const key = JSON.stringify(projects.map((project) => ({ projectId: project.projectId, title: projectDisplayName(project.summary.title, project.path) })));
  const targets = useMemo<SendTargets | null>(() => {
    const names = JSON.parse(key) as ProjectName[];
    const others = names.filter((each) => each.projectId !== projectId);
    return others.length === 0 ? null : { sourceTitle: names.find((each) => each.projectId === projectId)?.title ?? projectDisplayName(null), others };
  }, [key, projectId]);
  useEffect(() => {
    onRead(targets);
    return () => onRead(null);
  }, [targets, onRead]);
  return null;
}

/**
 * A feed's send targets, and the reader the feed must render to keep them current. A read-only feed, or one without a
 * project, gets no reader, so it never needs the transport.
 */
export function useSendTargets(projectId: string | undefined, readOnly: boolean): { readonly sendTargets: SendTargets | null; readonly sendTargetsReader: ReactNode } {
  const [sendTargets, setSendTargets] = useState<SendTargets | null>(null);
  const sendTargetsReader = readOnly || projectId === undefined ? null : <SendTargetsReader projectId={projectId} onRead={setSendTargets} />;
  return { sendTargets, sendTargetsReader };
}

/** Drafts a reply into another project's Lead chat composer, for the owner to edit and send. */
export function SendToProjectButton({ markdown, targets }: { readonly markdown: string; readonly targets: SendTargets }) {
  return (
    <Menu
      align="start"
      trigger={<Button variant="ghost" size="sm" icon="send" className="min-w-0">Send to project</Button>}
      items={[
        { heading: 'Draft into Lead chat…' },
        ...targets.others.map((target) => ({
          id: target.projectId,
          label: target.title,
          onSelect: () => enqueueLeadDraftHandoff(target.projectId, `From ${targets.sourceTitle}:\n\n${markdown}`),
        })),
      ]}
    />
  );
}
