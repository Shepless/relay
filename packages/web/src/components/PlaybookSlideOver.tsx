import { recordUrlOf, type RunId } from '@relay-v3/contract';
import { useCallback, useMemo, useState } from 'react';
import { useLastReady, useView } from '../transport/react';
import type { ViewValue } from '../transport/ws';
import { AgentTranscriptSlideOver, useNow } from './AgentTranscriptSlideOver';
import { GateControl, RUN_STYLE, StepRow, StopRun, stepAgentOf, type PlaybookActions } from './PlaybookRunCard';
import { StatusBadge } from './relay/Status';
import { Sheet } from './relay/Templates';
import { OpenedRecord } from './records';
import { duration } from './SliceStepTrack';
import { RecordRow } from './TurnArtifactsCard';

type Run = ViewValue<'workRail'>['playbooks'][number];
type Step = Run['steps'][number];

interface PlaybookSlideOverProps {
  readonly projectId: string;
  /** The run shown, or null when the slide-over is closed. */
  readonly runId: RunId | null;
  readonly actions: Pick<PlaybookActions, 'stop' | 'resolveGate'>;
  readonly onClose: () => void;
}

/**
 * One playbook run in an inspector sheet, as `SliceSlideOver` shows a slice: its objective and each step as it goes
 * (what it kept opens in the viewer, a step that ran opens its transcript), then what the run waits for: Stop while it
 * runs, the gate's Approve / Redo / Stop while it waits. Followed live from the `workRail` view while open.
 */
export function PlaybookSlideOver({ runId, ...body }: PlaybookSlideOverProps) {
  return runId === null ? null : <PlaybookBody key={runId} runId={runId} {...body} />;
}

function PlaybookBody({ projectId, runId, actions, onClose }: Omit<PlaybookSlideOverProps, 'runId'> & { readonly runId: RunId }) {
  const rail = useLastReady(useView({ name: 'workRail', projectId }));
  const run = rail?.playbooks.find((each) => each.runId === runId) ?? null;
  const [openedStep, setOpenedStep] = useState<Step | null>(null);
  const { record, recordError, setRecordError, openRecord, closeRecord } = useOpenedRecord();
  const title = run?.title ?? 'Playbook';
  const watched = useWatchedStep(run, openedStep, title);
  return (
    <>
      <Sheet
        open
        onOpenChange={(open) => !open && onClose()}
        kind="inspector"
        className="max-md:h-[92vh]"
        breadcrumb={run?.workflowSlug}
        title={title}
        badges={run === null ? undefined : <RunBadges run={run} />}
      >
        <div className="flex min-w-0 flex-col gap-4 px-4 py-4 text-[13px] md:px-6">
          {run === null ? (
            <p className="text-muted-foreground">{rail === null ? 'Loading the playbook…' : 'This run is no longer on the rail.'}</p>
          ) : (
            <RunBody run={run} actions={actions} openRecord={openRecord} onOpenStep={setOpenedStep} />
          )}
          {recordError !== null && <p role="alert" className="small break-words text-destructive">{recordError}</p>}
        </div>
      </Sheet>
      {record !== null && <OpenedRecord record={{ path: record, url: recordUrlOf(projectId, record) }} onClose={closeRecord} onFail={setRecordError} />}
      <AgentTranscriptSlideOver projectId={projectId} agent={watched} onClose={() => setOpenedStep(null)} />
    </>
  );
}

/** The kept record open in the viewer, and why it failed to open (said in the sheet). */
function useOpenedRecord() {
  const [record, setRecord] = useState<string | null>(null);
  const [recordError, setRecordError] = useState<string | null>(null);
  const openRecord = useCallback((path: string) => { setRecordError(null); setRecord(path); }, []);
  const closeRecord = useCallback(() => setRecord(null), []);
  return { record, recordError, setRecordError, openRecord, closeRecord };
}

/** The opened step's transcript agent, following the run as the view patches it; a step that left the run stays as
 * opened, a running attempt read as failed. */
function useWatchedStep(run: Run | null, openedStep: Step | null, title: string) {
  return useMemo(() => {
    if (openedStep === null) return null;
    const live = run?.steps.find((step) => step.name === openedStep.name && step.sessionId === openedStep.sessionId);
    return stepAgentOf(title, live ?? (openedStep.status === 'running' ? { ...openedStep, status: 'failed' } : openedStep));
  }, [openedStep, run, title]);
}

function RunBadges({ run }: { readonly run: Run }) {
  const style = RUN_STYLE[run.state];
  return (
    <>
      <StatusBadge tone={style.tone} icon={false}>{style.word}</StatusBadge>
      <span className="caption text-muted-foreground">{run.steps.filter((step) => step.status === 'succeeded').length}/{run.steps.length} steps</span>
    </>
  );
}

interface RunBodyProps {
  readonly run: Run;
  readonly actions: PlaybookSlideOverProps['actions'];
  readonly openRecord: (path: string) => void;
  readonly onOpenStep: (step: Step) => void;
}

function RunBody({ run, actions, openRecord, onOpenStep }: RunBodyProps) {
  const now = useNow(run.steps.some((step) => step.status === 'running'));
  return (
    <>
      {run.objective !== '' && <p className="small break-words text-muted-foreground">{run.objective}</p>}
      <ol className="-mx-2 flex min-w-0 flex-col gap-1" aria-label="Steps">
        {run.steps.map((step) => (
          <li key={step.name} className="min-w-0">
            <StepRow step={step} onOpen={step.sessionId === null ? null : () => onOpenStep(step)} />
            {step.startedAt !== null && <p className="caption pl-4 text-muted-foreground">{duration((step.endedAt ?? now) - step.startedAt)}</p>}
            {step.gateNote !== undefined && <p className="caption pl-4 break-words text-muted-foreground">Your note: {step.gateNote}</p>}
            {step.artifacts.length > 0 && (
              <ul className="flex min-w-0 flex-col gap-0.5 pl-4">
                {step.artifacts.map((artifact) => (
                  <li key={artifact.path} className="min-w-0">
                    <RecordRow artifact={artifact} openRecord={openRecord} />
                  </li>
                ))}
              </ul>
            )}
          </li>
        ))}
      </ol>
      {run.error !== null && <p role="alert" className="small break-words text-destructive">{run.error}</p>}
      {run.state === 'running' && <StopRun runId={run.runId} stop={actions.stop} />}
      {run.state === 'awaiting_gate' && <GateControl runId={run.runId} steps={run.steps} resolveGate={actions.resolveGate} />}
    </>
  );
}
