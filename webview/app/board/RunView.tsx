import { useEffect, useState } from 'react';
import type { FileChange } from '../../../src/shared/contracts/changes';
import type { RuntimeResult } from '../../../src/shared/contracts/runtimeApi';
import type { Bridge } from '../bridge';
import { changeCounts } from '../chat/model';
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
        {duration(measures.wallMs)} so far: {duration(measures.replyMs)} of agents replying and {duration(measures.checkMs)} of tests. {measures.attempts} attempt{measures.attempts === 1 ? '' : 's'}
        {measures.tries ? `, ${measures.tries} tr${measures.tries === 1 ? 'y' : 'ies'} at build, check and review` : ''}.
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
  const [note, setNote] = useState<{ text: string; ok: boolean } | undefined>();
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  // (bumped after adding or discarding, so the list of changed files is read again)
  const [version, setVersion] = useState(0);
  const worktreeId = data?.worktree?.id;
  const worktreeState = data?.worktree?.state;

  useEffect(() => {
    if (worktreeId && worktreeState === 'ready') {
      void bridge.request('worktree.changes', { worktreeId }).then((answer) => answer.ok && setFiles(answer.value.files));
    }
  }, [bridge, worktreeId, worktreeState, data?.checks.length, data?.dispatches.length, version]);

  if (!data) {
    return <p className="empty">Loading…</p>;
  }
  const { run } = data;
  const say = (answer: { ok: boolean; error?: { issues: string[]; code: string } }, done: string) => setNote({ ok: answer.ok, text: answer.ok ? done : answer.error?.issues[0] || answer.error?.code || 'It could not be done.' });
  const openGates = data.gates.filter((gate) => gate.state === 'open');

  return (
    <div className="run">
      <header className="run-head">
        <h1>{run.objective}</h1>
        <span className={`run-state run-state-${run.state}`}>{JOB_STATE[run.state] ?? run.state}</span>
        {run.state === 'active' ? (
          <button type="button" className="secondary" onClick={() => void bridge.request('run.stop', { runId }).then((answer) => say(answer, 'The job was stopped.'))}>
            Stop the job
          </button>
        ) : null}
      </header>
      {run.specPath ? (
        <p className="hint">
          Built from:{' '}
          <button type="button" className="file-ref" onClick={() => void bridge.host('host.openFile', { path: run.specPath as string })}>
            {run.specPath}
          </button>
        </p>
      ) : null}
      {note ? (
        <div className={note.ok ? 'said' : 'problem'} role="status">
          {note.text}
        </div>
      ) : null}

      {openGates.map((gate) => (
        <div key={gate.id} className="question question-open" role="alert">
          <div className="label">Decision needed</div>
          <div className="question-title">{gate.question}</div>
          <div className="question-actions">
            {gate.options.map((option) => (
              <button type="button" key={option} className="secondary" onClick={() => void bridge.request('gate.resolve', { gateId: gate.id, resolution: option }).then((answer) => say(answer, `Decided: ${option}`))}>
                {option}
              </button>
            ))}
          </div>
        </div>
      ))}

      {measures ? <JobCost measures={measures} /> : null}

      {view ? <JobGraph view={view} onOpenChat={(sessionId) => void bridge.host('host.openChat', { sessionId })} /> : null}


      {data.worktree ? (
        <>
          <h2>Changes</h2>
          <p className="hint">
            This job works in a separate copy of your project, so your own files are untouched until you add its changes.
            {data.worktree.state === 'creating' ? ` Setting the copy up: ${data.worktree.step}.` : data.worktree.state === 'ready' ? '' : ` (${data.worktree.state})`}
          </p>
          {files?.length ? (
            <div className="edits">
              {files.map((file) => (
                <button type="button" key={file.path} className={`edit edit-${file.status}`} onClick={() => void bridge.host('host.openFile', { path: file.path, cwd: data.worktree?.path })} title="Open the file in the job's copy">
                  <span className="edit-path">{file.path}</span>
                  <span className="edit-status">{file.status === 'modified' ? '' : file.status}</span>
                  <span className="edit-counts">{changeCounts(file)}</span>
                </button>
              ))}
            </div>
          ) : (
            <p className="hint">{data.worktree.state === 'ready' ? 'No files changed.' : ''}</p>
          )}
          {data.worktree.state === 'ready' ? (
            <div className="question-actions">
              <button type="button" className="primary" disabled={!files?.length} onClick={() => void bridge.request('worktree.merge', { worktreeId: data.worktree!.id, message: run.objective }).then((answer) => (setVersion((n) => n + 1), say(answer, answer.ok && answer.value.merged === false ? 'There was nothing new to add.' : 'Added to your project.')))}>
                Add to my project
              </button>
              {confirmDiscard ? (
                <>
                  <span className="hint">This throws the job's changes away.</span>
                  <button type="button" className="secondary" onClick={() => void bridge.request('worktree.remove', { worktreeId: data.worktree!.id, discard: true }).then((answer) => (setConfirmDiscard(false), say(answer, 'Discarded.')))}>
                    Yes, discard
                  </button>
                  <button type="button" className="link" onClick={() => setConfirmDiscard(false)}>
                    Keep it
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="secondary"
                  onClick={() =>
                    void bridge.request('worktree.remove', { worktreeId: data.worktree!.id }).then((answer) => {
                      // Refused because it holds unmerged work: ask before throwing work away
                      if (answer.ok) {
                        say(answer, 'The copy was removed.');
                      } else {
                        setConfirmDiscard(true);
                      }
                    })
                  }
                >
                  Discard this job's changes
                </button>
              )}
            </div>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
