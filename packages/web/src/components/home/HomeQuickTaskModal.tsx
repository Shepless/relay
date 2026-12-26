import { useState } from 'react';
import { homeHref, navigate, useLocation } from '../../layouts/nav';
import type { ViewValue } from '../../transport/ws';
import { Modal } from '../../ui/modal';
import { QuickTaskComposer } from '../QuickTaskComposer';
import { Button } from '../relay/Button';
import { Select } from '../relay/Form';
import { EmptyState } from '../relay/Panel';
import { titleOf } from './global-inbox-model';

type Projects = ViewValue<'projects'>['projects'];

const close = () => navigate(homeHref(), { replace: true });

/**
 * The Quick task launcher, open while the location is `#/home?task=…`: `task` names the project to start on, and any
 * other value starts on the one last worked on.
 */
export function HomeQuickTaskModal({ projects }: { readonly projects: Projects | null }) {
  const location = useLocation();
  const asked = location.kind === 'home' ? location.params.get('task') : undefined;
  if (asked == null || projects === null) return null;
  return (
    <Modal size="dialog" open onOpenChange={(next) => !next && close()} title="New quick task" description="Describe one small change and Relay builds and checks it">
      {projects.length === 0
        ? <EmptyState size="panel" icon="plus" title="Add a project first" description="A quick task changes one of your projects."
            action={<Button variant="primary" onClick={() => navigate(homeHref({ add: '1' }), { replace: true })}>Add project</Button>} />
        : <Launcher projects={projects} asked={asked} />}
    </Modal>
  );
}

function Launcher({ projects, asked }: { readonly projects: Projects; readonly asked: string }) {
  const latest = () => projects.reduce((a, b) => (b.summary.updatedAt > a.summary.updatedAt ? b : a)).projectId;
  const [picked, setPicked] = useState(() => (projects.some((each) => each.projectId === asked) ? asked : latest()));
  const projectId = projects.some((each) => each.projectId === picked) ? picked : latest();
  const [startedIn, setStartedIn] = useState<string | null>(null);
  return (
    <div className="flex min-w-0 flex-col gap-1 py-3">
      <div className="px-4 md:px-6">
        <Select aria-label="Project" className="w-full" value={projectId} onValueChange={setPicked}
          options={projects.map((each) => ({ value: each.projectId, label: titleOf(each) }))} />
      </div>
      <QuickTaskComposer projectId={projectId} onStarted={() => setStartedIn(projectId)} />
      <p role="status" className="m-0 px-4 text-xs text-muted-foreground md:px-6">
        {startedIn === projectId ? 'Building now. It will be in your Inbox when it’s finished.' : 'Relay builds it, checks it, then tells you in your Inbox.'}
      </p>
    </div>
  );
}
