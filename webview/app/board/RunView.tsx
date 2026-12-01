import { Button } from '../Button';
import { ActionBar, InsideRelay, PageTitle } from '../inside';
import { FileRow } from '../kit';
import { useContext, useEffect, useState } from 'react';
import { Feedback, useFeedback } from '../feedback';
import type { FileChange } from '../../../src/shared/contracts/changes';
import type { RuntimeResult } from '../../../src/shared/contracts/runtimeApi';
import type { Bridge } from '../bridge';
import { useLive } from './BoardView';
import { JobGraph } from './JobGraph';

const JOB_STATE: Record<string, string> = { active: 'under way', finished: 'finished', done: 'finished', stopped: 'stopped', failed: 'failed', interrupted: 'cut off' };

const duration = (ms: number) => (ms < 60_000 ? `${Math.round(ms / 1000)} s` : `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s`);
const thousands = (count: number) => count.toLocaleString('en');

/** What the job has cost so far, in plain words: time, replies, and how much text Relay itself sent. */
export function JobCost({ measures }: { measures: RuntimeResult<'run.measures'> }) {
  return (
    <>
      <h2>What this job has cost</h2>
      <p className="hint">
        {duration(measures.wallMs)} so far: {duration(measures.replyMs)} of agents replying and {duration(measures.checkMs)} of tests. {measures.attempts} tr{measures.attempts === 1 ? 'y' : 'ies'}
        {measures.tries ? `, ${measures.tries} round${measures.tries === 1 ? '' : 's'} at build, check and review` : ''}.
      </p>
      <table className="run-table">
        <thead>
          <tr>
            <th>Agent</th>
            <th>Replies</th>
            <th>Time replying</th>
            <th>Text Relay sent it</th>
          </tr>
        </thead>
        <tbody>
          {measures.agents.map((agent) => (
            <tr key={agent.agent}>
              <td>{agent.agent}</td>
              <td>{agent.replies}</td>
              <td>{duration(agent.replyMs)}</td>
              <td>{thousands(agent.sentChars)} characters</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="hint">
        Of the {thousands(measures.sent.total)} characters Relay sent, {thousands(measures.sent.preamble)} were instructions given once per chat. Agents exchanged {thousands(measures.sent.mail)} characters of messages and read{' '}
        {thousands(measures.sent.knowledge)} characters of knowledge; {thousands(measures.sent.knowledgeSaved)} more were not sent again because the agent already had them.
      </p>
    </>
  );
}

/** One run: its tasks and attempts, checks, verdicts, decisions, and what it changed. Replaces the Run Theater. */
export function RunView({ bridge, runId }: { bridge: Bridge; runId: string }) {
  const inside = useContext(InsideRelay);
  const data = useLive(bridge, async () => {
    const answer = await bridge.request('run.get', { runId });
    return answer.ok ? answer.value : undefined;
  });
  const view = useLive(
    bridge,
    async () => {
      const answer = await bridge.request('job.view', { runId });
      return answer.ok ? answer.value : undefined;
    },
    500,
  );
  const measures = useLive(bridge, async () => {
    const answer = await bridge.request('run.measures', { runId });
    return answer.ok ? answer.value : undefined;
  });
  const [files, setFiles] = useState<FileChange[] | undefined>();
  const feedback = useFeedback();
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const worktreeId = data?.worktree?.id;
  const worktreeState = data?.worktree?.state;

  useEffect(() => {
    if (worktreeId && worktreeState === 'ready') {
      void bridge.request('worktree.changes', { worktreeId }).then((answer) => answer.ok && setFiles(answer.value.files));
    }
  }, [bridge, worktreeId, worktreeState, data?.checks.length, data?.dispatches.length]);

  if (!data) {
    return (
      <>
        <PageTitle>Job</PageTitle>
        <p className="empty">Loading…</p>
      </>
    );
  }
  const { run } = data;
  const say = (answer: Parameters<typeof feedback.tell>[0], done: string) => feedback.tell(answer, done, 'It could not be done.');
  const openFile = (path: string, cwd?: string) => (inside?.openFile ? inside.openFile(path, cwd ? { cwd } : undefined) : void bridge.host('host.openFile', cwd ? { path, cwd } : { path }));
  const openChat = (sessionId: string) => (inside?.openChat ? inside.openChat(sessionId) : void bridge.host('host.openChat', { sessionId }));
  const openGates = data.gates.filter((gate) => gate.state === 'open');
  const stopRun = () => void bridge.request('run.stop', { runId }).then((answer) => say(answer, 'The job was stopped.'));

  return (
    <div className="run">
      <PageTitle after={<span className={`run-state run-state-${run.state}`}>{JOB_STATE[run.state] ?? run.state}</span>}>{run.objective}</PageTitle>
      <ActionBar>
        {run.state === 'active' ? (
          <Button onClick={stopRun}>Stop the job</Button>
        ) : null}
      </ActionBar>
      {!inside ? (
        <header className="run-head">
          <h1>{run.objective}</h1>
          <span className={`run-state run-state-${run.state}`}>{JOB_STATE[run.state] ?? run.state}</span>
          {run.state === 'active' ? (
            <Button size="lg" onClick={stopRun}>
              Stop the job
            </Button>
          ) : null}
        </header>
      ) : null}
      {run.specPath ? (
        <p className="hint">
          Built from:{' '}
          <button type="button" className="file-ref" onClick={() => openFile(run.specPath as string)}>
            {run.specPath}
          </button>
        </p>
      ) : null}
      <Feedback said={feedback.said} />

      {openGates.map((gate) => (
        <div key={gate.id} className="question question-open" role="alert">
          <div className="k-label">Decision needed</div>
          <div className="question-title">{gate.question}</div>
          <div className="question-actions">
            {gate.options.map((option) => (
              <Button size="lg" key={option} onClick={() => void bridge.request('gate.resolve', { gateId: gate.id, resolution: option }).then((answer) => say(answer, `Decided: ${option}`))}>
                {option}
              </Button>
            ))}
          </div>
        </div>
      ))}

      {measures ? <JobCost measures={measures} /> : null}

      {view ? <JobGraph view={view} onOpenChat={openChat} /> : null}


      {data.worktree ? (
        <>
          <h2>Changes</h2>
          <p className="hint">
            This job works in a separate copy of your project, so your own files are untouched until its slice is added.
            {data.worktree.state === 'creating' ? ` Setting the copy up: ${data.worktree.step}.` : data.worktree.state === 'ready' ? '' : ` (${data.worktree.state})`}
          </p>
          {files?.length ? (
            <div className="k-files">
              {files.map((file) => (
                <FileRow key={file.path} path={file.path} added={file.added} removed={file.removed} status={file.status} onClick={() => openFile(file.path, data.worktree?.path)} title="Open the file in the job's copy" />
              ))}
            </div>
          ) : (
            <p className="hint">{data.worktree.state === 'ready' ? 'No files changed.' : ''}</p>
          )}
          {data.worktree.state === 'ready' ? (
            <div className="question-actions">
              {confirmDiscard ? (
                <>
                  <span className="hint">This throws the job's changes away.</span>
                  <Button variant="danger" size="lg" onClick={() => void bridge.request('worktree.remove', { worktreeId: data.worktree!.id, discard: true }).then((answer) => (setConfirmDiscard(false), say(answer, 'Discarded.')))}>
                    Yes, discard
                  </Button>
                  <Button variant="link" onClick={() => setConfirmDiscard(false)}>
                    Keep it
                  </Button>
                </>
              ) : (
                <Button size="lg" onClick={() =>
                    void bridge.request('worktree.remove', { worktreeId: data.worktree!.id }).then((answer) => {
                      // Refused because it holds unmerged work: ask before throwing work away
                      if (answer.ok) {
                        say(answer, 'The copy was removed.');
                      } else {
                        setConfirmDiscard(true);
                      }
                    })
                  }>
                  Discard this job's changes
                </Button>
              )}
            </div>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
